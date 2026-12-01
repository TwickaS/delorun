/**
 * The nightly carry: each night, carry the carry corpora (`corpus2/`, `corpus3/`) from where they stood onto the new
 * commit of `main`, by three-way merge, and report the two rates decision L403 asks every nightly for: updates that need
 * no hand resolution, and clean carries per change.
 *
 * A change is a stored request, its patch and one check (`<package>/tests/carry-<id>.spec.ts`). The state directory keeps
 * each change's last carried commit. A night carries every change along `main`'s first-parent heads at 14:00 UTC of each
 * day since the last run, ending at `--to`, so a missed night is caught up day by day. When a carry conflicts, or its
 * check fails, the change is held at its last good point and reported as "redo needed": nothing here calls a model.
 * A blind redo made from the request alone is stored as `<state>/redo/<id>/<commit>.patch` (or in the corpus,
 * `<corpus>/<id>/redo/<commit>.patch`), a diff against that commit, and the next night applies it and carries on. A
 * held change is also tried again each night, so a later upstream commit that lets it carry cleanly and pass its check
 * releases it without a redo.
 *
 * Usage: `node_modules/.bin/tsx delorun/apps/tools/src/carry/nightly.ts --source <repository> --to <commit> --state <dir>
 * [--checks <installed clone>] [--date <YYYY-MM-DD>]`. With `--checks`, every change carried onto `--to` has its check run
 * in that clone, which must be checked out at `--to`, installed and clean; each check runs in a bubblewrap sandbox of
 * its own where only that clone is writable ({@link sandboxed}). `nightly.sh` runs one night inside a wider sandbox.
 *
 * @module @delorun/tools/carry/nightly
 */
import { spawnSync, type SpawnSyncReturns } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { stripVTControlCharacters } from 'node:util'

/** The corpora the nightly carries, beside this file. */
export const CORPORA: readonly string[] = ['corpus2', 'corpus3'].map(name => join(import.meta.dirname, name))

/** One change of a corpus. */
export interface Change {
  /** The change's id, unique across corpora (`n01`, `h05`). */
  readonly id: string
  /** The corpus directory that holds it. */
  readonly corpus: string
  /** What the change was written against: `main <UTC time>` or a commit (`resolveBase`). */
  readonly base: string
  /** The change's patch against its base: the edit and its check. */
  readonly patch: string
  /** The check's spec path, relative to the repository root. */
  readonly spec: string
}

/** Where one change stands. */
export interface ChangeState {
  /** The commit holding the change carried onto `point`. */
  readonly commit: string
  /** The point of `main` it was last carried onto cleanly. */
  readonly point: string
  /** `clean`, or `redo-needed` when a carry conflicted or a check failed and the change is held at `point`. */
  readonly status: 'clean' | 'redo-needed'
  /** For `redo-needed`: the commit a redo must be made against. */
  readonly target?: string
  /** For `redo-needed`: what held it. */
  readonly reason?: 'conflict' | 'check'
}

/** One night, as the history counts it. */
export interface NightRecord {
  /** The night's date, `YYYY-MM-DD`. */
  readonly date: string
  /** The commit the night carried to. */
  readonly to: string
  /** The updates carried that night (one per day caught up). */
  readonly updates: number
  /** Of those, the updates where some change needed a hand resolution. */
  readonly updatesNeedingHand: number
}

/** The state directory's record. */
export interface CarryState {
  /** The record's format. */
  readonly schema: 'delorun.carry-state/1'
  /** The last point every carry ran to; absent before the first night. */
  readonly point?: string
  /** Each change's standing, by id. */
  readonly changes: Readonly<Record<string, ChangeState>>
  /** Every night so far, oldest first. */
  readonly nights: readonly NightRecord[]
}

/** What happened to one change at one update. */
export interface Carry {
  /** The change's id. */
  readonly id: string
  /** The point carried onto. */
  readonly point: string
  /**
   * `clean`: carried by merge; `redone`: a stored redo was applied; `conflict`: newly held by a conflict; `held`: still
   * held from an earlier update; `check-failed`: carried, but its check failed at `--to`, so it is held.
   */
  readonly outcome: 'clean' | 'redone' | 'conflict' | 'held' | 'check-failed'
  /** Git's conflict lines, or the failing check's summary. */
  readonly detail?: readonly string[]
}

/** One update's carries. */
export interface UpdateReport {
  /** The point of `main` this update carried onto. */
  readonly point: string
  /** Every change's outcome. */
  readonly carries: readonly Carry[]
  /** Whether some change needed a hand resolution at this update. */
  readonly needsHand: boolean
}

/** The night's report, written to `<state>/reports/<date>.json`. */
export interface NightReport {
  /** The report's format. */
  readonly schema: 'delorun.carry-night/1'
  /** The night's date. */
  readonly date: string
  /** The point the night started from. */
  readonly from: string
  /** The commit it carried to. */
  readonly to: string
  /** Whether `to` does not descend from `from`, as after a rewritten history: the night is one jump, not daily points. */
  readonly rewound: boolean
  /** The updates, oldest first. */
  readonly updates: readonly UpdateReport[]
  /** How many changes stand carried cleanly onto `to`. */
  readonly clean: number
  /** How many changes the corpora hold. */
  readonly total: number
  /** Changes held for a redo, with the commit to redo against. */
  readonly redoNeeded: readonly { readonly id: string, readonly target: string, readonly reason: 'conflict' | 'check' }[]
  /** Updates needing no hand resolution, over every night so far. */
  readonly updatesWithoutHand: { readonly count: number, readonly of: number }
  /** The one-line summary the job prints. */
  readonly line: string
}

/** The result of running one change's check. */
export interface CheckOutcome {
  /** Whether the check passed. */
  readonly pass: boolean
  /** Its summary lines, for the report. */
  readonly detail: readonly string[]
}

/** Runs one change's check on a tree: the clone is at `to` with the change's diff applied. */
export type CheckRunner = (clone: string, spec: string) => CheckOutcome

const IDENTITY = ['-c', 'user.name=Delorun carry', '-c', 'user.email=carry@delorun.invalid'] as const
const MERGE = ['-c', 'merge.renames=true', '-c', 'merge.directoryRenames=true', '-c', 'rerere.enabled=false'] as const

/**
 * Run git without throwing.
 * @param cwd - the repository.
 * @param args - git's arguments.
 * @param input - text for git's standard input.
 * @returns the exit status and the combined output.
 */
function run(cwd: string, args: readonly string[], input?: string): { readonly status: number, readonly output: string } {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', input, maxBuffer: 64 * 1024 * 1024, timeout: 600_000 })
  return { status: result.status ?? 1, output: `${result.stdout}${result.stderr}` }
}

/**
 * Run git and return its trimmed output.
 * @param cwd - the repository.
 * @param args - git's arguments.
 * @param input - text for git's standard input.
 * @returns the standard output, trimmed.
 * @throws {Error} when git fails.
 */
function git(cwd: string, args: readonly string[], input?: string): string {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', input, maxBuffer: 64 * 1024 * 1024, timeout: 600_000 })
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed in ${cwd}: ${result.stderr}`)
  return result.stdout.trim()
}

/**
 * Read the changes of the given corpora. A corpus directory holds `base` (what its changes were written against, as `resolveBase` reads it)
 * and one folder per change with `change.patch`; the check is the patch's `tests/carry-<id>.spec.ts`.
 * @param corpora - the corpus directories.
 * @returns every change, ordered by id.
 * @throws {Error} when a change has no check, or two corpora share an id.
 */
export function readCorpora(corpora: readonly string[]): Change[] {
  const changes = corpora.flatMap((corpus) => {
    const base = readFileSync(join(corpus, 'base'), 'utf8').trim()
    return readdirSync(corpus, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && existsSync(join(corpus, entry.name, 'change.patch')))
      .map((entry) => {
        const patch = join(corpus, entry.name, 'change.patch')
        const spec = readFileSync(patch, 'utf8').split('\n')
          .map(line => /^\+\+\+ b\/(?<path>.+\/tests\/carry-[^/]+\.spec\.ts)$/u.exec(line)?.groups?.path)
          .find(path => path !== undefined)
        if (spec === undefined) throw new Error(`carry: ${entry.name} in ${corpus} has no tests/carry-<id>.spec.ts check`)
        if (!/^[a-z][a-z0-9-]*$/u.test(entry.name)) throw new Error(`carry: the change id ${entry.name} in ${corpus} is not lower-case letters, digits and dashes`)
        return { id: entry.name, corpus, base, patch, spec }
      })
  })
  const ids = new Set<string>()
  for (const change of changes) {
    if (ids.has(change.id)) throw new Error(`carry: the change id ${change.id} appears in two corpora`)
    ids.add(change.id)
  }
  return changes.sort((left, right) => left.id.localeCompare(right.id))
}

/**
 * The points a night carries onto: `main`'s first-parent head at 14:00 UTC on each day after `from`'s day, up to `to`,
 * then `to` itself; a head equal to the one before it is left out. A bare date would mean that day at the current time
 * of day (git's approxidate), so the points are pinned at 14:00 UTC.
 * @param repo - a repository holding both commits.
 * @param from - the last point carried to.
 * @param to - the night's commit; `from` must be on its first-parent history.
 * @returns the full commit ids, oldest first; empty when `to` is `from`.
 */
export function dailyPoints(repo: string, from: string, to: string): string[] {
  const start = git(repo, ['rev-parse', `${from}^{commit}`])
  const end = git(repo, ['rev-parse', `${to}^{commit}`])
  if (start === end) return []
  // The committer time in seconds, so the day is the UTC day, whatever the committer's time zone.
  const day = (commit: string): number => Math.floor(Number(git(repo, ['show', '-s', '--format=%ct', commit])) / 86_400) * 86_400_000
  const points: string[] = []
  let previous = start
  for (let time = day(start) + 86_400_000; time <= day(end); time += 86_400_000) {
    const date = new Date(time).toISOString().slice(0, 10)
    const head = git(repo, ['rev-list', '-1', '--first-parent', `--before=${date}T14:00:00Z`, end])
    if (head === '' || head === previous || run(repo, ['merge-base', '--is-ancestor', previous, head]).status !== 0) continue
    points.push(head)
    previous = head
  }
  if (previous !== end) points.push(end)
  return points
}

/**
 * Find a stored blind redo of a change against a commit: `<state>/redo/<id>/<commit>.patch` first, then the corpus's
 * `<id>/redo/<commit>.patch`. A file name may abbreviate the commit to ten or more characters.
 * @param state - the state directory.
 * @param change - the change.
 * @param commit - the full commit the redo was made against.
 * @returns the patch's path, or undefined.
 */
export function findRedo(state: string, change: Change, commit: string): string | undefined {
  for (const dir of [join(state, 'redo', change.id), join(change.corpus, change.id, 'redo')]) {
    if (!existsSync(dir)) continue
    const name = readdirSync(dir).find((file) => {
      const prefix = file.replace(/\.patch$/u, '')
      return file.endsWith('.patch') && prefix.length >= 10 && commit.startsWith(prefix)
    })
    if (name !== undefined) return join(dir, name)
  }
  return undefined
}

/**
 * Commit a patch onto a point in the lab.
 * @param lab - the lab repository.
 * @param point - the commit to apply the patch onto.
 * @param patch - the patch file.
 * @param message - the commit message.
 * @returns the new commit, or undefined when the patch does not apply.
 */
function commitPatch(lab: string, point: string, patch: string, message: string): string | undefined {
  git(lab, ['checkout', '--quiet', '--force', '--detach', point])
  git(lab, ['clean', '-fdxq'])
  if (run(lab, ['apply', '--index', '--binary', patch]).status !== 0) {
    git(lab, ['reset', '--quiet', '--hard'])
    return undefined
  }
  git(lab, [...IDENTITY, 'commit', '--quiet', '--allow-empty', '-m', message])
  return git(lab, ['rev-parse', 'HEAD'])
}

/**
 * Carry one commit onto a point by three-way merge (`cherry-pick`, with rename detection and no recorded resolutions).
 * @param lab - the lab repository.
 * @param commit - the carried change's commit; its parent is the point it was carried onto before.
 * @param point - the new point.
 * @param message - the commit message.
 * @returns the new commit, or git's conflict lines.
 */
function pick(lab: string, commit: string, point: string, message: string): { readonly commit: string } | { readonly conflicts: string[] } {
  git(lab, ['checkout', '--quiet', '--force', '--detach', point])
  git(lab, ['clean', '-fdxq'])
  const result = run(lab, [...MERGE, ...IDENTITY, 'cherry-pick', '--no-commit', commit])
  const conflicts = result.output.split('\n').filter(line => line.startsWith('CONFLICT') || line.startsWith('error:'))
  if (result.status !== 0 || conflicts.length > 0) {
    run(lab, ['cherry-pick', '--abort'])
    run(lab, ['reset', '--quiet', '--hard'])
    return { conflicts: conflicts.length > 0 ? conflicts : [result.output.trim().split('\n').at(-1) ?? 'cherry-pick failed'] }
  }
  git(lab, [...IDENTITY, 'commit', '--quiet', '--allow-empty', '-m', message])
  return { commit: git(lab, ['rev-parse', 'HEAD']) }
}

/**
 * Make or refresh the lab: a clone of the source that shares its objects, so every commit of the source is in it.
 * @param source - the repository the nightly commits come from.
 * @param lab - the lab's path.
 */
function ensureLab(source: string, lab: string): void {
  if (!existsSync(join(lab, '.git'))) {
    mkdirSync(lab, { recursive: true })
    git(lab, ['clone', '--quiet', '--shared', '--no-checkout', resolve(source), '.'])
  }
  // Carried commits live only in the lab; they also get refs (`refs/carry/<id>`), and the lab never collects garbage.
  git(lab, ['config', 'gc.auto', '0'])
  git(lab, ['fetch', '--quiet', resolve(source), '+refs/heads/*:refs/remotes/source/*'])
}

/**
 * Carry one change onto one point.
 * @param lab - the lab repository.
 * @param stateDir - the state directory, for stored redos.
 * @param change - the change.
 * @param standing - where the change stands before this point.
 * @param point - the point.
 * @returns the change's new standing and what happened.
 */
function carryChange(lab: string, stateDir: string, change: Change, standing: ChangeState, point: string): { readonly standing: ChangeState, readonly carry: Carry } {
  let from = standing
  let redone = false
  if (from.status === 'redo-needed' && from.target !== undefined) {
    const redo = findRedo(stateDir, change, from.target)
    const commit = redo === undefined ? undefined : commitPatch(lab, from.target, redo, `redo ${change.id} at ${from.target}`)
    if (commit !== undefined) {
      from = { commit, point: from.target, status: 'clean' }
      redone = true
    }
  }
  if (from.point === point) {
    return { standing: from, carry: { id: change.id, point, outcome: redone ? 'redone' : 'clean' } }
  }
  const result = pick(lab, from.commit, point, `carry ${change.id} onto ${point}`)
  if ('commit' in result) {
    return { standing: { commit: result.commit, point, status: 'clean' }, carry: { id: change.id, point, outcome: redone ? 'redone' : 'clean' } }
  }
  const redo = findRedo(stateDir, change, point)
  const commit = redo === undefined ? undefined : commitPatch(lab, point, redo, `redo ${change.id} at ${point}`)
  if (commit !== undefined) {
    return { standing: { commit, point, status: 'clean' }, carry: { id: change.id, point, outcome: 'redone' } }
  }
  const held = from.status === 'redo-needed' && !redone
  return {
    standing: { commit: from.commit, point: from.point, status: 'redo-needed', target: point, reason: 'conflict' },
    carry: { id: change.id, point, outcome: held ? 'held' : 'conflict', detail: result.conflicts },
  }
}

/**
 * Read the state record, or a fresh one.
 * @param stateDir - the state directory.
 * @returns the state.
 */
export function readState(stateDir: string): CarryState {
  const path = join(stateDir, 'state.json')
  if (!existsSync(path)) return { schema: 'delorun.carry-state/1', changes: {}, nights: [] }
  return JSON.parse(readFileSync(path, 'utf8')) as CarryState
}

/**
 * Write a file whole: a reader sees the old file or the new one, never part of one.
 * @param path - the file.
 * @param text - its new content.
 */
function writeWhole(path: string, text: string): void {
  writeFileSync(`${path}.tmp`, text)
  renameSync(`${path}.tmp`, path)
}

/** What one night needs. */
export interface NightOptions {
  /** The repository the commits come from. */
  readonly source: string
  /** The night's commit of `main`. */
  readonly to: string
  /** The state directory: the record, the lab, the reports and the stored redos. */
  readonly state: string
  /** The changes to carry. */
  readonly changes: readonly Change[]
  /** The night's date, `YYYY-MM-DD`. */
  readonly date: string
  /** An installed clone at `to` and the check runner, to run every carried change's check there. */
  readonly checks?: { readonly clone: string, readonly runner: CheckRunner }
}

/**
 * Resolve a corpus's base. A base is `main <UTC time>`: the last commit on `main`'s first-parent line, walked oldest
 * first, whose committer time is not after that moment. That keeps commit identifiers out of maintained files, and it
 * survives a rewrite of the history that keeps committer dates. Any commit git can name also works.
 * @param lab - the repository; its `main` is the source's (`refs/remotes/source/main`) when it has one.
 * @param base - the base as a corpus's `base` file gives it.
 * @returns the commit.
 * @throws {Error} when the base is malformed or names nothing.
 */
export function resolveBase(lab: string, base: string): string {
  if (/^main\b/u.test(base)) {
    const dated = /^main (?<time>\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ)$/u.exec(base)?.groups?.time
    const time = dated === undefined ? Number.NaN : Date.parse(dated)
    if (dated === undefined || Number.isNaN(time) || new Date(time).toISOString() !== dated.replace('Z', '.000Z')) {
      throw new Error(`carry: the base "${base}" is not "main <YYYY-MM-DDTHH:MM:SSZ>"`)
    }
    const main = run(lab, ['rev-parse', '--verify', '--quiet', 'refs/remotes/source/main']).status === 0 ? 'refs/remotes/source/main' : 'main'
    // Oldest first, stopping at the first commit after the moment: a later commit with an older date never counts.
    let found: string | undefined
    for (const line of git(lab, ['log', '--first-parent', '--reverse', '--format=%H %ct', main]).split('\n').filter(Boolean)) {
      const [commit, seconds] = line.split(' ') as [string, string]
      if (Number(seconds) * 1000 > time) break
      found = commit
    }
    if (found === undefined) throw new Error(`carry: ${main} has no commit before ${dated}`)
    return found
  }
  const commit = run(lab, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${base}^{commit}`])
  if (commit.status !== 0) throw new Error(`carry: the base "${base}" is neither "main <time>" nor a commit in the lab`)
  return commit.output.trim()
}

/**
 * Carry every change onto the night's commit, through each day's head since the last night, run the checks at the
 * night's commit when asked, record the state and write the night's report.
 * @param options - the night's inputs.
 * @returns the night's report.
 * @throws {Error} when the corpora do not share one base, or a change's patch no longer applies to its base.
 */
export function carryNight(options: NightOptions): NightReport {
  const { source, state: stateDir, changes, date } = options
  const lab = join(stateDir, 'lab')
  mkdirSync(stateDir, { recursive: true })
  ensureLab(source, lab)
  const to = git(lab, ['rev-parse', `${options.to}^{commit}`])
  const before = readState(stateDir)
  // Only a first night needs the bases; a later one starts from the stored point.
  const bases = before.point === undefined ? new Set(changes.map(change => resolveBase(lab, change.base))) : new Set<string>()
  const start = before.point ?? [...bases][0]
  if (start === undefined) throw new Error('carry: no changes to carry')
  if (before.point === undefined && bases.size > 1) throw new Error('carry: the corpora must share one base for a first night')
  const standing = new Map<string, ChangeState>()
  for (const change of changes) {
    const known = before.changes[change.id]
    if (known !== undefined) {
      standing.set(change.id, known)
      continue
    }
    const base = resolveBase(lab, change.base)
    const commit = commitPatch(lab, base, change.patch, `change ${change.id}`)
    if (commit === undefined) throw new Error(`carry: ${change.id}'s patch does not apply to its base ${change.base}`)
    standing.set(change.id, { commit, point: base, status: 'clean' })
  }
  const atStart = new Map(standing)
  const updates: UpdateReport[] = []
  for (const point of dailyPoints(lab, start, to)) {
    const carries = changes.map((change) => {
      const next = carryChange(lab, stateDir, change, standing.get(change.id) ?? atStart.get(change.id) as ChangeState, point)
      standing.set(change.id, next.standing)
      return next.carry
    })
    updates.push({ point, carries, needsHand: carries.some(carry => carry.outcome === 'conflict' || carry.outcome === 'held') })
  }
  if (options.checks !== undefined && updates.length > 0) {
    const last = updates.at(-1) as UpdateReport
    const checked = last.carries.map((carry) => {
      const change = changes.find(candidate => candidate.id === carry.id) as Change
      const now = standing.get(carry.id) as ChangeState
      if (now.status !== 'clean' || now.point !== to) return carry
      const outcome = checkChange(lab, options.checks as { clone: string, runner: CheckRunner }, change, now.commit, to)
      if (outcome.pass) return carry
      // The change is held where it stood before tonight, so a broken carry is not carried on. A change already held
      // before tonight is still held, not newly failed, unless tonight applied its redo and the redo failed.
      const held = atStart.get(carry.id) as ChangeState
      standing.set(carry.id, { commit: held.commit, point: held.point, status: 'redo-needed', target: to, reason: 'check' })
      return { ...carry, outcome: held.status === 'redo-needed' && carry.outcome !== 'redone' ? 'held' as const : 'check-failed' as const, detail: outcome.detail }
    })
    updates[updates.length - 1] = { point: last.point, carries: checked, needsHand: checked.some(carry => carry.outcome !== 'clean' && carry.outcome !== 'redone') }
  }
  const night: NightRecord = { date, to, updates: updates.length, updatesNeedingHand: updates.filter(update => update.needsHand).length }
  // A night with nothing new (a rerun of the same commit) records nothing and counts no night.
  const nights = updates.length === 0 ? before.nights : [...before.nights, night]
  const after: CarryState = { schema: 'delorun.carry-state/1', point: to, changes: Object.fromEntries(standing), nights }
  const all = [...standing.entries()]
  const clean = all.filter(([, change]) => change.status === 'clean' && change.point === to).length
  const redoNeeded = all.filter(([, change]) => change.status === 'redo-needed')
    .map(([id, change]) => ({ id, target: change.target ?? change.point, reason: change.reason ?? 'conflict' }))
  const totalUpdates = nights.reduce((sum, record) => sum + record.updates, 0)
  const withoutHand = totalUpdates - nights.reduce((sum, record) => sum + record.updatesNeedingHand, 0)
  const newConflicts = updates.flatMap(update => update.carries).filter(carry => carry.outcome === 'conflict' || carry.outcome === 'check-failed').length
  const line = `nightly carry ${to.slice(0, 10)}: clean ${clean}/${changes.length}, new conflicts ${newConflicts}, redo needed ${redoNeeded.length}`
    + `, updates without hand resolution ${withoutHand}/${totalUpdates} (tonight ${updates.length - night.updatesNeedingHand}/${updates.length})`
  const rewound = run(lab, ['merge-base', '--is-ancestor', start, to]).status !== 0
  const report: NightReport = {
    schema: 'delorun.carry-night/1', date, from: start, to, rewound, updates, clean, total: changes.length, redoNeeded,
    updatesWithoutHand: { count: withoutHand, of: totalUpdates }, line: rewound ? `${line}, history rewound since ${start.slice(0, 10)}` : line,
  }
  if (updates.length === 0) return report
  for (const [id, change] of standing) git(lab, ['update-ref', `refs/carry/${id}`, change.commit])
  mkdirSync(join(stateDir, 'reports'), { recursive: true })
  writeWhole(join(stateDir, 'reports', `${date}-${to.slice(0, 10)}.json`), `${JSON.stringify(report, null, 2)}\n`)
  const statePath = join(stateDir, 'state.json')
  if (existsSync(statePath)) copyFileSync(statePath, `${statePath}.prev`)
  writeWhole(statePath, `${JSON.stringify(after, null, 2)}\n`)
  return report
}

/**
 * Run one change's check in the installed clone: apply the change's diff from `to`, run the check, then put the clone
 * back at `to` (installed files are kept).
 * @param lab - the lab holding the carried commit.
 * @param checks - the installed clone and the runner.
 * @param checks.clone - the installed clone, checked out at `to`.
 * @param checks.runner - runs one spec in the clone.
 * @param change - the change.
 * @param commit - the change carried onto `to`.
 * @param to - the night's commit.
 * @returns the check's outcome.
 */
function checkChange(lab: string, checks: { readonly clone: string, readonly runner: CheckRunner }, change: Change, commit: string, to: string): CheckOutcome {
  // The diff is kept byte for byte: trimming it would drop the space of a blank context line at its end.
  const diffResult = spawnSync('git', ['diff', '--binary', to, commit], { cwd: lab, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 600_000 })
  if (diffResult.status !== 0) return { pass: false, detail: [`git diff failed in the lab: ${diffResult.stderr.trim()}`] }
  const diff = diffResult.stdout
  const applied = run(checks.clone, ['apply', '--binary', '-'], diff)
  try {
    if (applied.status !== 0) return { pass: false, detail: [`the carried diff does not apply to the check clone: ${applied.output.trim()}`] }
    return checks.runner(checks.clone, change.spec)
  } finally {
    run(checks.clone, ['checkout', '--quiet', '--force', 'HEAD', '--', '.'])
    run(checks.clone, ['clean', '-fdq'])
  }
}

/**
 * The vitest config a check runs under, written into the check clone's root. A check imports packages by their public
 * names; here `@delorun/<name>` resolves to `delorun/packages/<name>/src/index.ts` and upstream packages to their sources
 * through `tsconfig.base.json`'s paths, so the clone needs an install and no build.
 */
export const CHECK_CONFIG = `import { join } from 'node:path'
import tsconfigPaths from 'vite-tsconfig-paths'
import { defineConfig } from 'vitest/config'
import { standardDecoratorPlugin } from './vitest.shared.ts'

const ROOT = process.cwd()

export default defineConfig({
  root: ROOT,
  plugins: [standardDecoratorPlugin(), tsconfigPaths({ projects: [join(ROOT, 'tsconfig.base.json')] })],
  resolve: { alias: [{ find: /^@delorun\\/([^/]+)$/u, replacement: join(ROOT, 'delorun/packages/$1/src/index.ts') }] },
  test: { include: ['**/tests/**/carry-*.spec.ts'], testTimeout: 60_000 },
})
`

/** The config's file name in the check clone; the clone's own ignore rules do not list it, so it is removed after the run. */
const CHECK_CONFIG_NAME = 'vitest.carry.config.ts'

/**
 * Run a command in a clone inside its own bubblewrap sandbox. Only the clone's work tree is writable (its `.git` is
 * read-only), the home directory is an empty tmpfs, the network namespace has only loopback, and the environment holds
 * only `PATH`, `HOME`, `CI`, `NO_COLOR` and bubblewrap's `PWD`. So a check cannot touch the state, the lab, the clone's git
 * directory or the person's files, and reaches no other process's port.
 * @param clone - the clone, the command's working directory and its only writable path.
 * @param argv - the command and its arguments.
 * @returns the finished process.
 */
export function sandboxed(clone: string, argv: readonly string[]): SpawnSyncReturns<string> {
  const node = dirname(dirname(realpathSync(process.execPath)))
  return spawnSync('bwrap', [
    '--unshare-all', '--die-with-parent', '--new-session', '--clearenv',
    '--setenv', 'PATH', `${node}/bin:/usr/bin:/bin`, '--setenv', 'HOME', '/tmp', '--setenv', 'CI', '1', '--setenv', 'NO_COLOR', '1',
    '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp', '--tmpfs', homedir(),
    '--ro-bind', node, node, '--bind', clone, clone,
    // The clone's git directory stays read-only: the night runs git there afterwards, so a hook or a config line written
    // by a check would run outside this sandbox, where the state is writable.
    ...(existsSync(join(clone, '.git')) ? ['--ro-bind', join(clone, '.git'), join(clone, '.git')] : []),
    '--chdir', clone, '--', ...argv,
  ], { encoding: 'utf8', timeout: CHECK_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 })
}

/**
 * Judge one finished check run. Every way the check itself can fail (a failing test, a spec that no longer loads or is
 * gone, a run past its time limit) holds the change; only a run the machine broke (no sandbox, a kill signal, a spawn
 * error) throws, so that a broken machine stops the night instead of holding every change.
 * @param spec - the spec path, for the message.
 * @param result - the finished process.
 * @returns the outcome, with vitest's summary lines.
 * @throws {Error} when the machine, not the check, stopped the run.
 */
export function judgeCheck(spec: string, result: Pick<SpawnSyncReturns<string>, 'status' | 'signal' | 'error' | 'stdout' | 'stderr'>): CheckOutcome {
  const output = stripVTControlCharacters(`${result.stdout ?? ''}${result.stderr ?? ''}`)
  const lines = output.split('\n')
  if ((result.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT') return { pass: false, detail: [`${spec}: no result within ${CHECK_TIMEOUT_MS / 1000} s`] }
  if (result.error !== undefined || result.status === null || lines.some(line => line.startsWith('bwrap: '))) {
    throw new Error(`carry: the check ${spec} was stopped by the machine (${result.error?.message ?? result.signal ?? 'bubblewrap'}): ${output.trim().split('\n').slice(-3).join(' | ')}`)
  }
  const detail = lines.filter(line => /Test Files |Tests |No test files|AssertionError|Error:/u.test(line)).slice(0, 5).map(line => line.trim())
  return { pass: result.status === 0, detail }
}

/** How long one check may run before it counts as failed. */
export const CHECK_TIMEOUT_MS = 600_000

/**
 * Run one check with vitest in the clone, in its own sandbox ({@link sandboxed}), and judge it ({@link judgeCheck}).
 * @param clone - the installed clone, with the change applied.
 * @param spec - the spec path.
 * @returns the outcome, with vitest's summary lines.
 */
export function vitestCheck(clone: string, spec: string): CheckOutcome {
  writeFileSync(join(clone, CHECK_CONFIG_NAME), CHECK_CONFIG)
  return judgeCheck(spec, sandboxed(clone, ['node_modules/.bin/vitest', 'run', '--root', '.', '--config', CHECK_CONFIG_NAME, spec]))
}

/**
 * Parse the command line.
 * @param argv - the arguments after the script.
 * @returns the options, or a usage error.
 */
export function parseArgs(argv: readonly string[]): { readonly source: string, readonly to: string, readonly state: string, readonly checks?: string, readonly date: string } | { readonly error: string } {
  const values = new Map<string, string>()
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index] ?? ''
    const value = argv[index + 1]
    if (!['--source', '--to', '--state', '--checks', '--date'].includes(flag) || value === undefined) return { error: `unknown or incomplete option ${flag}` }
    values.set(flag, value)
  }
  const source = values.get('--source')
  const to = values.get('--to')
  const state = values.get('--state')
  if (source === undefined || to === undefined || state === undefined) return { error: '--source, --to and --state are required' }
  const date = values.get('--date') ?? new Date().toISOString().slice(0, 10)
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(date)) return { error: '--date must be YYYY-MM-DD' }
  const checks = values.get('--checks')
  return { source, to, state, date, ...checks === undefined ? {} : { checks } }
}

/**
 * The command.
 * @param argv - the arguments after the script.
 * @returns the exit code: 0 when the night ran, whatever it found; 2 on a usage error.
 */
function main(argv: readonly string[]): number {
  const options = parseArgs(argv)
  if ('error' in options) {
    console.error(`carry nightly: ${options.error}\nusage: nightly.ts --source <repository> --to <commit> --state <dir> [--checks <installed clone>] [--date <YYYY-MM-DD>]`)
    return 2
  }
  const report = carryNight({
    source: options.source, to: options.to, state: options.state, date: options.date, changes: readCorpora(CORPORA),
    ...options.checks === undefined ? {} : { checks: { clone: resolve(options.checks), runner: vitestCheck } },
  })
  for (const held of report.redoNeeded) console.log(`carry nightly: redo needed: ${held.id} at ${held.target.slice(0, 10)} (${held.reason})`)
  console.log(report.line)
  return 0
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) process.exitCode = main(process.argv.slice(2))
