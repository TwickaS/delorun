/**
 * The candidate branch: lanes found and replayed onto `<remote>/<trunk>` with `git cherry-pick`, one commit at a time,
 * keeping each commit's author, author date and message. A commit whose only conflicts are in translation pairing records
 * (`*.i18n.yaml`), with every document merged, keeps the merged documents and re-records each such record from them with
 * the pairing tool (`--write` for that pair); the pair must then pass the tool's check. A lane whose commit conflicts in
 * any other way, or whose records do not re-record and check, is undone to the candidate before it and set aside with
 * the conflicting paths; a commit that the candidate already holds becomes empty and is dropped. Lanes built on one another
 * (a chain) each reach back to the trunk, and picking an earlier lane's commit again onto records that lanes since
 * re-recorded conflicts where its documents come out empty: a commit that conflicts only in records, that an earlier lane
 * replayed (by its id or as an equal patch), and whose other files the pick leaves as they were, is dropped too.
 *
 * @module @delorun/tools/batch/candidate
 */
import { BatchError } from './errors.ts'
import type { Ports, ProcessRun } from './process.ts'
import type { Application, Lane, SetAside } from './state.ts'

/** Runs git in the integrator worktree. */
export type Git = Ports['git']

/** Runs the translation pairing tool in the integrator worktree. */
export type Pairing = Ports['pairing']

/** A translation pairing record, which a batch may re-record when it is a commit's only kind of conflict. */
const PAIRING_RECORD = /\.i18n\.yaml$/

/**
 * Re-record the pairing records a cherry-pick left conflicting, from the documents it merged, and stage them.
 * @param git - the git port.
 * @param pairing - the pairing tool.
 * @param records - the conflicting records, each `<name>.i18n.yaml` for `<name>.md` and `<name>.zh.md`.
 * @returns true when every record was written and its pair passes the check.
 */
function rerecord(git: Git, pairing: Pairing, records: readonly string[]): boolean {
  for (const record of records) {
    // Only a conflict in the record's content, with both sides present: a record one side deleted or renamed is not
    // re-recorded.
    const stages = new Set(lines(gitText(git, ['ls-files', '-u', '--', record])).map(line => line.split(/\s+/)[2]))
    if (!stages.has('2') || !stages.has('3')) return false
    // Either side's record serves as the file to overwrite: `--write` records the pair as the merged documents stand. The
    // tool names a pair by any of its files.
    if (git(['checkout', '--theirs', '--', record]).status !== 0) return false
    if (pairing(['--write', record]).status !== 0 || pairing([record]).status !== 0) return false
    if (git(['add', '--', record]).status !== 0) return false
  }
  return true
}

/**
 * Run git and return its standard output.
 * @param git - the git port.
 * @param args - git's arguments.
 * @returns standard output.
 * @throws BatchError with code `git` and git's error text on a nonzero exit.
 */
export function gitText(git: Git, args: readonly string[]): string {
  const run = git(args)
  if (run.status !== 0) throw new BatchError('git', `git ${args.join(' ')} exited ${String(run.status)}: ${run.stderr.trim()}`)
  return run.stdout
}

/**
 * The non-empty lines of a text.
 * @param text - the text.
 * @returns its lines without empty ones.
 */
export function lines(text: string): string[] {
  return text.split('\n').filter(line => line.length > 0)
}

/**
 * The branch HEAD is on.
 * @param git - the git port.
 * @returns its short name, or undefined when HEAD is detached.
 */
export function currentBranch(git: Git): string | undefined {
  const run = git(['symbolic-ref', '--short', '-q', 'HEAD'])
  return run.status === 0 ? run.stdout.trim() : undefined
}

/**
 * Whether the worktree equals HEAD: no tracked change and no untracked file outside the ignore rules.
 * @param git - the git port.
 * @returns true when clean.
 */
export function isClean(git: Git): boolean {
  return gitText(git, ['status', '--porcelain', '--untracked-files=all']) === ''
}

/**
 * The commit a revision names.
 * @param git - the git port.
 * @param revision - a branch, remote-tracking branch or commit.
 * @returns the commit id, or undefined when the revision names no commit.
 */
export function commitOf(git: Git, revision: string): string | undefined {
  const run = git(['rev-parse', '--verify', '-q', `${revision}^{commit}`])
  return run.status === 0 ? run.stdout.trim() : undefined
}

/** A branch name of word characters, dots, slashes and hyphens, starting with neither a hyphen nor a slash. */
const PLAIN_BRANCH = /^[\w.][\w./-]*$/

/**
 * Refuse a lane name that is not a branch name, such as one git would read as an option or a refspec, before git is given
 * it anywhere else.
 * @param git - the git port.
 * @param name - the lane's branch, local or remote-tracking.
 * @throws BatchError with code `unknown-lane`.
 */
export function assertLaneName(git: Git, name: string): void {
  if (!PLAIN_BRANCH.test(name) || git(['check-ref-format', '--branch', name]).status !== 0) {
    throw new BatchError('unknown-lane', `the lane ${name} is not a branch name; correct --lanes`)
  }
}

/**
 * A lane's tip, refusing a name that is not a branch name or names no commit.
 * @param git - the git port.
 * @param name - the lane's branch, local or remote-tracking.
 * @returns the tip's commit id.
 * @throws BatchError with code `unknown-lane`.
 */
export function laneTip(git: Git, name: string): string {
  assertLaneName(git, name)
  const tip = commitOf(git, name)
  if (tip === undefined) throw new BatchError('unknown-lane', `the lane branch ${name} does not exist; fetch it or correct --lanes`)
  return tip
}

/**
 * Refuse a lane named by a local branch that differs from the remote's branch of the same name. The local branch is often
 * a lane worktree's checkout, which falls behind when the lane's branch is pushed from elsewhere, such as an integrator's
 * rebase; batching it would replay commits nobody gated.
 * @param git - the git port.
 * @param name - the lane, local or remote-tracking.
 * @param tip - the lane's tip as named.
 * @param remote - the remote.
 * @throws BatchError with code `stale-lane`, naming both commits.
 */
export function assertCurrentLane(git: Git, name: string, tip: string, remote: string): void {
  if (name.startsWith(`${remote}/`)) return
  const tracking = commitOf(git, `refs/remotes/${remote}/${name}`)
  if (tracking !== undefined && tracking !== tip) {
    throw new BatchError('stale-lane', `the lane ${name} is ${tip} here and ${tracking} on ${remote}; push it, or pass ${remote}/${name} to batch the pushed branch`)
  }
}

/**
 * A lane as the batch replays it: the commits from its merge base with the trunk to its tip.
 * @param git - the git port.
 * @param name - the lane's branch.
 * @param tip - its tip.
 * @param start - the trunk commit the batch builds on.
 * @returns the lane.
 */
export function inspectLane(git: Git, name: string, tip: string, start: string): Lane {
  const base = gitText(git, ['merge-base', start, tip]).trim()
  const range = `${base}..${tip}`
  return {
    name,
    tip,
    base,
    commits: lines(gitText(git, ['rev-list', '--reverse', '--topo-order', range])),
    merges: lines(gitText(git, ['rev-list', '--merges', range])),
  }
}

/**
 * Move the candidate branch, which HEAD is on, and the worktree to a commit.
 * @param git - the git port.
 * @param commit - the commit.
 */
export function resetTo(git: Git, commit: string): void {
  gitText(git, ['reset', '--quiet', '--hard', commit])
}

/** A lane replayed, or why it was set aside. */
export type LaneResult =
  | { readonly kind: 'applied', readonly application: Application }
  | { readonly kind: 'set-aside', readonly reason: SetAside }

/**
 * Whether a commit whose pick conflicted only in pairing records is one the candidate already holds, so dropping it loses
 * nothing: an earlier lane replayed that very commit, or `git cherry` finds a commit with an equal patch between it and
 * the candidate before this lane; and the pick's merge leaves every other file it changes as the candidate has it, so
 * only the records, derived from the documents and re-recorded since, would change. The lane's own commits do not count,
 * and a change an earlier lane or the trunk made and then reverted is not held, since the pick brings it back.
 * @param git - the git port.
 * @param original - the lane's commit, mid-pick.
 * @param before - the candidate before this lane.
 * @param earlier - the commits earlier lanes replayed, by their ids on their lanes.
 * @returns whether the candidate holds the commit already.
 */
function heldAlready(git: Git, original: string, before: string, earlier: ReadonlySet<string>): boolean {
  if (!earlier.has(original)) {
    // A failure, such as a commit with no parent, reads as not held.
    const cherry = git(['cherry', before, original, `${original}^`])
    if (cherry.status !== 0 || !lines(cherry.stdout).includes(`- ${original}`)) return false
  }
  const changed = lines(gitText(git, ['diff-tree', '--no-commit-id', '--name-only', '-r', '--no-renames', `${original}^`, original]))
  const documents = changed.filter(path => !PAIRING_RECORD.test(path))
  return documents.length === 0 || git(['diff', '--cached', '--quiet', 'HEAD', '--', ...documents]).status === 0
}

/**
 * Replay a lane onto HEAD. A lane with merge commits or no commits is set aside before anything changes; a lane that
 * fails to apply leaves HEAD where it was.
 * @param git - the git port.
 * @param lane - the lane.
 * @param pairing - the pairing tool, which resolves a conflict only in pairing records; without it such a lane is set aside.
 * @param earlier - the commits the lanes before this one replayed, by their ids on their lanes; dropped here.
 * @returns the replayed commits and the paths they change, or why the lane was set aside.
 */
export function applyLane(git: Git, lane: Lane, pairing?: Pairing, earlier: ReadonlySet<string> = new Set()): LaneResult {
  if (lane.merges.length > 0) return { kind: 'set-aside', reason: { kind: 'merge-commits', commits: lane.merges } }
  if (lane.commits.length === 0) return { kind: 'set-aside', reason: { kind: 'no-commits' } }
  const before = gitText(git, ['rev-parse', 'HEAD']).trim()
  const commits: Application['commits'] = []
  const rerecorded = new Set<string>()
  for (const original of lane.commits) {
    const pick = git(['cherry-pick', '--allow-empty', original])
    if (pick.status === 0) {
      commits.push({ original, applied: gitText(git, ['rev-parse', 'HEAD']).trim() })
      continue
    }
    const conflicts = lines(gitText(git, ['diff', '--name-only', '--diff-filter=U']))
    if (conflicts.length === 0 && isClean(git)) {
      // The candidate already holds this change, so the commit became empty: drop it and go on.
      gitText(git, ['cherry-pick', '--skip'])
      commits.push({ original, applied: null })
      continue
    }
    // A commit an earlier lane already brought, picked again onto records re-recorded since: drop it, as an empty pick is.
    const recordsOnly = conflicts.length > 0 && conflicts.every(path => PAIRING_RECORD.test(path))
    if (recordsOnly && heldAlready(git, original, before, earlier)) {
      gitText(git, ['cherry-pick', '--abort'])
      commits.push({ original, applied: null })
      continue
    }
    // A conflict only in pairing records, with every document merged: re-record them and finish the pick.
    let finished: ProcessRun | undefined
    if (pairing !== undefined && recordsOnly && rerecord(git, pairing, conflicts)) {
      // The commit hooks run here as for any commit; a hook that refuses sets the lane aside with its first line.
      finished = git(['-c', 'core.editor=true', 'cherry-pick', '--continue'])
      if (finished.status === 0) {
        commits.push({ original, applied: gitText(git, ['rev-parse', 'HEAD']).trim() })
        for (const path of conflicts) rerecorded.add(path)
        continue
      }
    }
    // The status is ignored: a pick that failed before it started leaves no cherry-pick to abort.
    git(['cherry-pick', '--abort'])
    resetTo(git, before)
    const failed = (run: ProcessRun, what: string): SetAside => ({ kind: 'pick-failed', commit: original, detail: `${what}${lines(run.stderr)[0] ?? `exit ${String(run.status)}`}` })
    return {
      kind: 'set-aside',
      reason: finished !== undefined ? failed(finished, 'the pairing records were re-recorded, but git cherry-pick --continue failed: ') : conflicts.length > 0 ? { kind: 'conflict', commit: original, paths: conflicts } : failed(pick, ''),
    }
  }
  const after = gitText(git, ['rev-parse', 'HEAD']).trim()
  const paths = lines(gitText(git, ['diff', '--name-only', '--no-renames', before, after]))
  return { kind: 'applied', application: { lane: lane.name, before, after, commits, paths, ...rerecorded.size === 0 ? {} : { rerecorded: [...rerecorded].sort() } } }
}

/** A candidate built from the start commit. */
export interface Assembly {
  /** The candidate's commit. */
  readonly commit: string
  /** The lanes that applied, in order. */
  readonly applied: readonly Application[]
  /** The lanes that did not, with why. */
  readonly setAside: readonly { readonly lane: string, readonly reason: SetAside }[]
}

/**
 * Build a candidate on the candidate branch: reset it to the start commit and replay the lanes in order.
 * @param git - the git port.
 * @param start - the trunk commit.
 * @param lanes - the lanes, in batch order.
 * @param pairing - the pairing tool, for a lane that conflicts only in pairing records.
 * @returns the candidate.
 */
export function assemble(git: Git, start: string, lanes: readonly Lane[], pairing?: Pairing): Assembly {
  resetTo(git, start)
  const applied: Application[] = []
  const setAside: { lane: string, reason: SetAside }[] = []
  const earlier = new Set<string>()
  for (const lane of lanes) {
    const result = applyLane(git, lane, pairing, earlier)
    if (result.kind === 'set-aside') {
      setAside.push({ lane: lane.name, reason: result.reason })
      continue
    }
    applied.push(result.application)
    for (const { original } of result.application.commits) earlier.add(original)
  }
  return { commit: gitText(git, ['rev-parse', 'HEAD']).trim(), applied, setAside }
}
