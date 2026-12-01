/**
 * The batch's landing as one landing pull request merged with a merge commit (`--land-merge`, owner ruling A753), against a
 * temporary bare remote and a stand-in GitHub. Two lanes that conflict only in a pairing record, which made the
 * squash-per-pull-request landing rewrite and push a lane branch, land with one push and one merge: the trunk's first
 * parent moves once, to the gated candidate's tree, and its second parent holds one commit per member with the member's
 * tree step, message and author. The landing message must name every member and closing line and carry a sign-off and a
 * `Model:` line; the members' labels are copied; each member is closed with a link. A trunk that moves before the merge stops
 * the landing without merging, a merge GitHub makes into a moved trunk is reported with the repair path, and `--resume`
 * continues after an interrupted push, merge or close without making any twice. HEAD is the tip at the push, since the hook
 * checks the range ending at HEAD; a member message the history checks would refuse, an author the environment changes, a
 * trunk moved since the build and a stale landing branch stop the landing before the push, and a member whose head moved
 * after the gate is left open.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { parseOptions, runBatch, type BatchOptions } from '../../src/batch/batch.ts'
import { BatchError } from '../../src/batch/errors.ts'
import { closedIssues, LANDING_MESSAGE, landingMessageGaps, mergeSubject } from '../../src/batch/land-merge.ts'
import { parseState, type BatchState } from '../../src/batch/state.ts'
import { batchDirOf, cleanUp, depsFor, fakeExec, git, makeSandbox, pairRecord, tempDir, type FakeGitHub, type FakeOptions, type Rule, type Sandbox } from './fixtures.ts'

afterEach(cleanUp)

const ID = '20261110-120000'
const BRANCH = `land/${ID}`
// The specs run git many times; on a loaded host a run takes longer, so the limit leaves room above the usual few seconds.
const TIMEOUT = 30_000
const SIGNED = '\n\nSigned-off-by: Lane Author <lane@example.com>'
const passing: Rule = { check: 'gates:dco', fails: () => false }
// A member's trailers, which the landing push's history checks require of its commit.
const TRAILERS = '\n\nChangelog: none (a stand-in change)\nSigned-off-by: Lane Author <lane@example.com>\nModel: none'
const LANDING_BODY = 'Lands #11 and #12.\n\nFixes #7\nFixes #8\n\nSigned-off-by: Integrator <integrator@example.com>\nModel: Stand-in via Tests'

/**
 * A document of two sections far enough apart that changes to each merge cleanly.
 * @param one - the first section's text.
 * @param two - the second section's text.
 * @returns the document.
 */
function doc(one: string, two: string): string {
  return `# Doc\n\n## One\n\n${one}\n\na\nb\nc\nd\n\n## Two\n\n${two}\n`
}

/**
 * A pair's three files with its record.
 * @param english - the English document.
 * @param chinese - the Chinese document.
 * @returns the files.
 */
function pair(english: string, chinese: string): Record<string, string> {
  return { 'README.md': english, 'README.zh.md': chinese, 'README.i18n.yaml': pairRecord(english, chinese) }
}

/**
 * A sandbox whose trunk holds a recorded README pair, and two lanes that change one section each, so only the pair's record
 * conflicts between them, and the stand-in GitHub with their open pull requests #11 (`security`) and #12 (`docs`).
 * @returns the sandbox, the lanes' tips and the stand-in.
 */
function withPulls(): { sandbox: Sandbox, tips: Record<string, string>, github: FakeGitHub } {
  const sandbox = makeSandbox()
  sandbox.moveTrunk(pair(doc('one', 'two'), doc('一', '二')))
  git(sandbox.root, ['fetch', '-q', 'origin'])
  git(sandbox.root, ['merge', '-q', '--ff-only', 'origin/main'])
  const tips = {
    'lane/a': sandbox.lane('lane/a', [{ files: pair(doc('one A', 'two'), doc('一 A', '二')), message: `feat: a${SIGNED}` }]),
    'lane/b': sandbox.lane('lane/b', [{ files: pair(doc('one', 'two B'), doc('一', '二 B')), message: `feat: b${SIGNED}` }]),
  }
  git(sandbox.root, ['push', '-q', 'origin', 'lane/a', 'lane/b'])
  const github: FakeGitHub = {
    pulls: [{ number: 11, branch: 'lane/a', state: 'OPEN', labels: ['security'] }, { number: 12, branch: 'lane/b', state: 'OPEN', labels: ['docs', 'security'] }],
    merges: [],
  }
  return { sandbox, tips, github }
}

/**
 * A directory of messages: `<number>.txt` for #11 (closing #7) and #12 (closing #8), and `landing.txt`.
 * @param landing - the landing message's body, or null for none.
 * @returns the directory.
 */
function messages(landing: string | null = LANDING_BODY): string {
  const dir = tempDir('delorun-batch-messages-')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, '11.txt'), `feat: a (#11)\n\nThe body of 11.\n\nFixes #7${TRAILERS}\n`)
  writeFileSync(join(dir, '12.txt'), `feat: b (#12)\n\nThe body of 12.\n\nCloses #8${TRAILERS}\n`)
  if (landing !== null) writeFileSync(join(dir, LANDING_MESSAGE), `chore(batch): land batch ${ID}\n\n${landing}\n`)
  return dir
}

/**
 * Run a batch in the sandbox.
 * @param sandbox - the sandbox.
 * @param options - the batch's options.
 * @param fakeOptions - the stand-ins' behaviour.
 * @param second - the second of the clock's first reading, which names the batch.
 * @returns the exit status, the stand-in's record, the recorded state and what the batch said.
 */
function runIn(sandbox: Sandbox, options: BatchOptions, fakeOptions: FakeOptions = {}, second = 0): { code: number, fake: ReturnType<typeof fakeExec>, state: BatchState, said: string[] } {
  const fake = fakeExec(sandbox.root, [passing], fakeOptions)
  const said: string[] = []
  const code = runBatch(options, depsFor(sandbox.root, fake, said, second))
  const path = join(batchDirOf(sandbox.root, ID), 'state.json')
  return { code, fake, state: parseState(readFileSync(path, 'utf8'), path), said }
}

/**
 * The detail of a stopped landing.
 * @param state - the batch's state.
 * @returns the detail, or an empty string when the landing did not stop.
 */
function detailOf(state: BatchState): string {
  return state.outcome?.kind === 'land-stopped' ? state.outcome.detail : ''
}

describe('landing as one pull request merged with a merge commit', () => {
  it('builds one commit per member on the trunk, opens and merges the landing pull request, and closes the members', { timeout: TIMEOUT }, () => {
    const { sandbox, tips, github } = withPulls()
    const start = sandbox.trunk()
    github.unknown = 1
    let headAtPush = ''
    const beforePush = (): void => { headAtPush = git(sandbox.root, ['rev-parse', 'HEAD']).trim() }
    const { code, fake, state } = runIn(sandbox, parseOptions(['--lanes=lane/a,lane/b', '--land-merge', messages()]), { github: { fake: github, remote: sandbox.remote }, beforePush })
    expect(code).toBe(0)
    const merge = sandbox.trunk()
    expect(state.outcome).toEqual({ kind: 'landed', commit: merge })
    const inRemote = (args: string[]): string => git(sandbox.remote, args).trim()
    const tree = (commit: string): string => inRemote(['rev-parse', `${commit}^{tree}`])

    // The trunk's first parent moved once, to the candidate's tree; its second parent is the landing branch's tip.
    const built = state.steps['landing:built']
    if (built?.kind !== 'landing-built') throw new Error('expected the landing branch recorded')
    expect(inRemote(['log', '-1', '--format=%P', merge]).split(' ')).toEqual([start, built.commit])
    expect(tree(merge)).toBe(git(sandbox.root, ['rev-parse', `${state.candidate}^{tree}`]).trim())
    expect(inRemote(['log', '-1', '--format=%B', merge])).toBe(`${mergeSubject(`chore(batch): land batch ${ID}`, 101)}\n\n${LANDING_BODY}`)
    expect(inRemote(['log', '-1', '--format=%s', merge])).toMatch(/\(#101\)$/u)

    // One commit per member, each with the candidate's tree after its lane, the member's message and the lane's author.
    const members = inRemote(['log', '--reverse', '--format=%H', `${start}..${built.commit}`]).split('\n')
    expect(members).toEqual(built.members.map(member => member.commit))
    expect(built.members.map(member => [member.lane, member.pr])).toEqual([['lane/a', 11], ['lane/b', 12]])
    for (const [index, lane] of ['lane/a', 'lane/b'].entries()) {
      const applied = state.steps[`lane:${lane}`]
      if (applied?.kind !== 'applied') throw new Error(`expected ${lane} applied`)
      const commit = members[index] ?? ''
      expect(tree(commit)).toBe(git(sandbox.root, ['rev-parse', `${applied.application.after}^{tree}`]).trim())
      expect(inRemote(['log', '-1', '--format=%an <%ae>', commit])).toBe('Lane Author <lane@example.com>')
    }
    expect(inRemote(['log', '-1', '--format=%B', members[0] ?? ''])).toBe(`feat: a (#11)\n\nThe body of 11.\n\nFixes #7${TRAILERS}`)

    // One unforced push of the landing branch; the lane branches were never pushed.
    const pushes = fake.calls.filter(call => call.command === 'git' && call.args[0] === 'push')
    expect(pushes.map(call => call.args)).toEqual([['push', 'origin', `${built.commit}:refs/heads/${BRANCH}`]])
    expect(inRemote(['rev-parse', 'refs/heads/lane/b'])).toBe(tips['lane/b'])
    // The hook checks the range that ends at HEAD, so HEAD was the tip at the push, and is the candidate again after.
    expect(headAtPush).toBe(built.commit)
    expect(git(sandbox.root, ['rev-parse', 'HEAD']).trim()).toBe(state.candidate)

    // The landing pull request carries the members' labels and the landing message, and merged with a merge commit.
    const landing = github.pulls.find(pull => pull.number === 101)
    expect(landing).toMatchObject({ branch: BRANCH, base: 'main', state: 'MERGED', title: `chore(batch): land batch ${ID}`, body: LANDING_BODY, labels: ['docs', 'security'] })
    expect(github.merges.map(args => args.slice(0, 6))).toEqual([['pr', 'merge', '101', '--merge', '--match-head-commit', built.commit]])
    for (const number of [11, 12]) {
      const member = github.pulls.find(pull => pull.number === number)
      expect(member?.state).toBe('CLOSED')
      expect(member?.comments).toEqual([expect.stringContaining(`Landed by #101: merge ${merge.slice(0, 12)} on main`)])
    }
    expect(state.steps['landing:merged']).toEqual({ kind: 'landing-merged', pr: 101, head: built.commit, trunk: merge })
  })

  it('stops before anything changes when the landing message lacks a member, a closing line, a sign-off or the model', { timeout: TIMEOUT }, () => {
    const { sandbox, github } = withPulls()
    const start = sandbox.trunk()
    const { code, fake, state } = runIn(sandbox, parseOptions(['--lanes=lane/a,lane/b', '--land-merge', messages('Lands #11.\n\nFixes #7')]), { github: { fake: github, remote: sandbox.remote } })
    expect(code).toBe(1)
    expect(detailOf(state)).toContain(`${LANDING_MESSAGE}: it does not name #12; it has no closing line for #8; it has no Signed-off-by: line; it has no Model: line`)
    expect(sandbox.trunk()).toBe(start)
    expect(fake.calls.some(call => call.command === 'git' && call.args[0] === 'push')).toBe(false)
    expect(github.pulls).toHaveLength(2)
    expect(state.steps['landing:built']).toBeUndefined()
  })

  it('stops before anything changes without a landing message', { timeout: TIMEOUT }, () => {
    const { sandbox, github } = withPulls()
    const dir = messages(null)
    const { state } = runIn(sandbox, parseOptions(['--lanes=lane/a,lane/b', '--land-merge', dir]), { github: { fake: github, remote: sandbox.remote } })
    expect(detailOf(state)).toBe(`no landing message at ${join(dir, LANDING_MESSAGE)}`)
    expect(github.pulls).toHaveLength(2)
  })

  it('stops without merging when the trunk moves before the merge, and leaves the landing pull request open', { timeout: TIMEOUT }, () => {
    const { sandbox, github } = withPulls()
    let moved = ''
    const fake: FakeGitHub = { ...github, beforeView: () => { if (moved === '') moved = sandbox.moveTrunk({ 'beside.txt': 'beside\n' }) } }
    const { code, state } = runIn(sandbox, parseOptions(['--lanes=lane/a,lane/b', '--land-merge', messages()]), { github: { fake, remote: sandbox.remote } })
    expect(code).toBe(1)
    expect(detailOf(state)).toContain(`origin/main is at ${moved.slice(0, 12)}`)
    expect(detailOf(state)).toContain('something landed beside the batch, so close the landing pull request and start a new batch')
    expect(github.merges).toEqual([])
    expect(sandbox.trunk()).toBe(moved)
    expect(github.pulls.find(pull => pull.number === 101)?.state).toBe('OPEN')
  })

  it('reports the repair path when GitHub merges into a trunk that moved in the same moment', { timeout: TIMEOUT }, () => {
    const { sandbox, github } = withPulls()
    let moved = ''
    const fake: FakeGitHub = { ...github, beforeMerge: () => { moved = sandbox.moveTrunk({ 'beside.txt': 'beside\n' }) } }
    const { code, state } = runIn(sandbox, parseOptions(['--lanes=lane/a,lane/b', '--land-merge', messages()]), { github: { fake, remote: sandbox.remote } })
    expect(code).toBe(1)
    expect(github.merges).toHaveLength(1)
    expect(detailOf(state)).toContain(`merged into ${moved.slice(0, 12)}`)
    expect(detailOf(state)).toContain('repair it forward with a pull request that restores the candidate\'s tree')
    expect(state.steps['landing:merged']).toBeUndefined()
    expect(github.pulls.find(pull => pull.number === 11)?.state).toBe('OPEN')
  })

  it('stops when the landing pull request lacks the members\' labels, and lands on --resume once they are added, opening no second one', { timeout: TIMEOUT }, () => {
    const { sandbox, github } = withPulls()
    const fake: FakeGitHub = { ...github, dropLabels: true }
    const stopped = runIn(sandbox, parseOptions(['--lanes=lane/a,lane/b', '--land-merge', messages()]), { github: { fake, remote: sandbox.remote } })
    expect(detailOf(stopped.state)).toBe('#101 lacks the members\' labels docs, security; add them, then --resume')
    expect(github.merges).toEqual([])
    const landing = github.pulls.find(pull => pull.number === 101)
    if (landing === undefined) throw new Error('expected the landing pull request')
    landing.labels = ['docs', 'security']
    const { code, fake: second, state } = runIn(sandbox, { kind: 'resume', id: ID }, { github: { fake, remote: sandbox.remote } }, 1)
    expect(code).toBe(0)
    expect(state.outcome).toEqual({ kind: 'landed', commit: sandbox.trunk() })
    expect(github.pulls).toHaveLength(3)
    expect(second.calls.some(call => call.command === 'git' && call.args[0] === 'push')).toBe(false)
  })

  it('resumes after an interrupted push without building or pushing again', { timeout: TIMEOUT }, () => {
    const { sandbox, github } = withPulls()
    const dir = messages()
    const options = { github: { fake: github, remote: sandbox.remote } }
    expect(() => runIn(sandbox, parseOptions(['--lanes=lane/a,lane/b', '--land-merge', dir]), { ...options, interruptAfterGit: args => args[0] === 'push' })).toThrow('interrupted')
    const { code, fake, state } = runIn(sandbox, { kind: 'resume', id: ID }, options, 1)
    expect(code).toBe(0)
    expect(fake.calls.some(call => call.command === 'git' && call.args[0] === 'push')).toBe(false)
    const built = state.steps['landing:built']
    expect(built?.kind === 'landing-built' && git(sandbox.remote, ['rev-parse', `${sandbox.trunk()}^2`]).trim() === built.commit).toBe(true)
  })

  it('confirms an interrupted merge on resume instead of asking for it again, then closes the members', { timeout: TIMEOUT }, () => {
    const { sandbox, github } = withPulls()
    github.interruptAfterMerge = true
    const dir = messages()
    expect(() => runIn(sandbox, parseOptions(['--lanes=lane/a,lane/b', '--land-merge', dir]), { github: { fake: github, remote: sandbox.remote } })).toThrow('interrupted')
    expect(github.merges).toHaveLength(1)
    const { code, state } = runIn(sandbox, { kind: 'resume', id: ID }, { github: { fake: github, remote: sandbox.remote } }, 1)
    expect(code).toBe(0)
    expect(github.merges).toHaveLength(1)
    expect(state.outcome).toEqual({ kind: 'landed', commit: sandbox.trunk() })
    expect(github.pulls.filter(pull => pull.state === 'CLOSED').map(pull => pull.number)).toEqual([11, 12])
  })

  it('goes on when the merge call fails but the trunk holds the merge, and stops when it does not', { timeout: TIMEOUT }, () => {
    const made = withPulls()
    const failed: FakeGitHub = { ...made.github, failAfterMerge: true, leaveOpen: true }
    const landed = runIn(made.sandbox, parseOptions(['--lanes=lane/a,lane/b', '--land-merge', messages()]), { github: { fake: failed, remote: made.sandbox.remote } })
    expect(landed.code).toBe(0)
    expect(landed.said.some(line => line.includes('#101: gh pr merge exited 1') && line.includes('going on'))).toBe(true)

    cleanUp()
    const refused = withPulls()
    const start = refused.sandbox.trunk()
    const { state } = runIn(refused.sandbox, parseOptions(['--lanes=lane/a,lane/b', '--land-merge', messages()]), { github: { fake: { ...refused.github, refuseMerge: true }, remote: refused.sandbox.remote } })
    expect(detailOf(state)).toContain(`#101: gh pr merge exited 1: GraphQL: Base branch was modified. Review and try the merge again, but origin/main holds no merge of`)
    expect(refused.sandbox.trunk()).toBe(start)
  })
})

describe('what the landing refuses or leaves', () => {
  it('stops before anything changes when a member\'s message would fail the landing push\'s history checks', { timeout: TIMEOUT }, () => {
    const { sandbox, github } = withPulls()
    const dir = messages()
    writeFileSync(join(dir, '12.txt'), 'feat: b (#12)\n\nCloses #8\n\nSigned-off-by: Someone Else <else@example.com>\n')
    const { fake, state } = runIn(sandbox, parseOptions(['--lanes=lane/a,lane/b', '--land-merge', dir]), { github: { fake: github, remote: sandbox.remote } })
    expect(detailOf(state)).toContain('the members\' messages would fail the landing push\'s history checks: #12: no `Model: <model> via <tool>` line')
    expect(detailOf(state)).toContain('#12: no changelog fragment')
    expect(detailOf(state)).toContain('#12: no Signed-off-by line names the author Lane Author <lane@example.com>')
    expect(state.steps['landing:built']).toBeUndefined()
    expect(fake.calls.some(call => call.command === 'git' && call.args[0] === 'push')).toBe(false)
  })

  it('stops when the environment would give the member commits another author', { timeout: TIMEOUT }, () => {
    const { sandbox, github } = withPulls()
    const { fake, state } = runIn(sandbox, parseOptions(['--lanes=lane/a,lane/b', '--land-merge', messages()]), { github: { fake: github, remote: sandbox.remote }, variables: { GIT_AUTHOR_NAME: 'Integrator' } })
    expect(detailOf(state)).toContain('the commit for #11 names its author as Integrator <lane@example.com>, not Lane Author <lane@example.com>; unset GIT_AUTHOR_NAME and GIT_AUTHOR_EMAIL')
    expect(fake.calls.some(call => call.command === 'git' && call.args[0] === 'push')).toBe(false)
  })

  it('stops on resume without pushing when the trunk moved after the branch was built', { timeout: TIMEOUT }, () => {
    const { sandbox, github } = withPulls()
    const options = { github: { fake: github, remote: sandbox.remote } }
    expect(() => runIn(sandbox, parseOptions(['--lanes=lane/a,lane/b', '--land-merge', messages()]), { ...options, interruptAfterGit: args => args[0] === 'ls-remote' })).toThrow('interrupted')
    const moved = sandbox.moveTrunk({ 'beside.txt': 'beside\n' })
    const { fake, state } = runIn(sandbox, { kind: 'resume', id: ID }, options, 1)
    expect(detailOf(state)).toContain(`origin/main is at ${moved.slice(0, 12)}`)
    expect(fake.calls.some(call => call.command === 'git' && call.args[0] === 'push')).toBe(false)
    expect(github.pulls).toHaveLength(2)
  })

  it('stops when the remote already has the landing branch at another commit', { timeout: TIMEOUT }, () => {
    const { sandbox, github } = withPulls()
    git(sandbox.root, ['push', '-q', 'origin', `lane/a:refs/heads/${BRANCH}`])
    const { fake, state } = runIn(sandbox, parseOptions(['--lanes=lane/a,lane/b', '--land-merge', messages()]), { github: { fake: github, remote: sandbox.remote } })
    expect(detailOf(state)).toContain(`origin's ${BRANCH} is at`)
    expect(detailOf(state)).toContain('delete it or start a new batch')
    expect(fake.calls.some(call => call.command === 'git' && call.args[0] === 'push')).toBe(false)
    expect(github.pulls).toHaveLength(2)
  })

  it('leaves open a member whose head moved after the batch gated it, and closes the others', { timeout: TIMEOUT }, () => {
    const { sandbox, github } = withPulls()
    const moved: FakeGitHub = { ...github, beforeMerge: () => { git(sandbox.root, ['push', '-q', 'origin', `lane/a:refs/heads/lane/b`, '--force']) } }
    const { code, said } = runIn(sandbox, parseOptions(['--lanes=lane/a,lane/b', '--land-merge', messages()]), { github: { fake: moved, remote: sandbox.remote } })
    expect(code).toBe(0)
    expect(github.pulls.find(pull => pull.number === 11)?.state).toBe('CLOSED')
    expect(github.pulls.find(pull => pull.number === 12)?.state).toBe('OPEN')
    expect(said.some(line => line.includes('leaving #12 open: its head moved'))).toBe(true)
  })

  it('closes on resume only the members an interruption left open', { timeout: TIMEOUT }, () => {
    const { sandbox, github } = withPulls()
    github.interruptAtClose = 2
    const options = { github: { fake: github, remote: sandbox.remote } }
    expect(() => runIn(sandbox, parseOptions(['--lanes=lane/a,lane/b', '--land-merge', messages()]), options)).toThrow('interrupted')
    expect(github.pulls.find(pull => pull.number === 12)?.state).toBe('OPEN')
    const { code, state } = runIn(sandbox, { kind: 'resume', id: ID }, options, 1)
    expect(code).toBe(0)
    expect(github.merges).toHaveLength(1)
    expect(github.pulls.find(pull => pull.number === 11)?.comments).toHaveLength(1)
    expect(github.pulls.find(pull => pull.number === 12)?.comments).toHaveLength(1)
    expect(state.steps['landing:closed:lane/b']).toEqual({ kind: 'member-closed', lane: 'lane/b', pr: 12 })
  })
})

describe('the landing merge\'s options and messages', () => {
  it('takes a message directory, lands nothing directly, and refuses --land-prs or --no-land beside it', () => {
    expect(parseOptions(['--lanes=lane/a', '--land-merge', 'msgs'])).toEqual({ kind: 'start', lanes: ['lane/a'], trunk: 'main', remote: 'origin', land: false, plan: false, prs: { messages: 'msgs', merge: true } })
    expect(() => parseOptions(['--lanes=lane/a', '--land-merge', 'msgs', '--land-prs', 'msgs'])).toThrow(BatchError)
    expect(() => parseOptions(['--lanes=lane/a', '--land-merge', 'msgs', '--no-land'])).toThrow('--land-merge lands the pull requests')
    expect(() => parseOptions(['--lanes=lane/a', '--land-merge='])).toThrow('--land-merge takes the directory')
    expect(() => parseOptions(['--resume', ID, '--land-merge', 'msgs'])).toThrow('give it alone')
  })

  it('reads closing lines as GitHub does, and names what a landing message lacks', () => {
    expect(closedIssues('Fixes #3\ncloses: #1\nResolved #2\nSee #9\nfixes #3\n  Fix #4')).toEqual([1, 2, 3, 4])
    expect(landingMessageGaps(LANDING_BODY, [{ pr: 11, text: 'Fixes #7' }, { pr: 12, text: 'Fixes #8' }])).toEqual([])
    // #1 is not #11, and a closing line must open its line.
    expect(landingMessageGaps('Lands #11.\nSee Fixes #8\nSigned-off-by: I <i@example.com>\nModel: M via T', [{ pr: 1, text: 'Fixes #8' }])).toEqual(['it does not name #1', 'it has no closing line for #8'])
    expect(mergeSubject('chore(batch): land', 5)).toBe('chore(batch): land (#5)')
  })
})
