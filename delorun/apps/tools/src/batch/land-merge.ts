/**
 * Landing a passed candidate as one landing pull request merged with a merge commit (owner ruling A753), so the trunk's
 * first parent moves once per batch, to the gated candidate's tree, and each member pull request keeps its own commit,
 * message and author on the merge's second parent:
 *
 * 1. Every member's one open pull request, which must target the trunk and whose head must be the lane tip the batch
 *    gated, its message `<messages>/<number>.txt` and its labels are found, and the landing's own message
 *    `<messages>/landing.txt` is read, before anything changes. The landing message's first line is the landing pull
 *    request's title and the merge commit's subject, followed by ` (#<number>)`; the text after the first blank line is
 *    both bodies. It must name every member as `#<number>`, carry every closing line (`Fixes #<n>` and the like) of the
 *    members' messages, and hold a `Signed-off-by:` and a `Model:` line. Each member's message must pass the history checks
 *    the landing push runs over its commit (the commit standard, the changelog rule over the batch, and a sign-off naming
 *    the lane tip's author), and no label may hold a comma, which `gh --label` would split. The tool never writes a message
 *    itself.
 * 2. The trunk's tree must equal the candidate's tree before the first member. The branch `land/<id>` is built on the
 *    trunk: one commit per member in batch order, whose tree is the candidate's tree after that member, whose message is
 *    the member's and whose author is the member tip's, so its tip's tree is the gated candidate's tree. A local ref,
 *    `refs/delorun/land/<id>`, keeps the commits until they are pushed. The candidate branch is moved to the tip, which
 *    changes no file, because the pre-push hook checks the range that ends at HEAD: it then measures from the trunk to
 *    the tip, the merge tier's tree-pass record for the candidate's tree covers the checks that read the tree, and the
 *    history checks run over the member commits. The branch is pushed without force, the hook in its default tier.
 * 3. The landing pull request is opened from `land/<id>` against the trunk with the union of the members' labels, so the
 *    nightly, which looks labels up by the pull request number in the trunk's first-parent subjects, sees them.
 * 4. GitHub must report it open and mergeable at the tip, and the trunk must still be the commit the branch was built on:
 *    `gh pr merge --match-head-commit` guards the head, not the base, and a merge into a moved trunk is GitHub's text merge,
 *    not the gated tree. It is then merged with `gh pr merge --merge`.
 * 5. The trunk must then hold the merge: a commit whose parents are the trunk the branch was built on and the tip, and
 *    whose tree is the tip's. A merge into another trunk commit is reported with the repair path and stops the landing.
 *    The trunk decides, not `gh`'s exit status.
 * 6. Each member pull request is closed with a comment linking the landing pull request and the merge, unless its head moved
 *    after the batch gated it: then it is left open, and the landing says so.
 *
 * The branch, the merge request, the merge and each close are recorded, so `--resume` continues without building, pushing,
 * opening or merging twice: an open landing pull request from the branch is taken up, and a merge recorded as asked for
 * counts as made when the trunk holds it.
 *
 * @module @delorun/tools/batch/land-merge
 */
import { join } from 'node:path'
import { z } from 'zod'
import { rangeErrors } from '../check-commits.ts'
import { dcoErrors } from '../checks/gates/dco.ts'
import { commitOf, gitText, lines, resetTo } from './candidate.ts'
import { branchOf, POLL_MS, POLL_TRIES, squashMessage, type LandingDeps, type LandingPlan, type LandingSteps } from './land.ts'
import type { Outcome, Step } from './state.ts'

/** The landing's own message in the message directory. */
export const LANDING_MESSAGE = 'landing.txt'

/** A label as `gh --json labels` shows it. */
const LabelsSchema = z.array(z.object({ name: z.string() }))

/** An open pull request with its labels, as `gh pr list --json number,headRefName,headRefOid,baseRefName,labels` lists it. */
const ListedSchema = z.array(z.object({ number: z.number().int().positive(), headRefName: z.string(), headRefOid: z.string(), baseRefName: z.string(), labels: LabelsSchema }))

/** The fields the landing lists. */
const LISTED_FIELDS = 'number,headRefName,headRefOid,baseRefName,labels'

/** A pull request, as `gh pr view --json state,headRefOid,mergeable` shows it. */
const ViewedSchema = z.object({ state: z.string(), headRefOid: z.string(), mergeable: z.string() })

/** A closing keyword at the start of a line, and the issue it closes, as GitHub reads them. */
const CLOSING = /^\s*(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s*:?\s+#(\d+)\b/gimu

/**
 * The landing branch of a batch.
 * @param id - the batch id.
 * @returns `land/<id>`.
 */
export function landingBranch(id: string): string {
  return `land/${id}`
}

/**
 * The issues a message's closing lines name.
 * @param text - the message.
 * @returns the issue numbers, ascending, each once.
 */
export function closedIssues(text: string): number[] {
  return [...new Set([...text.matchAll(CLOSING)].map(match => Number(match[1])))].sort((a, b) => a - b)
}

/**
 * The merge commit's subject: the landing title and its pull request, as a squash subject ends, so the nightly's
 * `pullRequestNumber` reads the landing pull request from the trunk's first-parent history.
 * @param title - the landing message's first line.
 * @param pr - the landing pull request.
 * @returns the subject.
 */
export function mergeSubject(title: string, pr: number): string {
  return `${title} (#${String(pr)})`
}

/**
 * What a landing message lacks.
 * @param body - the landing message's body.
 * @param members - each member's pull request and message text.
 * @returns one phrase per lack; empty when the message is complete.
 */
export function landingMessageGaps(body: string, members: readonly { readonly pr: number, readonly text: string }[]): string[] {
  const named = members.filter(member => !new RegExp(`#${String(member.pr)}(?!\\d)`, 'u').test(body)).map(member => `#${String(member.pr)}`)
  const closes = new Set(closedIssues(body))
  const unclosed = [...new Set(members.flatMap(member => closedIssues(member.text)))].sort((a, b) => a - b).filter(issue => !closes.has(issue))
  return [
    ...named.length === 0 ? [] : [`it does not name ${named.join(', ')}`],
    ...unclosed.length === 0 ? [] : [`it has no closing line for ${unclosed.map(issue => `#${String(issue)}`).join(', ')}`],
    ...(/^Signed-off-by: .+$/mu.test(body) ? [] : ['it has no Signed-off-by: line']),
    ...(/^Model: .+$/mu.test(body) ? [] : ['it has no Model: line']),
  ]
}

/** A refusal or mismatch that stops the landing. */
class Stop extends Error {}

/**
 * Land the lanes as one landing pull request merged with a merge commit.
 * @param plan - the lanes and where they land.
 * @param deps - the side effects.
 * @param steps - the batch's recorded steps.
 * @returns `landed` at the merge commit, or `land-stopped` with why; `merged` names every lane once the merge is made.
 */
export function landWithMerge(plan: LandingPlan, deps: LandingDeps, steps: LandingSteps): Outcome {
  const { git } = deps.ports
  const branch = landingBranch(plan.id)
  let merged: string[] = []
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
  const listOpen = (head: string): z.infer<typeof ListedSchema> => json(ListedSchema, ['pr', 'list', '--head', head, '--state', 'open', '--json', LISTED_FIELDS]).filter(pr => pr.headRefName === head)
  const view = (pr: number): z.infer<typeof ViewedSchema> => json(ViewedSchema, ['pr', 'view', String(pr), '--json', 'state,headRefOid,mergeable'])
  const trunkNow = (): string => {
    gitText(git, ['fetch', '--quiet', plan.remote, plan.trunk])
    return commitOf(git, `refs/remotes/${plan.remote}/${plan.trunk}`) ?? stop(`${plan.remote}/${plan.trunk} is gone after a fetch`)
  }
  const treeOf = (commit: string): string => gitText(git, ['rev-parse', `${commit}^{tree}`]).trim()
  const trunkName = `${plan.remote}/${plan.trunk}`
  const repair = (detail: string): string => `${detail}; the trunk's first parent no longer holds a gated tree, so repair it forward with a pull request that restores the candidate's tree, as the batch landing runbook says`
  const last = plan.lanes.at(-1)
  if (last === undefined) return { kind: 'land-stopped', detail: 'no lane to land', merged: [] }

  /**
   * The trunk's merge of the landing tip after `base`, checked: its parents must be `base` and the tip, and its tree the tip's.
   * @param base - the trunk the branch was built on.
   * @param tip - the landing branch's tip.
   * @returns the merge commit, or undefined when the trunk holds no merge of the tip.
   */
  const mergeOnTrunk = (base: string, tip: string): string | undefined => {
    const trunk = trunkNow()
    if (trunk === base) return undefined
    const chain = lines(gitText(git, ['log', '--first-parent', '--format=%H %P', `${base}..${trunk}`]))
    const found = chain.map(line => line.split(' ')).find(([, , second]) => second === tip)
    if (found === undefined) return undefined
    const [commit = '', first = ''] = found
    if (first !== base) stop(repair(`${trunkName}'s merge ${commit.slice(0, 12)} of ${branch} merged into ${first.slice(0, 12)}, not ${base.slice(0, 12)}, which the branch was built on: something landed beside the batch while it merged`))
    if (treeOf(commit) !== treeOf(tip)) stop(repair(`${trunkName}'s merge ${commit.slice(0, 12)} of ${branch} does not hold the candidate's tree`))
    return commit
  }

  /**
   * Close each member pull request with a link to the landing, recording each close.
   * @param built - the recorded branch.
   * @param landing - the landing pull request.
   * @param merge - the trunk's merge commit.
   */
  const closeMembers = (built: Extract<Step, { kind: 'landing-built' }>, landing: number, merge: string): void => {
    for (const member of built.members) {
      const key = `landing:closed:${member.lane}`
      if (steps.recorded(key)?.kind === 'member-closed') continue
      const seen = view(member.pr)
      const tip = plan.lanes.find(({ lane }) => lane.name === member.lane)?.lane.tip
      if (seen.state === 'OPEN' && seen.headRefOid !== tip) {
        deps.say(`delorun batch: leaving #${String(member.pr)} open: its head moved to ${seen.headRefOid.slice(0, 12)} after the batch gated ${(tip ?? '').slice(0, 12)}, so the landing holds only part of it`)
        continue
      }
      if (seen.state === 'OPEN') {
        deps.say(`delorun batch: closing #${String(member.pr)}, landed by #${String(landing)}`)
        gh(['pr', 'close', String(member.pr), '--comment', `Landed by #${String(landing)}: merge ${merge.slice(0, 12)} on ${plan.trunk}, whose second parent holds this pull request's change as ${member.commit.slice(0, 12)}.`])
      }
      steps.record(key, { kind: 'member-closed', lane: member.lane, pr: member.pr })
    }
  }

  try {
    const done = steps.recorded('landing:merged')
    const recordedBuild = steps.recorded('landing:built')
    if (done?.kind === 'landing-merged' && recordedBuild?.kind === 'landing-built') {
      merged = plan.lanes.map(({ lane }) => lane.name)
      closeMembers(recordedBuild, done.pr, done.trunk)
      return { kind: 'landed', commit: done.trunk }
    }

    // The landing message first, so a missing or incomplete one stops the landing before anything changes.
    const landingPath = join(plan.messages, LANDING_MESSAGE)
    const landingText = deps.files.read(landingPath)
    const landing = landingText === undefined ? stop(`no landing message at ${landingPath}`) : squashMessage(landingText) ?? stop(`${landingPath} has no subject line`)

    let built = recordedBuild?.kind === 'landing-built' ? recordedBuild : undefined
    if (built === undefined) {
      // Every member and message before anything changes.
      const members = plan.lanes.map(({ lane, application }) => {
        const head = branchOf(lane.name, plan.remote)
        const open = listOpen(head)
        const pr = open.length === 1 ? open[0] : undefined
        if (pr === undefined) return stop(`${head} has ${String(open.length)} open pull requests; the landing needs exactly one`)
        if (pr.baseRefName !== plan.trunk) stop(`#${String(pr.number)}: it targets ${pr.baseRefName}, not ${plan.trunk}`)
        if (pr.headRefOid !== lane.tip) stop(`#${String(pr.number)}: its head is ${pr.headRefOid.slice(0, 12)}, not ${lane.tip.slice(0, 12)}, which the batch gated; the lane moved, so start a new batch`)
        const path = join(plan.messages, `${String(pr.number)}.txt`)
        const text = deps.files.read(path) ?? stop(`#${String(pr.number)}: no squash message at ${path}`)
        const message = squashMessage(text) ?? stop(`#${String(pr.number)}: ${path} has no subject line`)
        const [name = '', email = ''] = gitText(git, ['log', '-1', '--format=%an%x00%ae', lane.tip]).trim().split('\0')
        const added = lines(gitText(git, ['diff', '--name-only', '--no-renames', '--diff-filter=A', application.before, application.after]))
        const full = message.body.length === 0 ? message.subject : `${message.subject}\n\n${message.body}`
        return { lane, application, pr: pr.number, text, message, full, author: { name, email }, added, labels: pr.labels.map(label => label.name) }
      })
      const gaps = landingMessageGaps(landing.body, members)
      if (gaps.length > 0) stop(`${landingPath}: ${gaps.join('; ')}`)
      // The landing push runs the history checks over the member commits: a message they refuse stops the landing here,
      // before anything is recorded, instead of at the push.
      const checked = members.map(member => ({ sha: `#${String(member.pr)}`, author: member.author, committer: member.author, message: member.full, added: member.added }))
      const refused = [...rangeErrors(checked), ...dcoErrors(checked)]
      if (refused.length > 0) stop(`the members' messages would fail the landing push's history checks: ${refused.join('; ')}`)
      const comma = members.flatMap(member => member.labels).find(label => label.includes(','))
      if (comma !== undefined) stop(`the label "${comma}" holds a comma, which gh --label would split; rename it`)

      const trunk = trunkNow()
      const first = plan.lanes[0]
      if (first !== undefined && treeOf(trunk) !== treeOf(first.application.before)) stop(`${trunkName} at ${trunk.slice(0, 12)} does not hold the candidate's tree before ${first.lane.name}; something landed beside the batch`)
      let parent = trunk
      const commits = members.map(({ lane, application, full, author, pr }, index) => {
        const previous = plan.lanes[index - 1]
        if (previous !== undefined && treeOf(previous.application.after) !== treeOf(application.before)) stop(`the candidate's tree before ${lane.name} is not its tree after ${previous.lane.name}`)
        parent = gitText(git, ['-c', `author.name=${author.name}`, '-c', `author.email=${author.email}`, 'commit-tree', treeOf(application.after), '-p', parent, '-m', full]).trim()
        // GIT_AUTHOR_NAME or GIT_AUTHOR_EMAIL in the environment would win over the configuration silently.
        const made = gitText(git, ['log', '-1', '--format=%an <%ae>', parent]).trim()
        if (made !== `${author.name} <${author.email}>`) stop(`the commit for #${String(pr)} names its author as ${made}, not ${author.name} <${author.email}>; unset GIT_AUTHOR_NAME and GIT_AUTHOR_EMAIL`)
        return { lane: lane.name, pr, commit: parent }
      })
      const labels = [...new Set(members.flatMap(member => member.labels))].sort()
      built = { kind: 'landing-built', branch, trunk, commit: parent, members: commits, labels }
      deps.say(`delorun batch: built ${branch} at ${parent.slice(0, 12)} on ${trunk.slice(0, 12)}, one commit per member pull request`)
      // A ref keeps the commits from git's garbage collection until the push.
      gitText(git, ['update-ref', `refs/delorun/${branch}`, parent])
      steps.record('landing:built', built)
    }
    const tip = built.commit
    if (treeOf(tip) !== treeOf(last.application.after)) stop(`${branch}'s tip ${tip.slice(0, 12)} does not hold the candidate's tree`)

    // A merge asked for before the batch stopped: GitHub may have made it.
    const merging = steps.recorded('landing:merging')
    if (merging?.kind === 'landing-merging') {
      const made = mergeOnTrunk(built.trunk, tip)
      if (made !== undefined) {
        steps.record('landing:merged', { kind: 'landing-merged', pr: merging.pr, head: tip, trunk: made })
        merged = plan.lanes.map(({ lane }) => lane.name)
        closeMembers(built, merging.pr, made)
        return { kind: 'landed', commit: made }
      }
    }
    const beside = (at: string): string => `${trunkName} is at ${at.slice(0, 12)}, not ${built.trunk.slice(0, 12)}, which ${branch} was built on; something landed beside the batch, so close the landing pull request and start a new batch`
    const before = trunkNow()
    if (before !== built.trunk) stop(beside(before))

    // The branch: pushed once, without force.
    const remote = lines(gitText(git, ['ls-remote', plan.remote, `refs/heads/${branch}`]))[0]?.split('\t')[0]
    if (remote === undefined) {
      // The hook checks the range that ends at HEAD, so HEAD is the tip, whose tree is the candidate's: no file changes.
      resetTo(git, tip)
      deps.say(`delorun batch: pushing ${branch}`)
      const push = deps.ports.pushLanding({ remote: plan.remote, trunk: plan.trunk, branch, commit: tip })
      if (push.status !== 0) stop(`pushing ${branch} was refused: ${push.stderr.trim().split('\n').slice(-2).join(' ')}`)
    } else if (remote !== tip) {
      stop(`${plan.remote}'s ${branch} is at ${remote.slice(0, 12)}, not ${tip.slice(0, 12)}, which the batch built; delete it or start a new batch`)
    }

    // The landing pull request: an open one from the branch is taken up, otherwise one is opened.
    let open = listOpen(branch)
    if (open.length === 0) {
      deps.say(`delorun batch: opening the landing pull request from ${branch}`)
      gh(['pr', 'create', '--base', plan.trunk, '--head', branch, '--title', landing.subject, '--body', landing.body, ...built.labels.flatMap(label => ['--label', label])])
      open = listOpen(branch)
    }
    const pull = open.length === 1 ? open[0] : undefined
    if (pull === undefined) return stop(`${branch} has ${String(open.length)} open pull requests; the landing needs exactly one`)
    const pr = `#${String(pull.number)}`
    if (pull.baseRefName !== plan.trunk) stop(`${pr}: it targets ${pull.baseRefName}, not ${plan.trunk}`)
    if (pull.headRefOid !== tip) stop(`${pr}: its head is ${pull.headRefOid.slice(0, 12)}, not ${tip.slice(0, 12)}, which the batch built`)
    const has = new Set(pull.labels.map(label => label.name))
    const missing = built.labels.filter(label => !has.has(label))
    if (missing.length > 0) stop(`${pr} lacks the members' labels ${missing.join(', ')}; add them, then --resume`)

    for (let tries = 1; ; tries += 1) {
      const seen = view(pull.number)
      if (seen.headRefOid === tip && seen.mergeable !== 'UNKNOWN') {
        if (seen.state !== 'OPEN') stop(`${pr} is ${seen.state.toLowerCase()}, not open`)
        if (seen.mergeable !== 'MERGEABLE') stop(`${pr}: GitHub reports it ${seen.mergeable.toLowerCase()}, though it is built on the trunk`)
        break
      }
      if (tries >= POLL_TRIES) stop(`${pr}: GitHub did not show whether ${tip.slice(0, 12)} merges after ${String(POLL_TRIES)} tries`)
      deps.wait(POLL_MS)
    }
    // The trunk again, just before the merge: GitHub merges into whatever the trunk is then, and the call guards only the head.
    const now = trunkNow()
    if (now !== built.trunk) stop(beside(now))
    deps.say(`delorun batch: merging ${pr} at ${tip.slice(0, 12)} with a merge commit`)
    steps.record('landing:merging', { kind: 'landing-merging', pr: pull.number, head: tip })
    const merge = deps.ports.gh(['pr', 'merge', String(pull.number), '--merge', '--match-head-commit', tip, '--subject', mergeSubject(landing.subject, pull.number), '--body', landing.body])
    const made = mergeOnTrunk(built.trunk, tip)
    if (made === undefined) {
      const failure = merge.status === 0 ? 'gh pr merge exited 0' : `gh pr merge exited ${String(merge.status)}: ${(merge.stderr.trim().split('\n')[0] ?? '').replace(/\.$/, '')}`
      return stop(`${pr}: ${failure}, but ${trunkName} holds no merge of ${tip.slice(0, 12)}`)
    }
    if (merge.status !== 0) deps.say(`delorun batch: ${pr}: gh pr merge exited ${String(merge.status)}, but ${trunkName} holds its merge ${made.slice(0, 12)}; going on (close the pull request by hand if GitHub left it open)`)
    steps.record('landing:merged', { kind: 'landing-merged', pr: pull.number, head: tip, trunk: made })
    merged = plan.lanes.map(({ lane }) => lane.name)
    closeMembers(built, pull.number, made)
    return { kind: 'landed', commit: made }
  } catch (error) {
    if (!(error instanceof Stop)) throw error
    return { kind: 'land-stopped', detail: error.message, merged }
  }
}
