/**
 * Claims on tasks. A claim assigns the claimant, adds the `claimed` label and leaves a comment naming the branch. It
 * lapses when the task has no linked pull request, no open pull request from that branch, and no push to the branch
 * within the lapse period since the latest of the claim and the last push. Only a claim comment from an account still
 * assigned to the task counts.
 *
 * @module @delorun/tools/issues/claims
 */
import { CLAIMED_LABEL } from './labels.ts'
import { latestLabelling, type LabelEvent } from './verify.ts'

/** The hidden marker that opens a claim comment, followed by the branch name in quotes. */
const CLAIM_MARKER = /^<!-- delorun-claim branch="([^"\s]+)" -->/u

/** One comment on an issue. */
export interface IssueComment {
  /** The login of the comment's author; undefined when GitHub reports none. */
  readonly author: string | undefined
  /** The comment's Markdown text. */
  readonly body: string
  /** When the comment was made, as an ISO 8601 time. */
  readonly at: string
}

/** A claim, as its comment records it. */
export interface Claim {
  /** The branch the claimant works on. */
  readonly branch: string
  /** The claimant's login. */
  readonly author: string | undefined
  /** When the claim was made, as an ISO 8601 time. */
  readonly at: string
}

/** What GitHub reports about a claimed task, as the lapse rule needs it. */
export interface ClaimFacts {
  /** The issue number. */
  readonly number: number
  /** The logins of the accounts assigned to the issue. */
  readonly assignees: readonly string[]
  /** The issue's comments, oldest first. */
  readonly comments: readonly IssueComment[]
  /** Each label addition on the issue's timeline, oldest first. */
  readonly labelEvents: readonly LabelEvent[]
  /** How many open pull requests GitHub links to the issue. */
  readonly linkedPullRequests: number
}

/** What GitHub reports about the claim's branch. */
export interface BranchActivity {
  /** How many open pull requests have the branch as their head. */
  readonly openPullRequests: number
  /** When the branch was last pushed, as an ISO 8601 time; undefined when it never was. */
  readonly lastPushAt: string | undefined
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
 * The latest claim recorded in an issue's comments by an account still assigned to it; a marker comment from anyone
 * else does not count.
 * @param comments - the issue's comments, oldest first.
 * @param assignees - the logins assigned to the issue.
 * @returns the claim, or undefined when no assignee's comment records one.
 */
export function latestClaim(comments: readonly IssueComment[], assignees: readonly string[]): Claim | undefined {
  for (const comment of [...comments].reverse()) {
    const match = CLAIM_MARKER.exec(comment.body)
    if (match?.[1] !== undefined && comment.author !== undefined && assignees.includes(comment.author)) {
      return { branch: match[1], author: comment.author, at: comment.at }
    }
  }
  return undefined
}

/**
 * Whether a claim has lapsed.
 * @param facts - what GitHub reports about the claimed task.
 * @param branch - the activity on the claim's branch; undefined when no comment names a branch.
 * @param now - the current time, in milliseconds since the epoch.
 * @param lapseHours - the lapse period, from the tool's settings.
 * @returns true when no pull request is linked or open from the branch, and the latest of the claim comment, the
 * addition of the `claimed` label and the last push is older than the lapse period. A claim with no recorded time does
 * not lapse.
 */
export function claimLapsed(facts: ClaimFacts, branch: BranchActivity | undefined, now: number, lapseHours: number): boolean {
  if (facts.linkedPullRequests > 0 || (branch?.openPullRequests ?? 0) > 0) return false
  const times = [latestClaim(facts.comments, facts.assignees)?.at, latestLabelling(facts.labelEvents, CLAIMED_LABEL)?.at, branch?.lastPushAt]
    .filter(time => time !== undefined)
    .map(time => Date.parse(time))
  if (times.length === 0) return false
  return now - Math.max(...times) > lapseHours * 3_600_000
}

/**
 * The accounts a lapsed claim unassigns: the claimant when an assignee's comment records the claim, otherwise every
 * assignee.
 * @param facts - what GitHub reports about the claimed task.
 * @returns the logins to unassign.
 */
export function claimants(facts: ClaimFacts): string[] {
  const author = latestClaim(facts.comments, facts.assignees)?.author
  return author === undefined ? [...facts.assignees] : [author]
}
