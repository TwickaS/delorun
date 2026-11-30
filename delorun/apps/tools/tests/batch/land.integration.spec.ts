/**
 * The batch's handling of translation pairing records and its landing of pull requests, against a temporary bare remote,
 * a stand-in pairing tool and a stand-in GitHub: a lane whose only conflict is a pairing record replays with the record
 * re-recorded beside a lane with a real conflict, which is set aside; a record that does not check, and a document
 * conflict, set the lane aside; a lane built on an earlier one drops the earlier lane's commit, by id or as an equal patch,
 * while a lane's own repeated change, and a change the trunk made and reverted, replay; `--land-prs` squash-merges the pull requests in order, pointing a conflicting one's branch
 * at the candidate's tree (predicted with the clone's merge drivers off, or reported conflicting by GitHub), stops at a missing message, a pull request for another branch, a moved lane or a trunk that moved
 * beside the batch, and resumes after an interrupted push or merge without repeating it; the trunk, not a failed merge
 * call, says whether a pull request merged.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { parseOptions, runBatch, type BatchOptions } from '../../src/batch/batch.ts'
import { BatchError } from '../../src/batch/errors.ts'
import { branchOf, squashMessage } from '../../src/batch/land.ts'
import { parseState, type BatchState } from '../../src/batch/state.ts'
import { batchDirOf, cleanUp, depsFor, fakeExec, git, makeSandbox, pairRecord, tempDir, type FakeGitHub, type FakeOptions, type Rule, type Sandbox } from './fixtures.ts'

afterEach(cleanUp)

const ID = '20261110-120000'
// The specs run git many times; on a loaded host a run takes longer, so the limit leaves room above the usual few seconds.
const TIMEOUT = 30_000
const SIGNED = '\n\nSigned-off-by: Lane Author <lane@example.com>'
const passing: Rule = { check: 'gates:dco', fails: () => false }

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
 * A sandbox whose trunk holds a recorded README pair, and three lanes: `lane/a` changes the first section and a line of
 * `shared.txt`, `lane/b` the second section (so only the record conflicts with `lane/a`), and `lane/c` the same line of
 * `shared.txt` as `lane/a`.
 * @returns the sandbox and the lanes' tips.
 */
function withPair(): { sandbox: Sandbox, tips: Record<string, string> } {
  const sandbox = makeSandbox()
  sandbox.moveTrunk(pair(doc('one', 'two'), doc('一', '二')))
  git(sandbox.root, ['fetch', '-q', 'origin'])
  git(sandbox.root, ['merge', '-q', '--ff-only', 'origin/main'])
  const tips = {
    'lane/a': sandbox.lane('lane/a', [{ files: { ...pair(doc('one A', 'two'), doc('一 A', '二')), 'shared.txt': 'one\ntwo A\nthree\n' }, message: `feat: a${SIGNED}` }]),
    'lane/b': sandbox.lane('lane/b', [{ files: pair(doc('one', 'two B'), doc('一', '二 B')), message: `feat: b${SIGNED}` }]),
    'lane/c': sandbox.lane('lane/c', [{ files: { 'shared.txt': 'one\ntwo C\nthree\n' }, message: `feat: c${SIGNED}` }]),
  }
  return { sandbox, tips }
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
 * A file at a commit of the integrator clone.
 * @param sandbox - the sandbox.
 * @param commit - the commit.
 * @param path - the file.
 * @returns its text.
 */
function show(sandbox: Sandbox, commit: string, path: string): string {
  return git(sandbox.root, ['show', `${commit}:${path}`])
}

describe('a conflict only in pairing records', () => {
  it('re-records the pair from the merged documents, beside a real conflict that sets its lane aside', { timeout: TIMEOUT }, () => {
    const { sandbox, tips } = withPair()
    const { code, state } = runIn(sandbox, parseOptions(['--lanes=lane/a,lane/b,lane/c', '--no-land']))
    expect(code).toBe(0)
    const b = state.steps['lane:lane/b']
    expect(b?.kind === 'applied' && b.application.rerecorded).toEqual(['README.i18n.yaml'])
    expect(state.steps['lane:lane/a']).toMatchObject({ kind: 'applied' })
    expect(state.steps['lane:lane/a']?.kind === 'applied' && state.steps['lane:lane/a'].application.rerecorded).toBeUndefined()
    expect(state.steps['lane:lane/c']).toEqual({ kind: 'set-aside', lane: 'lane/c', reason: { kind: 'conflict', commit: tips['lane/c'], paths: ['shared.txt'] } })
    // The candidate holds both sections and a record of the merged pair, and keeps the lane's author and message.
    expect(show(sandbox, state.candidate, 'README.md')).toBe(doc('one A', 'two B'))
    expect(show(sandbox, state.candidate, 'README.zh.md')).toBe(doc('一 A', '二 B'))
    expect(show(sandbox, state.candidate, 'README.i18n.yaml')).toBe(pairRecord(doc('one A', 'two B'), doc('一 A', '二 B')))
    expect(git(sandbox.root, ['log', '-1', '--format=%an%n%B', state.candidate]).trim()).toBe(`Lane Author\nfeat: b${SIGNED}`)
    expect(state.outcome).toEqual({ kind: 'passed', commit: state.candidate })
  })

  it('sets the lane aside when the re-recorded pair does not pass the check', { timeout: TIMEOUT }, () => {
    const { sandbox, tips } = withPair()
    const { state } = runIn(sandbox, parseOptions(['--lanes=lane/a,lane/b', '--no-land']), { pairingFails: true })
    expect(state.steps['lane:lane/b']).toEqual({ kind: 'set-aside', lane: 'lane/b', reason: { kind: 'conflict', commit: tips['lane/b'], paths: ['README.i18n.yaml'] } })
    expect(show(sandbox, state.candidate, 'README.md')).toBe(doc('one A', 'two'))
  })

  it('sets the lane aside when the trunk deleted the record it changes', { timeout: TIMEOUT }, () => {
    const { sandbox, tips } = withPair()
    git(sandbox.root, ['checkout', '-q', '-b', 'lane/x', 'origin/main'])
    git(sandbox.root, ['rm', '-q', 'README.i18n.yaml'])
    git(sandbox.root, ['commit', '-q', '-m', `chore: x${SIGNED}`], { GIT_AUTHOR_NAME: 'Lane Author', GIT_AUTHOR_EMAIL: 'lane@example.com' })
    git(sandbox.root, ['checkout', '-q', 'main'])
    const { state } = runIn(sandbox, parseOptions(['--lanes=lane/x,lane/b', '--no-land']))
    expect(state.steps['lane:lane/b']).toEqual({ kind: 'set-aside', lane: 'lane/b', reason: { kind: 'conflict', commit: tips['lane/b'], paths: ['README.i18n.yaml'] } })
  })

  it('sets the lane aside when a document conflicts too', { timeout: TIMEOUT }, () => {
    const { sandbox } = withPair()
    const tip = sandbox.lane('lane/d', [{ files: pair(doc('one D', 'two'), doc('一 D', '二')), message: `feat: d${SIGNED}` }])
    const { state } = runIn(sandbox, parseOptions(['--lanes=lane/a,lane/d', '--no-land']))
    expect(state.steps['lane:lane/d']).toEqual({ kind: 'set-aside', lane: 'lane/d', reason: { kind: 'conflict', commit: tip, paths: ['README.i18n.yaml', 'README.md', 'README.zh.md'] } })
  })
})

describe('lanes built on one another', () => {
  it('drops an earlier lane\'s commit from a lane built on it, instead of picking it again onto a re-recorded record', { timeout: TIMEOUT }, () => {
    const { sandbox, tips } = withPair()
    // `lane/e` is built on `lane/a`, as a chain is, so its range from the trunk holds `lane/a`'s commit too. `lane/b` goes
    // first, so `lane/a`'s commit is re-recorded on the candidate and no longer an equal patch: only its id finds it.
    const e = sandbox.lane('lane/e', [{ files: { 'e.txt': 'e\n' }, message: `feat: e${SIGNED}` }], 'lane/a')
    const { code, state } = runIn(sandbox, parseOptions(['--lanes=lane/b,lane/a,lane/e', '--no-land']))
    expect(state.steps['lane:lane/a']?.kind === 'applied' && state.steps['lane:lane/a'].application.rerecorded).toEqual(['README.i18n.yaml'])
    expect(code).toBe(0)
    const step = state.steps['lane:lane/e']
    expect(step?.kind).toBe('applied')
    if (step?.kind !== 'applied') return
    expect(step.application.commits.map(({ original, applied }) => [original, applied === null])).toEqual([[tips['lane/a'], true], [e, false]])
    expect(step.application.rerecorded).toBeUndefined()
    expect(step.application.paths).toEqual(['e.txt'])
    expect(show(sandbox, state.candidate, 'README.i18n.yaml')).toBe(pairRecord(doc('one A', 'two B'), doc('一 A', '二 B')))
  })

  it('drops a copy of an earlier lane\'s commit with an equal patch, but replays a lane\'s own repeated change', { timeout: TIMEOUT }, () => {
    const { sandbox } = withPair()
    const files = { ...pair(doc('one A', 'two'), doc('一 A', '二')), 'shared.txt': 'one\ntwo A\nthree\n' }
    // The same change as `lane/a`'s under another message, as a rebase of the chain would make it.
    const copy = sandbox.lane('lane/f', [{ files, message: `feat: a, rebased${SIGNED}` }, { files: { 'f.txt': 'f\n' }, message: `feat: f${SIGNED}` }])
    // The second and fourth commits are equal patches, both the lane's own.
    const own = sandbox.lane('lane/g', [
      { files: { 'g.txt': 'base\n' }, message: `feat: g base${SIGNED}` },
      { files: { 'g.txt': 'g\n' }, message: `feat: g${SIGNED}` },
      { files: { 'g.txt': 'base\n' }, message: `revert: g${SIGNED}` },
      { files: { 'g.txt': 'g\n' }, message: `feat: g again${SIGNED}` },
    ])
    const { code, state } = runIn(sandbox, parseOptions(['--lanes=lane/a,lane/b,lane/f,lane/g', '--no-land']))
    expect(code).toBe(0)
    const f = state.steps['lane:lane/f']
    const g = state.steps['lane:lane/g']
    expect(f?.kind === 'applied' && f.application.commits[0]).toEqual({ original: git(sandbox.root, ['rev-parse', `${copy}^`]).trim(), applied: null })
    // Dropped, not picked and re-recorded: its record conflicts with the one `lane/b` re-recorded.
    expect(f?.kind === 'applied' && f.application.rerecorded).toBeUndefined()
    expect(f?.kind === 'applied' && f.application.paths).toEqual(['f.txt'])
    expect(g?.kind === 'applied' && g.application.commits.every(({ applied }) => applied !== null)).toBe(true)
    expect(show(sandbox, state.candidate, 'g.txt')).toBe('g\n')
    expect(own).toBe(g?.kind === 'applied' ? g.application.commits[3]?.original : undefined)
  })

  it('replays a change the trunk made and then reverted, though an equal patch is on the trunk', { timeout: TIMEOUT }, () => {
    const { sandbox } = withPair()
    // The lane makes the first section's change; the trunk makes the same change and reverts it after the lane started.
    const changed = pair(doc('one A', 'two'), doc('一 A', '二'))
    const tip = sandbox.lane('lane/x', [{ files: changed, message: `feat: x${SIGNED}` }])
    sandbox.moveTrunk(changed)
    sandbox.moveTrunk(pair(doc('one', 'two'), doc('一', '二')))
    const { code, state } = runIn(sandbox, parseOptions(['--lanes=lane/b,lane/x', '--no-land']))
    expect(code).toBe(0)
    const x = state.steps['lane:lane/x']
    // Its record conflicts with the one `lane/b` re-recorded, but the candidate lacks its documents: it is re-recorded.
    expect(x?.kind === 'applied' && x.application.commits.map(({ original, applied }) => [original, applied !== null])).toEqual([[tip, true]])
    expect(x?.kind === 'applied' && x.application.rerecorded).toEqual(['README.i18n.yaml'])
    expect(show(sandbox, state.candidate, 'README.md')).toBe(doc('one A', 'two B'))
  })
})

/**
 * Push `lane/a` and `lane/b` and open their pull requests, #11 and #12, on the stand-in GitHub.
 * @param sandbox - the sandbox.
 * @returns the stand-in.
 */
function openPulls(sandbox: Sandbox): FakeGitHub {
  git(sandbox.root, ['push', '-q', 'origin', 'lane/a', 'lane/b'])
  return { pulls: [{ number: 11, branch: 'lane/a', state: 'OPEN' }, { number: 12, branch: 'lane/b', state: 'OPEN' }], merges: [] }
}

/**
 * A directory of squash messages.
 * @param numbers - the pull requests that get one.
 * @returns the directory.
 */
function messages(numbers: readonly number[]): string {
  const dir = tempDir('delorun-batch-messages-')
  for (const number of numbers) writeMessage(dir, number)
  return dir
}

/**
 * Write one pull request's squash message.
 * @param dir - the directory.
 * @param number - the pull request.
 */
function writeMessage(dir: string, number: number): void {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, `${String(number)}.txt`), `feat: pull ${String(number)} (#${String(number)})\n\nThe body of ${String(number)}.${SIGNED}\n`)
}

describe('landing as pull requests', () => {
  it('squash-merges each pull request in order, pointing a conflicting branch at the candidate\'s tree on the trunk', { timeout: TIMEOUT }, () => {
    const { sandbox, tips } = withPair()
    const github = openPulls(sandbox)
    github.unknown = 1
    const { code, fake, state } = runIn(sandbox, parseOptions(['--lanes=lane/a,lane/b', '--land-prs', messages([11, 12])]), { github: { fake: github, remote: sandbox.remote } })
    expect(code).toBe(0)
    expect(state.outcome).toEqual({ kind: 'landed', commit: sandbox.trunk() })
    const tree = (commit: string, cwd = sandbox.root): string => git(cwd, ['rev-parse', `${commit}^{tree}`]).trim()
    expect(tree('main', sandbox.remote)).toBe(tree(state.candidate))
    // #11 merged as it was; #12 conflicted in the record only, so its branch became one commit on the trunk of the time.
    const mergedA = state.steps['land:lane/a:merged']
    const pushedB = state.steps['land:lane/b:pushed']
    expect(mergedA).toMatchObject({ kind: 'merged', pr: 11, head: tips['lane/a'] })
    expect(state.steps['land:lane/a:pushed']).toBeUndefined()
    if (pushedB?.kind !== 'lane-pushed' || mergedA?.kind !== 'merged') throw new Error('expected a pushed and a merged step')
    expect(state.steps['land:lane/b:merged']).toMatchObject({ kind: 'merged', pr: 12, head: pushedB.commit, trunk: sandbox.trunk() })
    const branchB = git(sandbox.remote, ['rev-parse', 'refs/heads/lane/b']).trim()
    expect(branchB).toBe(pushedB.commit)
    expect(git(sandbox.remote, ['rev-parse', `${branchB}^`]).trim()).toBe(mergedA.trunk)
    expect(git(sandbox.remote, ['log', '-1', '--format=%an <%ae>%n%B', branchB]).trim()).toBe(`Lane Author <lane@example.com>\nfeat: b${SIGNED}`)
    const applicationB = state.steps['lane:lane/b']
    if (applicationB?.kind !== 'applied') throw new Error('expected lane/b applied')
    expect(tree(branchB, sandbox.remote)).toBe(tree(applicationB.application.after))
    // The branch moved only under the lease, and the trunk only through the merges, each at its stated head.
    const pushes = fake.calls.filter(call => call.command === 'git' && call.args[0] === 'push')
    expect(pushes.map(call => call.args)).toEqual([['push', `--force-with-lease=refs/heads/lane/b:${tips['lane/b'] ?? ''}`, 'origin', `${pushedB.commit}:refs/heads/lane/b`]])
    expect(github.merges.map(args => args.slice(0, 6))).toEqual([
      ['pr', 'merge', '11', '--squash', '--match-head-commit', tips['lane/a']],
      ['pr', 'merge', '12', '--squash', '--match-head-commit', pushedB.commit],
    ])
    expect(git(sandbox.remote, ['log', '-1', '--format=%B', 'main']).trim()).toBe(`feat: pull 12 (#12)\n\nThe body of 12.${SIGNED}`)
  })

  it('predicts the merge with the clone\'s merge drivers off, as GitHub\'s text merge makes it', { timeout: TIMEOUT }, () => {
    const { sandbox } = withPair()
    const github = openPulls(sandbox)
    // A clone-side driver that resolves the record as the candidate has it, where git's text merge, GitHub's, conflicts.
    const expected = join(tempDir('delorun-batch-driver-'), 'record.yaml')
    writeFileSync(expected, pairRecord(doc('one A', 'two B'), doc('一 A', '二 B')))
    writeFileSync(join(sandbox.root, '.git', 'info', 'attributes'), '*.i18n.yaml merge=records\n')
    git(sandbox.root, ['config', 'merge.records.driver', `cp '${expected}' %A`])
    const { code, state, said } = runIn(sandbox, parseOptions(['--lanes=lane/a,lane/b', '--land-prs', messages([11, 12])]), { github: { fake: github, remote: sandbox.remote } })
    expect(code).toBe(0)
    expect(state.outcome).toEqual({ kind: 'landed', commit: sandbox.trunk() })
    expect(state.steps['land:lane/b:pushed']).toMatchObject({ kind: 'lane-pushed', pr: 12 })
    expect(said.some(line => line.includes('#12 does not merge as the candidate did'))).toBe(true)
  })

  it('points a branch GitHub reports conflicting, though git merges it as the candidate did', { timeout: TIMEOUT }, () => {
    const { sandbox, tips } = withPair()
    const github: FakeGitHub = { ...openPulls(sandbox), conflictingAt: [tips['lane/a'] ?? ''] }
    const { code, state, said } = runIn(sandbox, parseOptions(['--lanes=lane/a,lane/b', '--land-prs', messages([11, 12])]), { github: { fake: github, remote: sandbox.remote } })
    expect(code).toBe(0)
    expect(state.outcome).toEqual({ kind: 'landed', commit: sandbox.trunk() })
    const pushedA = state.steps['land:lane/a:pushed']
    expect(pushedA).toMatchObject({ kind: 'lane-pushed', pr: 11 })
    expect(state.steps['land:lane/a:merged']).toMatchObject({ kind: 'merged', pr: 11, head: pushedA?.kind === 'lane-pushed' ? pushedA.commit : '' })
    expect(said.some(line => line.includes('#11 conflicts on GitHub, though git merges it here as the candidate did'))).toBe(true)
  })

  it('stops before anything changes when a message is missing, and lands on --resume once it is written', { timeout: TIMEOUT }, () => {
    const { sandbox } = withPair()
    const github = openPulls(sandbox)
    const trunk = sandbox.trunk()
    const dir = messages([11])
    const stopped = runIn(sandbox, parseOptions(['--lanes=lane/a,lane/b', '--land-prs', dir]), { github: { fake: github, remote: sandbox.remote } })
    expect(stopped.code).toBe(1)
    expect(stopped.state.outcome).toEqual({ kind: 'land-stopped', detail: `#12: no squash message at ${join(dir, '12.txt')}`, merged: [] })
    expect(sandbox.trunk()).toBe(trunk)
    expect(github.merges).toEqual([])
    expect(readFileSync(join(batchDirOf(sandbox.root, ID), 'summary.md'), 'utf8')).toContain('stopped landing the pull requests (#12: no squash message')
    writeMessage(dir, 12)
    const resumed = runIn(sandbox, { kind: 'resume', id: ID }, { github: { fake: github, remote: sandbox.remote } }, 1)
    expect(resumed.code).toBe(0)
    expect(resumed.state.outcome).toEqual({ kind: 'landed', commit: sandbox.trunk() })
    expect(github.merges).toHaveLength(2)
  })

  it('stops before anything changes when a pull request\'s head is not the lane the batch gated', { timeout: TIMEOUT }, () => {
    const { sandbox, tips } = withPair()
    let moved = false
    // The lane pushes after the batch started, so the head GitHub reports is not the one the batch gated.
    const github: FakeGitHub = { ...openPulls(sandbox), beforeList: () => {
      if (!moved) git(sandbox.root, ['push', '-q', '--force', 'origin', 'lane/a:refs/heads/lane/b'])
      moved = true
    } }
    const { code, state } = runIn(sandbox, parseOptions(['--lanes=lane/a,lane/b', '--land-prs', messages([11, 12])]), { github: { fake: github, remote: sandbox.remote } })
    expect(code).toBe(1)
    expect(state.outcome).toEqual({ kind: 'land-stopped', detail: `#12: its head is ${(tips['lane/a'] ?? '').slice(0, 12)}, not ${(tips['lane/b'] ?? '').slice(0, 12)}, which the batch gated; the lane moved, so start a new batch`, merged: [] })
    expect(github.merges).toEqual([])
  })

  it('stops at the first merge whose trunk does not hold the candidate\'s tree', { timeout: TIMEOUT }, () => {
    const { sandbox } = withPair()
    let moved = false
    const github: FakeGitHub = { ...openPulls(sandbox), beforeView: () => {
      if (!moved) sandbox.moveTrunk({ 'delorun/apps/c/src/c.ts': 'c\n' })
      moved = true
    } }
    const { code, state } = runIn(sandbox, parseOptions(['--lanes=lane/a,lane/b', '--land-prs', messages([11, 12])]), { github: { fake: github, remote: sandbox.remote } })
    expect(code).toBe(1)
    expect(state.outcome).toMatchObject({ kind: 'land-stopped', merged: [] })
    expect(state.outcome?.kind === 'land-stopped' && state.outcome.detail).toMatch(/^#11: origin\/main at [0-9a-f]{12} does not hold the candidate's tree before lane\/a; something landed beside the batch$/)
    expect(github.merges).toEqual([])
  })

  it('stops before anything changes when a pull request targets another branch', { timeout: TIMEOUT }, () => {
    const { sandbox } = withPair()
    const github = openPulls(sandbox)
    github.pulls[1] = { number: 12, branch: 'lane/b', state: 'OPEN', base: 'release' }
    const { state } = runIn(sandbox, parseOptions(['--lanes=lane/a,lane/b', '--land-prs', messages([11, 12])]), { github: { fake: github, remote: sandbox.remote } })
    expect(state.outcome).toEqual({ kind: 'land-stopped', detail: '#12: it targets release, not main', merged: [] })
    expect(github.merges).toEqual([])
  })

  it('stops when the lane branch moved before its push, after merging the lanes before it', { timeout: TIMEOUT }, () => {
    const { sandbox, tips } = withPair()
    const github: FakeGitHub = { ...openPulls(sandbox), beforeView: () => { git(sandbox.root, ['push', '-q', '--force', 'origin', `${tips['lane/a'] ?? ''}:refs/heads/lane/b`]) } }
    const { state } = runIn(sandbox, parseOptions(['--lanes=lane/a,lane/b', '--land-prs', messages([11, 12])]), { github: { fake: github, remote: sandbox.remote } })
    expect(state.outcome).toMatchObject({ kind: 'land-stopped', merged: ['lane/a'] })
    expect(state.outcome?.kind === 'land-stopped' && state.outcome.detail).toMatch(/^#12: pushing lane\/b was refused: /)
    expect(github.merges).toHaveLength(1)
  })

  it('resumes after an interrupted push without pushing again', { timeout: TIMEOUT }, () => {
    const { sandbox } = withPair()
    const github = openPulls(sandbox)
    const dir = messages([11, 12])
    expect(() => runIn(sandbox, parseOptions(['--lanes=lane/a,lane/b', '--land-prs', dir]), { github: { fake: github, remote: sandbox.remote }, interruptAfterGit: args => args[0] === 'push' })).toThrow('interrupted')
    const { code, fake, state } = runIn(sandbox, { kind: 'resume', id: ID }, { github: { fake: github, remote: sandbox.remote } }, 1)
    expect(code).toBe(0)
    expect(fake.calls.filter(call => call.args[0] === 'push')).toEqual([])
    expect(state.outcome).toEqual({ kind: 'landed', commit: sandbox.trunk() })
    expect(github.merges).toHaveLength(2)
  })

  it('makes a refused push again on resume with the commit it recorded', { timeout: TIMEOUT }, () => {
    const { sandbox } = withPair()
    const github = openPulls(sandbox)
    const dir = messages([11, 12])
    const refused = runIn(sandbox, parseOptions(['--lanes=lane/a,lane/b', '--land-prs', dir]), { github: { fake: github, remote: sandbox.remote }, pushError: 'error: failed to push some refs\n' })
    expect(refused.state.outcome).toEqual({ kind: 'land-stopped', detail: '#12: pushing lane/b was refused: error: failed to push some refs', merged: ['lane/a'] })
    const planned = refused.state.steps['land:lane/b:pushed']
    if (planned?.kind !== 'lane-pushed') throw new Error('expected the push recorded before it was made')
    const { code, state } = runIn(sandbox, { kind: 'resume', id: ID }, { github: { fake: github, remote: sandbox.remote } }, 1)
    expect(code).toBe(0)
    expect(state.steps['land:lane/b:pushed']).toEqual(planned)
    expect(git(sandbox.remote, ['rev-parse', 'refs/heads/lane/b']).trim()).toBe(planned.commit)
    expect(state.outcome).toEqual({ kind: 'landed', commit: sandbox.trunk() })
  })

  it('confirms an interrupted merge on resume instead of asking for it again', { timeout: TIMEOUT }, () => {
    const { sandbox } = withPair()
    const github = openPulls(sandbox)
    github.interruptAfterMerge = true
    const dir = messages([11, 12])
    expect(() => runIn(sandbox, parseOptions(['--lanes=lane/a,lane/b', '--land-prs', dir]), { github: { fake: github, remote: sandbox.remote } })).toThrow('interrupted')
    expect(github.merges).toHaveLength(1)
    const { code, state } = runIn(sandbox, { kind: 'resume', id: ID }, { github: { fake: github, remote: sandbox.remote } }, 1)
    expect(code).toBe(0)
    expect(state.steps['land:lane/a:merged']).toMatchObject({ kind: 'merged', pr: 11 })
    expect(github.merges).toHaveLength(2)
    expect(state.outcome).toEqual({ kind: 'landed', commit: sandbox.trunk() })
  })

  it('goes on when a merge call fails but the trunk holds the lane\'s tree, and stops when it does not', { timeout: TIMEOUT }, () => {
    const { sandbox } = withPair()
    // GitHub makes the squash commit, fails the call and leaves the pull request open.
    const github: FakeGitHub = { ...openPulls(sandbox), failAfterMerge: true, leaveOpen: true }
    const { code, state, said } = runIn(sandbox, parseOptions(['--lanes=lane/a,lane/b', '--land-prs', messages([11, 12])]), { github: { fake: github, remote: sandbox.remote } })
    expect(code).toBe(0)
    expect(state.outcome).toEqual({ kind: 'landed', commit: sandbox.trunk() })
    expect(github.merges).toHaveLength(2)
    expect(said.some(line => line.includes('#11: gh pr merge exited 1: GraphQL: Something went wrong') && line.includes('going on'))).toBe(true)
  })

  it('stops when a merge call fails and the trunk does not hold the lane\'s tree', { timeout: TIMEOUT }, () => {
    const { sandbox } = withPair()
    const before = sandbox.trunk()
    const github: FakeGitHub = { ...openPulls(sandbox), refuseMerge: true }
    const { state } = runIn(sandbox, parseOptions(['--lanes=lane/a,lane/b', '--land-prs', messages([11, 12])]), { github: { fake: github, remote: sandbox.remote } })
    expect(state.outcome).toMatchObject({ kind: 'land-stopped', merged: [] })
    expect(state.outcome?.kind === 'land-stopped' ? state.outcome.detail : '').toContain(`#11: gh pr merge exited 1: GraphQL: Base branch was modified. Review and try the merge again; origin/main at ${before.slice(0, 12)} does not hold its tree, so it did not merge`)
  })

  it('confirms by the trunk on resume a merge GitHub made but left open', { timeout: TIMEOUT }, () => {
    const { sandbox } = withPair()
    const github: FakeGitHub = { ...openPulls(sandbox), interruptAfterMerge: true, leaveOpen: true }
    const dir = messages([11, 12])
    expect(() => runIn(sandbox, parseOptions(['--lanes=lane/a,lane/b', '--land-prs', dir]), { github: { fake: github, remote: sandbox.remote } })).toThrow('interrupted')
    const { code, state } = runIn(sandbox, { kind: 'resume', id: ID }, { github: { fake: github, remote: sandbox.remote } }, 1)
    expect(code).toBe(0)
    expect(state.steps['land:lane/a:merged']).toMatchObject({ kind: 'merged', pr: 11 })
    expect(github.merges).toHaveLength(2)
    expect(state.outcome).toEqual({ kind: 'landed', commit: sandbox.trunk() })
  })
})

describe('the landing\'s options and messages', () => {
  it('takes a message directory, lands nothing directly, and refuses --no-land beside it', () => {
    expect(parseOptions(['--lanes=lane/a', '--land-prs', 'msgs'])).toEqual({ kind: 'start', lanes: ['lane/a'], trunk: 'main', remote: 'origin', land: false, plan: false, prs: { messages: 'msgs' } })
    expect(() => parseOptions(['--lanes=lane/a', '--land-prs', 'msgs', '--no-land'])).toThrow(BatchError)
    expect(() => parseOptions(['--lanes=lane/a', '--land-prs='])).toThrow('--land-prs takes the directory')
    expect(() => parseOptions(['--resume', ID, '--land-prs', 'msgs'])).toThrow('give it alone')
  })

  it('reads a subject and a body, and names the branch without its remote', () => {
    expect(squashMessage('feat: x (#1)\r\n\r\nBody\nmore\n')).toEqual({ subject: 'feat: x (#1)', body: 'Body\nmore' })
    expect(squashMessage('feat: x')).toEqual({ subject: 'feat: x', body: '' })
    expect(squashMessage('\nbody')).toBeUndefined()
    expect(branchOf('origin/fix/x', 'origin')).toBe('fix/x')
    expect(branchOf('fix/x', 'origin')).toBe('fix/x')
  })
})
