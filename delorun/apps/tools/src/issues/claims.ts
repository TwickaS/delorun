/**
 * Claims on tasks. A claim assigns the claimant, adds the `claimed` label and leaves a comment naming the branch. The
 * claim is the first unedited claim comment made after the latest addition of `claimed`, by the account that added the
 * label, which is still assigned and names a branch other than `main`; a later comment, a comment by another assignee
 * or an edited one does not move it. The claim lapses when no open pull request by the claimant from this repository or
 * the claimant's fork is linked to the task or has the claim's branch as its head, and the claimant has not pushed to
 * that branch within the lapse period since the later of the claim and the last push. Without a claim comment, the
 * `claimed` label lapses the same period after it was added.
 *
 * @module @delorun/tools/issues/claims
 */
import { CLAIMED_LABEL } from './labels.ts'
import { latestLabelling, type LabelEvent } from './verify.ts'

/** The hidden marker that opens a claim comment, followed by the branch name in quotes. */
const CLAIM_MARKER = /^<!-- delorun-claim branch="([^"\s]+)" -->/u

/** The characters a claimed branch's name may not hold, because the claim marker could not record it. */
export const UNRECORDABLE_BRANCH = /["\s]/u

/** The branch a claim may not name: the trunk is never a task's work branch. */
export const TRUNK = 'main'

/** An open pull request, as the lapse rule weighs it. */
export interface PullRequestRef {
  /** The login of the pull request's author; undefined when GitHub reports none. */
  readonly author: string | undefined
  /** The head repository as `owner/name`; undefined when GitHub reports none, as for a deleted fork. */
  readonly headRepository: string | undefined
}

/** One comment on an issue. */
export interface IssueComment {
  /** The login of the comment's author; undefined when GitHub reports none. */
  readonly author: string | undefined
  /** The comment's Markdown text. */
  readonly body: string
  /** When the comment was made, as an ISO 8601 time. */
  readonly at: string
  /** Whether the comment was edited after it was made. */
  readonly edited: boolean
}

/** A claim, as its comment records it. */
export interface Claim {
  /** The branch the claimant works on. */
  readonly branch: string
  /** The claimant's login. */
  readonly author: string
  /** When the claim was made, as an ISO 8601 time. */
  readonly at: string
}

/** What GitHub reports about a claimed task, as the lapse rule needs it. */
export interface ClaimFacts {
  /** The issue number. */
  readonly number: number
  /** The repository as `owner/name`. */
  readonly repository: string
  /** The logins of the accounts assigned to the issue. */
  readonly assignees: readonly string[]
  /** The issue's comments, oldest first. */
  readonly comments: readonly IssueComment[]
  /** Each label addition on the issue's timeline, oldest first. */
  readonly labelEvents: readonly LabelEvent[]
  /** The open pull requests GitHub links to the issue. */
  readonly linkedPullRequests: readonly PullRequestRef[]
}

/** One push to a branch: a push, a force push or the branch's creation. */
export interface BranchPush {
  /** The login of the account that pushed; undefined when GitHub reports none. */
  readonly actor: string | undefined
  /** When it was pushed, as an ISO 8601 time. */
  readonly at: string
}

/** What GitHub reports about the claim's branch. */
export interface BranchActivity {
  /** The open pull requests whose head branch has the claim's branch name, in any repository. */
  readonly openPullRequests: readonly PullRequestRef[]
  /** The pushes to the branch in this repository, newest first. */
  readonly pushes: readonly BranchPush[]
}

/**
 * Whether two GitHub logins name the same account; GitHub compares logins without regard to case.
 * @param a - one login.
 * @param b - the other login.
 * @returns true when both are defined and equal ignoring case.
 */
function sameLogin(a: string | undefined, b: string | undefined): boolean {
  return a !== undefined && b !== undefined && a.toLowerCase() === b.toLowerCase()
}

/**
 * The comment that records a claim.
 * @param branch - the branch the claimant works on.
 * @param login - the claimant's login.
 * @returns the comment's Markdown text.
 */
export function claimComment(branch: string, login: string): string {
  return `<!-- delorun-claim branch="${branch}" -->\nClaimed by ${login}, working on branch \`${branch}\`.\n`
}

/**
 * The task's claim: the first unedited claim comment made at or after the latest addition of `claimed`, by the account
 * that added the label, which is still assigned, naming a branch other than `main`.
 * @param facts - what GitHub reports about the claimed task.
 * @returns the claim, or undefined when no comment qualifies or the timeline shows no addition of `claimed`.
 */
export function currentClaim(facts: ClaimFacts): Claim | undefined {
  const labelling = latestLabelling(facts.labelEvents, CLAIMED_LABEL)
  if (labelling === undefined) return undefined
  const since = Date.parse(labelling.at)
  for (const comment of facts.comments) {
    const branch = CLAIM_MARKER.exec(comment.body)?.[1]
    if (branch === undefined || branch === TRUNK || comment.edited || !(Date.parse(comment.at) >= since)) continue
    if (comment.author === undefined || !sameLogin(comment.author, labelling.actor)) continue
    if (!facts.assignees.some(assignee => sameLogin(assignee, comment.author))) continue
    return { branch, author: comment.author, at: comment.at }
  }
  return undefined
}

/**
 * Whether a pull request keeps a claim: the claimant opened it from this repository or from the claimant's own fork.
 * @param facts - what GitHub reports about the claimed task.
 * @param claim - the task's claim.
 * @param pull - the pull request.
 * @returns true when it counts.
 */
function keepsClaim(facts: ClaimFacts, claim: Claim, pull: PullRequestRef): boolean {
  const name = facts.repository.split('/')[1] ?? ''
  const heads = [facts.repository, `${claim.author}/${name}`].map(head => head.toLowerCase())
  return sameLogin(pull.author, claim.author) && pull.headRepository !== undefined && heads.includes(pull.headRepository.toLowerCase())
}

/**
 * Whether a claim has lapsed.
 * @param facts - what GitHub reports about the claimed task.
 * @param branch - the activity on the claim's branch; undefined when there is no claim.
 * @param now - the current time, in milliseconds since the epoch.
 * @param lapseHours - the lapse period, from the tool's settings.
 * @returns true when no pull request keeps the claim and the later of the claim and the claimant's last push to its
 * branch is older than the lapse period, or, without a claim, when the latest addition of `claimed` is. A label whose
 * addition the timeline does not show does not lapse.
 */
export function claimLapsed(facts: ClaimFacts, branch: BranchActivity | undefined, now: number, lapseHours: number): boolean {
  const claim = currentClaim(facts)
  let times: string[]
  if (claim === undefined) {
    const labelling = latestLabelling(facts.labelEvents, CLAIMED_LABEL)
    times = labelling === undefined ? [] : [labelling.at]
  } else {
    if ([...facts.linkedPullRequests, ...branch?.openPullRequests ?? []].some(pull => keepsClaim(facts, claim, pull))) return false
    const push = branch?.pushes.find(entry => sameLogin(entry.actor, claim.author))
    times = push === undefined ? [claim.at] : [claim.at, push.at]
  }
  if (times.length === 0) return false
  return now - Math.max(...times.map(time => Date.parse(time))) > lapseHours * 3_600_000
}

/**
 * The accounts a lapsed claim unassigns: the claimant when there is a claim, otherwise every assignee.
 * @param facts - what GitHub reports about the claimed task.
 * @returns the logins to unassign.
 */
export function claimants(facts: ClaimFacts): string[] {
  const author = currentClaim(facts)?.author
  return author === undefined ? [...facts.assignees] : [author]
}
