import { describe, expect, it } from 'vitest'
import { claimComment, claimLapsed, claimants, latestClaim, type ClaimFacts } from '../../src/issues/claims.ts'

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
 * A claimed task whose claim comment was made some hours ago.
 * @param hours - the age of the claim.
 * @returns the facts.
 */
function claimedHoursAgo(hours: number): ClaimFacts {
  return {
    number: 9,
    assignees: ['an-agent'],
    comments: [{ author: 'an-agent', body: claimComment('feat/x', 'an-agent'), at: hoursAgo(hours) }],
    labelEvents: [{ label: 'claimed', actor: 'an-agent', at: hoursAgo(hours) }],
    linkedPullRequests: 0,
  }
}

const QUIET_BRANCH = { openPullRequests: 0, lastPushAt: undefined }

describe('the claim comment', () => {
  it('records the branch and the claimant, and the latest claim by an assignee wins', () => {
    const comments = [
      { author: 'first', body: claimComment('feat/a', 'first'), at: hoursAgo(10) },
      { author: 'someone', body: 'A remark.', at: hoursAgo(5) },
      { author: 'second', body: claimComment('feat/b', 'second'), at: hoursAgo(2) },
    ]
    expect(latestClaim(comments, ['first', 'second'])).toEqual({ branch: 'feat/b', author: 'second', at: hoursAgo(2) })
    expect(latestClaim([{ author: 'x', body: 'No marker here.', at: hoursAgo(1) }], ['x'])).toBeUndefined()
  })

  it('ignores a claim comment from an account not assigned to the task', () => {
    const comments = [
      { author: 'an-agent', body: claimComment('feat/x', 'an-agent'), at: hoursAgo(10) },
      { author: 'a-stranger', body: claimComment('develop', 'a-stranger'), at: hoursAgo(2) },
    ]
    expect(latestClaim(comments, ['an-agent'])).toEqual({ branch: 'feat/x', author: 'an-agent', at: hoursAgo(10) })
  })
})

describe('claimLapsed', () => {
  it('releases a stale claim: no linked pull request, no open pull request from the branch, no push within the lapse period', () => {
    expect(claimLapsed(claimedHoursAgo(73), QUIET_BRANCH, NOW, LAPSE_HOURS)).toBe(true)
    expect(claimLapsed(claimedHoursAgo(73), { openPullRequests: 0, lastPushAt: hoursAgo(80) }, NOW, LAPSE_HOURS)).toBe(true)
  })

  it('keeps a claim younger than the lapse period', () => {
    expect(claimLapsed(claimedHoursAgo(71), QUIET_BRANCH, NOW, LAPSE_HOURS)).toBe(false)
  })

  it('keeps an old claim with a recent push to its branch', () => {
    expect(claimLapsed(claimedHoursAgo(200), { openPullRequests: 0, lastPushAt: hoursAgo(10) }, NOW, LAPSE_HOURS)).toBe(false)
  })

  it('keeps an old claim with a linked pull request, or an open pull request from its branch', () => {
    expect(claimLapsed({ ...claimedHoursAgo(200), linkedPullRequests: 1 }, QUIET_BRANCH, NOW, LAPSE_HOURS)).toBe(false)
    expect(claimLapsed(claimedHoursAgo(200), { openPullRequests: 1, lastPushAt: undefined }, NOW, LAPSE_HOURS)).toBe(false)
  })

  it('counts from a claimed label added after an old claim comment', () => {
    const relabelled: ClaimFacts = { ...claimedHoursAgo(200), labelEvents: [{ label: 'claimed', actor: 'an-agent', at: hoursAgo(1) }] }
    expect(claimLapsed(relabelled, QUIET_BRANCH, NOW, LAPSE_HOURS)).toBe(false)
  })

  it('falls back to the time the claimed label was added when no comment records the claim, and keeps a claim with no time at all', () => {
    const noComment: ClaimFacts = { ...claimedHoursAgo(100), comments: [] }
    expect(claimLapsed(noComment, undefined, NOW, LAPSE_HOURS)).toBe(true)
    expect(claimLapsed({ ...noComment, labelEvents: [] }, undefined, NOW, LAPSE_HOURS)).toBe(false)
  })
})

describe('claimants', () => {
  it('unassigns the claimant named by the comment, or every assignee when the comment names none still assigned', () => {
    expect(claimants({ ...claimedHoursAgo(100), assignees: ['an-agent', 'a-person'] })).toEqual(['an-agent'])
    expect(claimants({ ...claimedHoursAgo(100), assignees: ['a-person'], comments: [] })).toEqual(['a-person'])
  })
})
