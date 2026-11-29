import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import type { TestContext } from 'vitest'
import { describe, expect, it } from 'vitest'
import { claimComment } from '../../src/issues/claims.ts'
import { SETTINGS_PATH } from '../../src/issues/settings.ts'
import { REPO, runTsx, scratchRepo, type Scratch } from '../gates/support.ts'

const ISSUES = join(REPO, 'delorun/apps/tools/src/issues/issues.ts')
const REPOSITORY = 'twickas/delorun'
const OWNER = 'the-owner'
const HOUR = 3_600_000

/** One canned reply: the first whose every substring appears in the joined arguments answers the call. */
interface Reply {
  readonly match: readonly string[]
  readonly reply: unknown
}

/** The fake `gh`: a Node script that logs its arguments and answers from the replies file in its state directory. */
const FAKE_GH = `#!/usr/bin/env node
const { appendFileSync, readFileSync } = require('node:fs')
const state = process.env.FAKE_GH_STATE
const args = process.argv.slice(2)
appendFileSync(state + '/calls.log', JSON.stringify(args) + '\\n')
const joined = args.join(' ')
const replies = JSON.parse(readFileSync(state + '/replies.json', 'utf8'))
const found = replies.find(entry => entry.match.every(part => joined.includes(part)))
if (found === undefined) { process.stderr.write('fake gh: no reply for: ' + joined + '\\n'); process.exit(3) }
process.stdout.write(typeof found.reply === 'string' ? found.reply : JSON.stringify(found.reply))
`

interface FakeGh {
  /** The variables to add to the environment of a run, which put the fake first on PATH. */
  readonly env: Record<string, string>
  /** Each `gh` call so far, as its arguments. */
  readonly calls: () => string[][]
}

/**
 * Install a fake `gh` that answers with the given replies.
 * @param test - the running test, whose teardown removes the directories.
 * @param replies - the canned replies, tried in order.
 * @returns the environment for a run, and the calls it logged.
 */
function fakeGh(test: TestContext, replies: readonly Reply[]): FakeGh {
  const state = mkdtempSync(join(tmpdir(), 'delorun-gh-state-'))
  const bin = mkdtempSync(join(tmpdir(), 'delorun-gh-bin-'))
  test.onTestFinished(() => {
    rmSync(state, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
    rmSync(bin, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
  })
  writeFileSync(join(state, 'replies.json'), JSON.stringify(replies))
  // A .cjs body behind a shebang, so the script runs as CommonJS whatever package.json is nearest.
  writeFileSync(join(bin, 'gh.cjs'), FAKE_GH)
  writeFileSync(join(bin, 'gh'), `#!/bin/sh\nexec node "${join(bin, 'gh.cjs')}" "$@"\n`, { mode: 0o755 })
  const log = join(state, 'calls.log')
  return {
    // A real gh that somehow ran would address a host that does not resolve, with a token that is not a credential.
    env: { PATH: `${bin}${delimiter}${process.env.PATH ?? ''}`, FAKE_GH_STATE: state, GH_HOST: 'guard.invalid', GH_TOKEN: 'guard-not-a-credential' },
    calls: () => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(line => line !== '').map(line => JSON.parse(line) as string[]) : []),
  }
}

/**
 * A scratch repository with the settings file, on a work branch.
 * @param test - the running test.
 * @returns the repository.
 */
function settingsRepo(test: TestContext): Scratch {
  const repo = scratchRepo(test)
  repo.commit({ [SETTINGS_PATH]: JSON.stringify({ owner: OWNER, claimLapseHours: 72 }) })
  repo.run(['switch', '-q', '-c', 'feat/work'])
  return repo
}

/**
 * An ISO time some hours ago.
 * @param hours - how many hours before now.
 * @returns the time.
 */
function hoursAgo(hours: number): string {
  return new Date(Date.now() - hours * HOUR).toISOString()
}

/** The facts of a task in the shape of the TaskFacts GraphQL reply. */
interface IssueReply {
  readonly number: number
  readonly locked?: boolean
  readonly lastEditedAt?: string | null
  readonly labels?: readonly string[]
  readonly markedBy?: string
  readonly renamedAt?: string
}

/**
 * The replies for one task's proof: the GraphQL facts and the author's role.
 * @param issue - the task's facts.
 * @returns the replies.
 */
function taskReplies(issue: IssueReply): Reply[] {
  return [
    {
      match: ['query TaskFacts', `number=${String(issue.number)}`],
      reply: {
        data: {
          repository: {
            issue: {
              number: issue.number,
              locked: issue.locked ?? true,
              lastEditedAt: issue.lastEditedAt ?? null,
              author: { login: 'a-maintainer' },
              labels: { nodes: (issue.labels ?? ['task']).map(name => ({ name })) },
              timelineItems: {
                nodes: [
                  { __typename: 'LabeledEvent', createdAt: hoursAgo(5), actor: { login: issue.markedBy ?? OWNER }, label: { name: 'task' } },
                  ...issue.renamedAt === undefined ? [] : [{ __typename: 'RenamedTitleEvent', createdAt: issue.renamedAt }],
                ],
              },
            },
          },
        },
      },
    },
    { match: [`repos/${REPOSITORY}/collaborators/a-maintainer/permission`], reply: { permission: 'write', role_name: 'maintain' } },
  ]
}

/**
 * Run the issue tool in a repository with a fake `gh`.
 * @param repo - the repository the run starts in.
 * @param args - the command-line arguments.
 * @param gh - the fake whose environment the run uses.
 * @returns the exit status and the combined output.
 */
function issues(repo: Scratch, args: readonly string[], gh: FakeGh): { status: number; output: string } {
  return runTsx(repo.root, ISSUES, [...args], gh.env)
}

describe('issues.ts --verify', () => {
  it('passes a genuine task, reading only', (test) => {
    const repo = settingsRepo(test)
    const gh = fakeGh(test, taskReplies({ number: 12 }))
    const result = issues(repo, ['--verify', '12', '--repo', REPOSITORY], gh)
    expect(result.status).toBe(0)
    expect(result.output).toContain('verified: #12')
    expect(gh.calls().map(call => call.slice(0, 2).join(' '))).toEqual(['api graphql', `api repos/${REPOSITORY}/collaborators/a-maintainer/permission`])
  })

  it('prints one line per failure and exits 1 for an unlocked task marked by someone else, edited and retitled since', (test) => {
    const repo = settingsRepo(test)
    const gh = fakeGh(test, taskReplies({ number: 12, locked: false, markedBy: 'a-triager', lastEditedAt: hoursAgo(1), renamedAt: hoursAgo(2) }))
    const result = issues(repo, ['--verify', '12', '--repo', REPOSITORY], gh)
    expect(result.status).toBe(1)
    expect(result.output).toContain('issues: #12: the task label was added by a-triager, not by the owner the-owner')
    expect(result.output).toContain('issues: #12: the body was edited at')
    expect(result.output).toContain('issues: #12: the title was changed at')
    expect(result.output).toContain('issues: #12 is not locked')
    expect(result.output).toContain('#12 is not a verified task')
  })

  it('refuses a malformed issue number and a missing repository before any gh call', (test) => {
    const repo = settingsRepo(test)
    const gh = fakeGh(test, [])
    expect(issues(repo, ['--verify', '12x', '--repo', REPOSITORY], gh).output).toContain('--verify expects an issue number, not "12x"')
    expect(issues(repo, ['--verify', '12'], gh).output).toContain('this mode needs --repo <owner/name>')
    expect(issues(repo, ['--verify', '12', '--input', 'x.json', '--repo', REPOSITORY], gh).output).toContain('--verify takes no --input')
    expect(gh.calls()).toEqual([])
  })
})

describe('issues.ts --claim', () => {
  it('assigns the caller, adds claimed and comments the branch name on a verified task', (test) => {
    const repo = settingsRepo(test)
    const gh = fakeGh(test, [...taskReplies({ number: 12 }), { match: ['api user'], reply: { login: 'an-agent' } }, { match: ['issue edit'], reply: '' }, { match: ['issue comment'], reply: '' }])
    const result = issues(repo, ['--claim', '12', '--repo', REPOSITORY], gh)
    expect(result.status).toBe(0)
    expect(result.output).toContain('claimed: #12 by an-agent on branch feat/work')
    const calls = gh.calls()
    expect(calls).toContainEqual(['issue', 'edit', '12', '--repo', REPOSITORY, '--add-assignee', 'an-agent', '--add-label', 'claimed'])
    expect(calls).toContainEqual(['issue', 'comment', '12', '--repo', REPOSITORY, '--body', claimComment('feat/work', 'an-agent')])
  })

  it('refuses a task that fails the proof, and one already claimed, with no write', (test) => {
    const repo = settingsRepo(test)
    const unverified = fakeGh(test, taskReplies({ number: 12, locked: false }))
    const refused = issues(repo, ['--claim', '12', '--repo', REPOSITORY], unverified)
    expect(refused.status).toBe(1)
    expect(refused.output).toContain('#12 was not claimed')
    expect(unverified.calls().map(call => call[1])).not.toContain('edit')

    const claimed = fakeGh(test, taskReplies({ number: 12, labels: ['task', 'claimed'] }))
    const again = issues(repo, ['--claim', '12', '--repo', REPOSITORY], claimed)
    expect(again.status).toBe(1)
    expect(again.output).toContain('#12 is already claimed')
    expect(claimed.calls().map(call => call[1])).not.toContain('edit')
  })

  it('refuses to claim from main, before any gh call', (test) => {
    const repo = settingsRepo(test)
    repo.run(['switch', '-q', 'main'])
    const gh = fakeGh(test, [])
    const result = issues(repo, ['--claim', '12', '--repo', REPOSITORY], gh)
    expect(result.status).toBe(1)
    expect(result.output).toContain('the working tree is on main')
    expect(gh.calls()).toEqual([])
  })
})

/**
 * The replies for one claimed issue's lapse check.
 * @param number - the issue number.
 * @param claimHoursAgo - the age of the claim comment.
 * @param lastPush - the time of the branch's last force push, if any.
 * @returns the replies.
 */
function claimReplies(number: number, claimHoursAgo: number, lastPush?: string): Reply[] {
  const branch = `feat/issue-${String(number)}`
  return [
    {
      match: ['query ClaimFacts', `number=${String(number)}`],
      reply: {
        data: {
          repository: {
            issue: {
              number,
              assignees: { nodes: [{ login: 'an-agent' }] },
              comments: { nodes: [{ author: { login: 'an-agent' }, body: claimComment(branch, 'an-agent'), createdAt: hoursAgo(claimHoursAgo) }] },
              closedByPullRequestsReferences: { totalCount: 0 },
              timelineItems: { nodes: [] },
            },
          },
        },
      },
    },
    { match: ['query BranchPulls', `branch=${branch}`], reply: { data: { repository: { pullRequests: { totalCount: 0 } } } } },
    { match: [`activity?ref=${encodeURIComponent(`refs/heads/${branch}`)}`], reply: lastPush === undefined ? [] : [{ activity_type: 'force_push', timestamp: lastPush }] },
  ]
}

describe('issues.ts --release-stale', () => {
  it('releases a stale claim and keeps a fresh one and one with a recent push', (test) => {
    const repo = settingsRepo(test)
    const gh = fakeGh(test, [
      { match: ['issue list', '--label claimed'], reply: [{ number: 3 }, { number: 4 }, { number: 5 }] },
      ...claimReplies(3, 100),
      ...claimReplies(4, 10),
      ...claimReplies(5, 100, hoursAgo(2)),
      { match: ['issue edit'], reply: '' },
      { match: ['issue comment'], reply: '' },
    ])
    const result = issues(repo, ['--release-stale', '--repo', REPOSITORY], gh)
    expect(result.status).toBe(0)
    expect(result.output).toContain('released: #3')
    expect(result.output).toContain('kept: #4')
    expect(result.output).toContain('kept: #5')
    const writes = gh.calls().filter(call => call[0] === 'issue' && (call[1] === 'edit' || call[1] === 'comment'))
    expect(writes).toEqual([
      ['issue', 'edit', '3', '--repo', REPOSITORY, '--remove-label', 'claimed', '--remove-assignee', 'an-agent'],
      ['issue', 'comment', '3', '--repo', REPOSITORY, '--body', 'The claim by an-agent lapsed: no linked pull request and no push to `feat/issue-3` for 72 hours.\n'],
    ])
  })
})
