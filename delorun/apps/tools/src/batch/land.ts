/**
 * Landing a passed candidate as its lanes' pull requests, one at a time in batch order, so the trunk takes the
 * candidate's trees through squash merges instead of one direct push. For each lane:
 *
 * 1. The trunk's tree must equal the candidate's tree before the lane, so nothing landed beside the batch.
 * 2. When git's merge of the pull request's head into the trunk does not give the candidate's tree after the lane (a
 *    conflict included), its branch is pointed at one commit whose tree is that tree and whose parent is the current
 *    trunk, pushed only while the branch still points at the head the batch knows (`--force-with-lease`); the pre-push
 *    hook runs as for any lane branch. The commit carries the lane tip's message and author, whose sign-off it holds.
 *    The merge is predicted as GitHub makes it, with git's text merge: every merge driver the clone configures, such as
 *    the translation records' and the ledger's, is turned off, so a file one of them would merge counts as a conflict.
 * 3. GitHub must report the pull request open and mergeable at that head, and the trunk must not have moved since step 1.
 *    When GitHub reports a head the batch has not pushed as conflicting, the branch is pointed as in step 2 instead.
 * 4. The pull request is squash-merged at that head (`--match-head-commit`), with the subject and body from
 *    `<messages>/<number>.txt`, which the integrator writes: the first line is the subject and the text after the first
 *    blank line the body. The tool never writes a message itself.
 * 5. The trunk's tree must then equal the candidate's tree after the lane. The trunk decides, not `gh`'s exit status:
 *    GitHub can make the squash commit, fail the call and leave the pull request open.
 *
 * Every pull request, which must target the trunk, and every message is found before anything changes. The landing
 * stops at the first refusal or mismatch. Each push and each merge is recorded before it is asked for, and each merge
 * again once confirmed, so `--resume` continues after the last one: a push the branch shows made is not made again, and a
 * merge GitHub shows made at its head is confirmed, not repeated. Each merge puts on the trunk the candidate's tree after one lane, which the merge tier gated only as part of
 * the whole candidate.
 *
 * @module @delorun/tools/batch/land
 */
import { join } from 'node:path'
import { z } from 'zod'
import { commitOf, gitText, lines } from './candidate.ts'
import type { Ports } from './process.ts'
import type { Application, Files, Lane, Outcome, Step } from './state.ts'

/** How often GitHub is asked again while it has not yet computed a pull request's state. */
export const POLL_TRIES = 20
/** The wait between two such questions. */
export const POLL_MS = 3000

/** An open pull request, as `gh pr list --json number,headRefName,headRefOid,baseRefName` lists it. */
const ListedSchema = z.array(z.object({ number: z.number().int().positive(), headRefName: z.string(), headRefOid: z.string(), baseRefName: z.string() }))

/** A pull request, as `gh pr view --json state,headRefOid,mergeable` shows it. */
const ViewedSchema = z.object({ state: z.string(), headRefOid: z.string(), mergeable: z.string() })

/** What the landing needs from the batch. */
export interface LandingPlan {
  readonly id: string
  readonly remote: string
  readonly trunk: string
  /** The directory of the squash messages, `<number>.txt`. */
  readonly messages: string
  /** The included lanes in batch order, each with its replay onto the candidate that passed. */
  readonly lanes: readonly { readonly lane: Lane, readonly application: Application }[]
}

/** The landing's side effects. */
export interface LandingDeps {
  readonly ports: Ports
  readonly files: Files
  /**
   * Block for a while.
   * @param ms - the milliseconds.
   */
  readonly wait: (ms: number) => void
  /**
   * Print one progress line.
   * @param line - the line.
   */
  readonly say: (line: string) => void
}

/** The batch's recorded steps, which the landing reads and adds to. */
export interface LandingSteps {
  /**
   * A recorded step.
   * @param key - its key.
   * @returns the step, or undefined when none is recorded.
   */
  readonly recorded: (key: string) => Step | undefined
  /**
   * Record a step before the next action starts.
   * @param key - its key.
   * @param step - the step.
   */
  readonly record: (key: string, step: Step) => void
}

/** A refusal or mismatch that stops the landing. */
class Stop extends Error {}

/**
 * The branch a lane's pull request comes from: the lane without its remote's prefix.
 * @param lane - the lane, local or remote-tracking.
 * @param remote - the remote.
 * @returns the branch name.
 */
export function branchOf(lane: string, remote: string): string {
  return lane.startsWith(`${remote}/`) ? lane.slice(remote.length + 1) : lane
}

/**
 * A squash message's subject and body.
 * @param text - the message file's text: a subject line, then a blank line and the body.
 * @returns the subject and the body, or undefined when the subject is empty.
 */
export function squashMessage(text: string): { readonly subject: string, readonly body: string } | undefined {
  const [subject = '', ...rest] = text.replace(/\r\n/g, '\n').split('\n')
  if (subject.trim().length === 0) return undefined
  return { subject: subject.trim(), body: rest.join('\n').trim() }
}

/**
 * Land the lanes' pull requests in order.
 * @param plan - the lanes and where they land.
 * @param deps - the side effects.
 * @param steps - the batch's recorded steps.
 * @returns `landed` at the trunk's last commit, or `land-stopped` with why and the lanes merged before.
 */
export function landPullRequests(plan: LandingPlan, deps: LandingDeps, steps: LandingSteps): Outcome {
  const { git } = deps.ports
  const merged: string[] = []
  const stop = (detail: string): never => {
    throw new Stop(detail)
  }
  const gh = (args: readonly string[]): string => {
    const run = deps.ports.gh(args)
    if (run.status !== 0) stop(`gh ${args.slice(0, 3).join(' ')} exited ${String(run.status)}: ${run.stderr.trim().split('\n')[0] ?? ''}`)
    return run.stdout
  }
  const json = <T>(schema: z.ZodType<T>, args: readonly string[]): T => {
    let parsed: unknown
    try {
      parsed = JSON.parse(gh(args))
    } catch (error) {
      if (error instanceof Stop) throw error
      // SyntaxError: gh printed something other than the JSON asked for.
      return stop(`gh ${args.slice(0, 3).join(' ')} printed no JSON`)
    }
    const result = schema.safeParse(parsed)
    return result.success ? result.data : stop(`gh ${args.slice(0, 3).join(' ')} printed JSON of another shape`)
  }
  const view = (pr: number): z.infer<typeof ViewedSchema> => json(ViewedSchema, ['pr', 'view', String(pr), '--json', 'state,headRefOid,mergeable'])
  const poll = (pr: number, ready: (seen: z.infer<typeof ViewedSchema>) => boolean, what: string): z.infer<typeof ViewedSchema> => {
    for (let tries = 1; ; tries += 1) {
      const seen = view(pr)
      if (ready(seen)) return seen
      if (tries >= POLL_TRIES) return stop(`#${String(pr)}: GitHub did not show ${what} after ${String(POLL_TRIES)} tries`)
      deps.wait(POLL_MS)
    }
  }
  const trunkNow = (): string => {
    gitText(git, ['fetch', '--quiet', plan.remote, plan.trunk])
    return commitOf(git, `refs/remotes/${plan.remote}/${plan.trunk}`) ?? stop(`${plan.remote}/${plan.trunk} is gone after a fetch`)
  }
  /**
   * The configuration that turns off every merge driver this clone sets, so git merges as GitHub does, with its text
   * merge: a driver set to `false` fails, and the file counts as a conflict.
   * @returns the `-c` arguments.
   */
  const withoutDrivers = (): string[] => {
    // Status 1 when the clone sets no driver.
    const listed = git(['config', '--name-only', '--get-regexp', '^merge\\..+\\.driver$'])
    return lines(listed.stdout).flatMap(name => ['-c', `${name}=false`])
  }
  const treeOf = (commit: string): string => gitText(git, ['rev-parse', `${commit}^{tree}`]).trim()
  const rebuilt = (tip: string, tree: string, parent: string): string => {
    const [name = '', email = ''] = gitText(git, ['log', '-1', '--format=%an%x00%ae', tip]).trim().split('\0')
    const message = gitText(git, ['log', '-1', '--format=%B', tip]).trim()
    return gitText(git, ['-c', `author.name=${name}`, '-c', `author.email=${email}`, 'commit-tree', tree, '-p', parent, '-m', message]).trim()
  }

  try {
    // Every pull request and message first, so a missing one stops the landing before anything changes.
    const prepared = plan.lanes.map(({ lane, application }) => {
      const done = steps.recorded(`land:${lane.name}:merged`)
      if (done?.kind === 'merged') return { lane, application, kind: 'done' as const }
      // A merge that was asked for but not recorded: GitHub may have made it before the batch stopped.
      const merging = steps.recorded(`land:${lane.name}:merging`)
      if (merging?.kind === 'merging') {
        const seen = view(merging.pr)
        if (seen.state === 'MERGED' && seen.headRefOid === merging.head) return { lane, application, kind: 'finish' as const, pr: merging.pr, head: merging.head }
        // GitHub can make the squash commit, fail the call and leave the pull request open: the trunk says it merged.
        if (treeOf(trunkNow()) === treeOf(application.after)) return { lane, application, kind: 'finish' as const, pr: merging.pr, head: merging.head }
      }
      const branch = branchOf(lane.name, plan.remote)
      const open = json(ListedSchema, ['pr', 'list', '--head', branch, '--state', 'open', '--json', 'number,headRefName,headRefOid,baseRefName']).filter(pr => pr.headRefName === branch)
      const pr = open.length === 1 ? open[0] : undefined
      if (pr === undefined) return stop(`${branch} has ${String(open.length)} open pull requests; the landing needs exactly one`)
      if (pr.baseRefName !== plan.trunk) stop(`#${String(pr.number)}: it targets ${pr.baseRefName}, not ${plan.trunk}`)
      // A push recorded before it was made: the branch is at the recorded commit when it was made, or still at the tip.
      const recorded = steps.recorded(`land:${lane.name}:pushed`)
      const planned = recorded?.kind === 'lane-pushed' ? recorded.commit : undefined
      const pushed = planned !== undefined && pr.headRefOid === planned
      const head = pushed ? planned : lane.tip
      if (pr.headRefOid !== head) stop(`#${String(pr.number)}: its head is ${pr.headRefOid.slice(0, 12)}, not ${head.slice(0, 12)}, which the batch gated; the lane moved, so start a new batch`)
      const path = join(plan.messages, `${String(pr.number)}.txt`)
      const text = deps.files.read(path)
      const message = text === undefined ? stop(`#${String(pr.number)}: no squash message at ${path}`) : squashMessage(text) ?? stop(`#${String(pr.number)}: ${path} has no subject line`)
      return { lane, application, kind: 'land' as const, branch, pr: pr.number, head, pushed, planned, message }
    })

    /**
     * Check the trunk after a lane's merge and record the merge.
     * @param name - the lane.
     * @param number - its pull request.
     * @param head - the head it merged at.
     * @param application - its replay onto the candidate.
     */
    const confirm = (name: string, number: number, head: string, application: Application): void => {
      const after = trunkNow()
      if (treeOf(after) !== treeOf(application.after)) stop(`#${String(number)}: after its merge ${plan.remote}/${plan.trunk} at ${after.slice(0, 12)} does not hold the candidate's tree after ${name}`)
      steps.record(`land:${name}:merged`, { kind: 'merged', lane: name, pr: number, head, trunk: after })
      merged.push(name)
    }

    for (const entry of prepared) {
      const { lane, application } = entry
      if (entry.kind === 'done') {
        merged.push(lane.name)
        continue
      }
      if (entry.kind === 'finish') {
        confirm(lane.name, entry.pr, entry.head, application)
        continue
      }
      const pr = `#${String(entry.pr)}`
      const trunk = trunkNow()
      const beside = (at: string): string => `${pr}: ${plan.remote}/${plan.trunk} at ${at.slice(0, 12)} does not hold the candidate's tree before ${lane.name}; something landed beside the batch`
      if (treeOf(trunk) !== treeOf(application.before)) stop(beside(trunk))
      let head = entry.head
      let pointed = entry.pushed
      /**
       * Point the lane's branch at one commit with the candidate's tree after the lane on this trunk.
       * @param why - what the batch saw, for the log.
       */
      const point = (why: string): void => {
        // A push recorded but not made is made with the same commit, when that commit still sits on this trunk.
        const reuse = entry.planned !== undefined && gitText(git, ['rev-parse', `${entry.planned}^`]).trim() === trunk ? entry.planned : undefined
        const commit = reuse ?? rebuilt(lane.tip, treeOf(application.after), trunk)
        deps.say(`delorun batch: ${pr} ${why}; pointing ${entry.branch} at ${commit.slice(0, 12)}, the candidate's tree after it on ${trunk.slice(0, 12)}`)
        steps.record(`land:${lane.name}:pushed`, { kind: 'lane-pushed', lane: lane.name, pr: entry.pr, commit })
        const push = deps.ports.pushLane({ remote: plan.remote, trunk: plan.trunk, branch: entry.branch, commit, expected: head })
        if (push.status !== 0) stop(`${pr}: pushing ${entry.branch} was refused: ${push.stderr.trim().split('\n').slice(-2).join(' ')}`)
        head = commit
        pointed = true
      }
      // The head merges into the trunk as the candidate did only when git's text merge of the two, the merge GitHub makes,
      // gives the candidate's tree after the lane; otherwise, conflicting or not, the branch becomes that tree on the trunk.
      const local = git([...withoutDrivers(), 'merge-tree', '--write-tree', trunk, head])
      if (local.status !== 0 || local.stdout.split('\n')[0] !== treeOf(application.after)) {
        if (entry.pushed) stop(`${pr} no longer merges as the candidate did after its branch was pointed at the candidate's tree`)
        point('does not merge as the candidate did')
      }
      const merges = (state: z.infer<typeof ViewedSchema>): boolean => state.headRefOid === head && state.mergeable !== 'UNKNOWN'
      let seen = poll(entry.pr, merges, `whether ${head.slice(0, 12)} merges`)
      if (seen.state === 'OPEN' && seen.mergeable === 'CONFLICTING' && !pointed) {
        point('conflicts on GitHub, though git merges it here as the candidate did')
        seen = poll(entry.pr, merges, `whether ${head.slice(0, 12)} merges`)
      }
      if (seen.state !== 'OPEN') stop(`${pr} is ${seen.state.toLowerCase()}, not open`)
      if (seen.mergeable !== 'MERGEABLE') stop(`${pr}: GitHub reports it ${seen.mergeable.toLowerCase()}, though it merges into the trunk as the candidate did`)
      // The trunk again, just before the merge: GitHub merges into whatever the trunk is then.
      const now = trunkNow()
      if (now !== trunk) stop(beside(now))
      deps.say(`delorun batch: squash-merging ${pr} at ${head.slice(0, 12)}`)
      steps.record(`land:${lane.name}:merging`, { kind: 'merging', lane: lane.name, pr: entry.pr, head })
      const merge = deps.ports.gh(['pr', 'merge', String(entry.pr), '--squash', '--match-head-commit', head, '--subject', entry.message.subject, '--body', entry.message.body])
      if (merge.status !== 0) {
        // GitHub can make the squash commit and still fail the call, leaving the pull request open: the trunk, not the exit
        // status, says whether the merge was made, so the landing goes on when the trunk holds the lane's tree.
        const failure = `gh pr merge exited ${String(merge.status)}: ${(merge.stderr.trim().split('\n')[0] ?? '').replace(/\.$/, '')}`
        const after = trunkNow()
        if (treeOf(after) !== treeOf(application.after)) stop(`${pr}: ${failure}; ${plan.remote}/${plan.trunk} at ${after.slice(0, 12)} does not hold its tree, so it did not merge`)
        deps.say(`delorun batch: ${pr}: ${failure}, but ${plan.remote}/${plan.trunk} holds the candidate's tree after it; going on (close the pull request by hand if GitHub left it open)`)
      }
      confirm(lane.name, entry.pr, head, application)
    }
    return { kind: 'landed', commit: trunkNow() }
  } catch (error) {
    if (!(error instanceof Stop)) throw error
    return { kind: 'land-stopped', detail: error.message, merged }
  }
}
