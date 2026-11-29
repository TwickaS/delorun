import { describe, expect, it } from 'vitest'
import {
  claimComment,
  claimLapsed,
  claimants,
  currentClaim,
  type BranchActivity,
  type ClaimFacts,
  type IssueComment,
  type PullRequestRef,
} from '../../src/issues/claims.ts'

const HOUR = 3_600_000
const NOW = Date.parse('2026-11-20T12:00:00Z')
const LAPSE_HOURS = 72

/**
 * An ISO time some hours before {@link NOW}.
 * @param hours - how many hours before.
 * @returns the time.
 */
function hoursAgo(hours: number): string {
  return new Date(NOW - hours * HOUR).toISOString()
}

/**
 * A claim comment.
 * @param author - who made it.
 * @param branch - the branch it names.
 * @param hours - its age.
 * @param edited - whether it was edited.
 * @returns the comment.
 */
function marker(author: string, branch: string, hours: number, edited = false): IssueComment {
  return { author, body: claimComment(branch, author), at: hoursAgo(hours), edited }
}

/**
 * A task that an-agent claimed some hours ago: it added `claimed` and then commented.
 * @param hours - the age of the claim.
 * @returns the facts.
 */
function claimedHoursAgo(hours: number): ClaimFacts {
  return {
    number: 9,
    repository: 'TwickaS/delorun',
    assignees: ['an-agent'],
    comments: [marker('an-agent', 'feat/x', hours)],
    labelEvents: [{ label: 'claimed', actor: 'an-agent', at: hoursAgo(hours) }],
    linkedPullRequests: [],
  }
}

const QUIET_BRANCH: BranchActivity = { openPullRequests: [], pushes: [] }

/** An open pull request the claimant opened from a branch of the task's repository. */
const OWN_PULL: PullRequestRef = { author: 'an-agent', headRepository: 'twickas/delorun' }

describe('currentClaim', () => {
  it('is the first claim comment by the account that added claimed last, made after that addition', () => {
    const facts: ClaimFacts = {
      ...claimedHoursAgo(10),
      comments: [marker('an-agent', 'feat/old', 20), { author: 'someone', body: 'A remark.', at: hoursAgo(9), edited: false }, marker('an-agent', 'feat/x', 8), marker('an-agent', 'feat/later', 2)],
    }
    expect(currentClaim(facts)).toEqual({ branch: 'feat/x', author: 'an-agent', at: hoursAgo(8) })
    expect(currentClaim({ ...facts, comments: [{ author: 'an-agent', body: 'No marker here.', at: hoursAgo(1), edited: false }] })).toBeUndefined()
  })

  it('is not taken over by another assignee who comments a marker later', () => {
    const facts: ClaimFacts = { ...claimedHoursAgo(10), assignees: ['an-agent', 'a-triager'], comments: [marker('an-agent', 'feat/x', 10), marker('a-triager', 'feat/mine', 1)] }
    expect(currentClaim(facts)?.author).toBe('an-agent')
    expect(claimants(facts)).toEqual(['an-agent'])
  })

  it('ignores a marker by someone not assigned, an edited marker, a marker naming main, and a marker from before the label', () => {
    expect(currentClaim({ ...claimedHoursAgo(10), assignees: ['a-person'] })).toBeUndefined()
    expect(currentClaim({ ...claimedHoursAgo(10), comments: [marker('an-agent', 'feat/x', 10, true)] })).toBeUndefined()
    expect(currentClaim({ ...claimedHoursAgo(10), comments: [marker('an-agent', 'main', 10)] })).toBeUndefined()
    expect(currentClaim({ ...claimedHoursAgo(10), comments: [marker('an-agent', 'feat/x', 11)] })).toBeUndefined()
  })

  it('follows the latest addition of claimed, so the account that added it is the only one whose marker counts', () => {
    const relabelled: ClaimFacts = {
      ...claimedHoursAgo(10),
      assignees: ['an-agent', 'other'],
      labelEvents: [{ label: 'claimed', actor: 'an-agent', at: hoursAgo(10) }, { label: 'claimed', actor: 'other', at: hoursAgo(5) }],
      comments: [marker('an-agent', 'feat/x', 10), marker('other', 'feat/y', 4)],
    }
    expect(currentClaim(relabelled)).toEqual({ branch: 'feat/y', author: 'other', at: hoursAgo(4) })
    expect(currentClaim({ ...relabelled, labelEvents: [] })).toBeUndefined()
  })
})

describe('claimLapsed', () => {
  it('releases a stale claim: no pull request of the claimant, no push by the claimant within the lapse period', () => {
    expect(claimLapsed(claimedHoursAgo(73), QUIET_BRANCH, NOW, LAPSE_HOURS)).toBe(true)
    expect(claimLapsed(claimedHoursAgo(73), { openPullRequests: [], pushes: [{ actor: 'an-agent', at: hoursAgo(80) }] }, NOW, LAPSE_HOURS)).toBe(true)
  })

  it('keeps a claim younger than the lapse period', () => {
    expect(claimLapsed(claimedHoursAgo(71), QUIET_BRANCH, NOW, LAPSE_HOURS)).toBe(false)
  })

  it('keeps an old claim with a recent push by the claimant, and not one with a recent push by someone else', () => {
    expect(claimLapsed(claimedHoursAgo(200), { openPullRequests: [], pushes: [{ actor: 'An-Agent', at: hoursAgo(10) }] }, NOW, LAPSE_HOURS)).toBe(false)
    expect(claimLapsed(claimedHoursAgo(200), { openPullRequests: [], pushes: [{ actor: 'someone', at: hoursAgo(1) }, { actor: 'an-agent', at: hoursAgo(100) }] }, NOW, LAPSE_HOURS)).toBe(true)
  })

  it('keeps an old claim with a pull request the claimant opened from this repository or the claimant\'s fork', () => {
    expect(claimLapsed({ ...claimedHoursAgo(200), linkedPullRequests: [OWN_PULL] }, QUIET_BRANCH, NOW, LAPSE_HOURS)).toBe(false)
    expect(claimLapsed(claimedHoursAgo(200), { openPullRequests: [OWN_PULL], pushes: [] }, NOW, LAPSE_HOURS)).toBe(false)
    expect(claimLapsed(claimedHoursAgo(200), { openPullRequests: [{ author: 'an-agent', headRepository: 'an-agent/delorun' }], pushes: [] }, NOW, LAPSE_HOURS)).toBe(false)
  })

  it('releases an old claim whose only pull requests come from a stranger, a stranger\'s fork, or no known head', () => {
    const strangers: PullRequestRef[] = [
      { author: 'a-stranger', headRepository: 'TwickaS/delorun' },
      { author: 'an-agent', headRepository: 'a-stranger/delorun' },
      { author: 'an-agent', headRepository: undefined },
      { author: undefined, headRepository: 'TwickaS/delorun' },
    ]
    expect(claimLapsed({ ...claimedHoursAgo(200), linkedPullRequests: strangers }, { openPullRequests: strangers, pushes: [] }, NOW, LAPSE_HOURS)).toBe(true)
  })

  it('does not restart the period when the claimant comments another marker', () => {
    const remarked: ClaimFacts = { ...claimedHoursAgo(100), comments: [marker('an-agent', 'feat/x', 100), marker('an-agent', 'feat/x', 1)] }
    expect(claimLapsed(remarked, QUIET_BRANCH, NOW, LAPSE_HOURS)).toBe(true)
  })

  it('without a claim comment, lapses the period after claimed was added, and keeps a label with no recorded addition', () => {
    const noComment: ClaimFacts = { ...claimedHoursAgo(100), comments: [], linkedPullRequests: [OWN_PULL] }
    expect(claimLapsed(noComment, undefined, NOW, LAPSE_HOURS)).toBe(true)
    expect(claimLapsed({ ...noComment, labelEvents: [{ label: 'claimed', actor: 'an-agent', at: hoursAgo(1) }] }, undefined, NOW, LAPSE_HOURS)).toBe(false)
    expect(claimLapsed({ ...noComment, labelEvents: [] }, undefined, NOW, LAPSE_HOURS)).toBe(false)
  })
})

describe('claimants', () => {
  it('unassigns the claimant, or every assignee when there is no claim', () => {
    expect(claimants({ ...claimedHoursAgo(100), assignees: ['an-agent', 'a-person'] })).toEqual(['an-agent'])
    expect(claimants({ ...claimedHoursAgo(100), assignees: ['a-person'], comments: [] })).toEqual(['a-person'])
  })
})
