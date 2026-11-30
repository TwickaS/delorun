/**
 * Landing a passed candidate as its lanes' pull requests, one at a time in batch order, so the trunk takes the
 * candidate's trees through squash merges instead of one direct push. For each lane:
 *
 * 1. The trunk's tree must equal the candidate's tree before the lane, so nothing landed beside the batch.
 * 2. When GitHub reports the pull request conflicting, its branch is pointed at one commit whose tree is the candidate's
 *    tree after the lane and whose parent is the current trunk, pushed only while the branch still points at the head the
 *    batch knows (`--force-with-lease`); the pre-push hook runs as for any lane branch. The commit carries the lane tip's
 *    message and author, whose sign-off it holds.
 * 3. The pull request is squash-merged at that head (`--match-head-commit`), with the subject and body from
 *    `<messages>/<number>.txt`, which the integrator writes: the first line is the subject and the text after the first
 *    blank line the body. The tool never writes a message itself.
 * 4. The trunk's tree must then equal the candidate's tree after the lane.
 *
 * Every pull request and message is found before anything changes. The landing stops at the first refusal or mismatch;
 * each lane's push and merge is recorded as a step, so `--resume` continues after the last one recorded.
 *
 * @module @delorun/tools/batch/land
 */
import { join } from 'node:path'
import { z } from 'zod'
import { commitOf, gitText } from './candidate.ts'
import type { Ports } from './process.ts'
import type { Application, Files, Lane, Outcome, Step } from './state.ts'

/** How often GitHub is asked again while it has not yet computed a pull request's state. */
export const POLL_TRIES = 20
/** The wait between two such questions. */
export const POLL_MS = 3000

/** An open pull request, as `gh pr list --json number,headRefName,headRefOid` lists it. */
const ListedSchema = z.array(z.object({ number: z.number().int().positive(), headRefName: z.string(), headRefOid: z.string() }))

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
  const treeOf = (commit: string): string => gitText(git, ['rev-parse', `${commit}^{tree}`]).trim()

  try {
    // Every pull request and message first, so a missing one stops the landing before anything changes.
    const prepared = plan.lanes.map(({ lane, application }) => {
      const done = steps.recorded(`land:${lane.name}:merged`)
      if (done?.kind === 'merged') return { lane, application, done }
      const branch = branchOf(lane.name, plan.remote)
      const open = json(ListedSchema, ['pr', 'list', '--head', branch, '--state', 'open', '--json', 'number,headRefName,headRefOid']).filter(pr => pr.headRefName === branch)
      const pr = open.length === 1 ? open[0] : undefined
      if (pr === undefined) return stop(`${branch} has ${String(open.length)} open pull requests; the landing needs exactly one`)
      const pushed = steps.recorded(`land:${lane.name}:pushed`)
      const head = pushed?.kind === 'lane-pushed' ? pushed.commit : lane.tip
      if (pr.headRefOid !== head) stop(`#${String(pr.number)}: its head is ${pr.headRefOid.slice(0, 12)}, not ${head.slice(0, 12)}, which the batch gated; the lane moved, so start a new batch`)
      const path = join(plan.messages, `${String(pr.number)}.txt`)
      const text = deps.files.read(path)
      const message = text === undefined ? stop(`#${String(pr.number)}: no squash message at ${path}`) : squashMessage(text) ?? stop(`#${String(pr.number)}: ${path} has no subject line`)
      return { lane, application, branch, pr: pr.number, head, pushed: pushed !== undefined, message }
    })

    for (const entry of prepared) {
      const { lane, application } = entry
      if ('done' in entry) {
        merged.push(lane.name)
        continue
      }
      const pr = `#${String(entry.pr)}`
      const trunk = trunkNow()
      if (treeOf(trunk) !== treeOf(application.before)) stop(`${pr}: ${plan.remote}/${plan.trunk} at ${trunk.slice(0, 12)} does not hold the candidate's tree before ${lane.name}; something landed beside the batch`)
      let head = entry.head
      const seen = poll(entry.pr, state => state.mergeable !== 'UNKNOWN', 'whether it merges')
      if (seen.state !== 'OPEN') stop(`${pr} is ${seen.state.toLowerCase()}, not open`)
      if (seen.mergeable === 'CONFLICTING') {
        if (entry.pushed) stop(`${pr} conflicts again after its branch was pointed at the candidate's tree`)
        const [name = '', email = ''] = gitText(git, ['log', '-1', '--format=%an%x00%ae', lane.tip]).trim().split('\0')
        const message = gitText(git, ['log', '-1', '--format=%B', lane.tip]).trim()
        const commit = gitText(git, ['-c', `author.name=${name}`, '-c', `author.email=${email}`, 'commit-tree', treeOf(application.after), '-p', trunk, '-m', message]).trim()
        deps.say(`delorun batch: ${pr} conflicts; pointing ${entry.branch} at ${commit.slice(0, 12)}, the candidate's tree after it on ${trunk.slice(0, 12)}`)
        const push = deps.ports.pushLane({ remote: plan.remote, trunk: plan.trunk, branch: entry.branch, commit, expected: head })
        if (push.status !== 0) stop(`${pr}: pushing ${entry.branch} was refused: ${push.stderr.trim().split('\n').slice(-2).join(' ')}`)
        steps.record(`land:${lane.name}:pushed`, { kind: 'lane-pushed', lane: lane.name, pr: entry.pr, commit })
        head = commit
        poll(entry.pr, state => state.headRefOid === commit && state.mergeable !== 'UNKNOWN', `the head ${commit.slice(0, 12)}`)
      }
      deps.say(`delorun batch: squash-merging ${pr} at ${head.slice(0, 12)}`)
      gh(['pr', 'merge', String(entry.pr), '--squash', '--match-head-commit', head, '--subject', entry.message.subject, '--body', entry.message.body])
      const after = trunkNow()
      if (treeOf(after) !== treeOf(application.after)) stop(`${pr}: after its merge ${plan.remote}/${plan.trunk} at ${after.slice(0, 12)} does not hold the candidate's tree after ${lane.name}`)
      steps.record(`land:${lane.name}:merged`, { kind: 'merged', lane: lane.name, pr: entry.pr, head, trunk: after })
      merged.push(lane.name)
    }
    return { kind: 'landed', commit: trunkNow() }
  } catch (error) {
    if (!(error instanceof Stop)) throw error
    return { kind: 'land-stopped', detail: error.message, merged }
  }
}
