/**
 * The tree pass record against temporary git repositories: a passing pre-push run records its pass, a repeat of the
 * same tree is covered, a commit with the same tree and other history reruns the checks that read commits, and a plan
 * the record does not cover, a dirty tree, a failing run or a changed fact leaves the checks to run. Records are shared by
 * the worktrees of a clone, and a record of one Node major never serves another.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { contentId } from '../src/checks/cache.ts'
import { selectedChecks, type Planned } from '../src/checks/plan.ts'
import { runPlan } from '../src/checks/run.ts'
import { runRangeBase } from '../src/checks/gates/index.ts'
import { changedRange, commitOf, prePushBase, treeMissReporter } from '../src/run-checks.ts'
import { findTreePass, readTreePass, recordTreePass, treeOfRef, treePassEnabled, treePassPath, treeRecordsDir, treeState, type RunFacts, type TreePassWrite } from '../src/checks/tree-pass.ts'

const temporary: string[] = []

/**
 * A fresh temporary directory, removed after the test.
 * @param prefix - the directory name's prefix.
 * @returns the directory.
 */
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  temporary.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/**
 * The environment git runs in: the process's, without the repository variables a hook exports.
 * @returns a new environment.
 */
function gitEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')))
}

/**
 * Run git in a directory with a fixed identity and no hooks.
 * @param cwd - the directory.
 * @param args - git's arguments.
 * @returns git's standard output.
 */
function git(cwd: string, args: readonly string[]): string {
  return execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, env: gitEnv(), encoding: 'utf8', timeout: 30_000 })
}

/**
 * A repository on branch `main` with a lockfile and an ignored `node_modules`, committed once. Its `origin/main` ref names
 * that commit, as a clone has after a fetch, which the range gates compare HEAD with.
 * @returns its root.
 */
function makeRepo(): string {
  const root = tempDir('delorun-tree-repo-')
  git(root, ['init', '-q', '-b', 'main'])
  mkdirSync(join(root, 'src'))
  writeFileSync(join(root, '.gitignore'), 'node_modules/\n')
  writeFileSync(join(root, 'src', 'a.txt'), 'a\n')
  writeFileSync(join(root, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n')
  git(root, ['add', '-A'])
  git(root, ['commit', '-q', '-m', 'init'])
  git(root, ['update-ref', 'refs/remotes/origin/main', 'HEAD'])
  return root
}

/**
 * The directory of tree records a repository's worktrees share.
 * @param root - the repository.
 * @returns the directory.
 */
function treesOf(root: string): string {
  return treeRecordsDir(root)
}

/**
 * The facts a record stores and a lookup matches, with some of them replaced.
 * @param root - the repository.
 * @param overrides - the facts to replace.
 * @returns the facts.
 */
function factsFor(root: string, overrides: Partial<RunFacts> = {}): RunFacts {
  return { lockfile: contentId(root, 'pnpm-lock.yaml'), node: 'v24.9.0', pnpm: () => '11.28.5', env: {}, tier: 'agent', ...overrides }
}

/**
 * A planned check that runs a script.
 * @param id - the check's id.
 * @param script - the script `node -e` runs.
 * @param extra - fields beyond the defaults.
 * @returns the planned check.
 */
function check(id: string, script: string, extra: Partial<Planned> = {}): Planned {
  return { id, group: 'tests', title: id, cwd: '', command: [process.execPath, '-e', script], needs: [], cpus: 1, memoryBytes: 1024 ** 2, tiers: ['changed'], budget: { memoryGiB: 0.001 }, reason: 'test', ...extra }
}

const PASS = 'process.exit(0)'

/**
 * Run a plan from the repository's current state, as a pre-push run does, and record what passed.
 * @param root - the repository.
 * @param plan - the checks.
 * @param facts - the facts the record stores.
 * @param rangeRef - the range base ref the run measures.
 * @returns the recording outcome.
 */
async function runAndRecord(root: string, plan: Planned[], facts: RunFacts, rangeRef = 'origin/main'): Promise<TreePassWrite> {
  const before = treeState(root, rangeRef)
  const results = await runPlan(plan, { root, env: process.env, logDir: tempDir('delorun-tree-logs-'), cpus: 4, memoryBytes: 1024 ** 3, bail: false, report: () => undefined })
  return recordTreePass(treesOf(root), { before, after: treeState(root, rangeRef), base: treeOfRef(root, 'origin/main'), plan, results }, facts, new Date('2026-11-06T07:00:00.000Z'))
}

/**
 * The lookup a run would make now.
 * @param root - the repository.
 * @param plan - the checks the run would start.
 * @param facts - the facts the record must match.
 * @returns the lookup's outcome.
 */
function lookup(root: string, plan: Planned[], facts: RunFacts): ReturnType<typeof findTreePass> {
  return findTreePass(treesOf(root), treeState(root, 'origin/main'), plan, facts)
}

/**
 * The head commit of a repository.
 * @param root - the repository.
 * @returns the commit id.
 */
function headOf(root: string): string {
  return git(root, ['rev-parse', 'HEAD']).trim()
}

/**
 * The tree of a repository's head.
 * @param root - the repository.
 * @returns the tree id.
 */
function treeOf(root: string): string {
  return git(root, ['rev-parse', 'HEAD^{tree}']).trim()
}

describe('the tree pass record', () => {
  it('serves an agent-tier run from either tier\'s pass, and a merge-tier run only from a merge-tier pass', async () => {
    const plan = [check('a', PASS)]
    const agentRoot = makeRepo()
    await runAndRecord(agentRoot, plan, factsFor(agentRoot))
    expect(lookup(agentRoot, plan, factsFor(agentRoot))).toMatchObject({ hit: true })
    expect(lookup(agentRoot, plan, factsFor(agentRoot, { tier: 'merge' }))).toEqual({ hit: false, reason: 'the record passed the agent tier and this run needs the merge tier' })
    expect(lookup(agentRoot, plan, factsFor(agentRoot, { tier: 'lane' }))).toMatchObject({ hit: true })
    const mergeRoot = makeRepo()
    await runAndRecord(mergeRoot, plan, factsFor(mergeRoot, { tier: 'merge' }))
    expect(readTreePass(treesOf(mergeRoot), treeOf(mergeRoot), 'v24.9.0')?.tier).toBe('merge')
    expect(lookup(mergeRoot, plan, factsFor(mergeRoot, { tier: 'merge' }))).toMatchObject({ hit: true })
    expect(lookup(mergeRoot, plan, factsFor(mergeRoot))).toMatchObject({ hit: true })
  })

  it('serves neither the agent nor the merge tier from a lane-tier pass, so a lane push never lets a commit reach the trunk', async () => {
    const plan = [check('a', PASS)]
    const root = makeRepo()
    await runAndRecord(root, plan, factsFor(root, { tier: 'lane' }))
    expect(readTreePass(treesOf(root), treeOf(root), 'v24.9.0')?.tier).toBe('lane')
    expect(lookup(root, plan, factsFor(root, { tier: 'lane' }))).toMatchObject({ hit: true })
    expect(lookup(root, plan, factsFor(root))).toEqual({ hit: false, reason: 'the record passed the lane tier and this run needs the agent tier' })
    expect(lookup(root, plan, factsFor(root, { tier: 'merge' }))).toEqual({ hit: false, reason: 'the record passed the lane tier and this run needs the merge tier' })
  })

  it('reads a record written without a tier as an agent-tier pass', async () => {
    const root = makeRepo()
    const plan = [check('a', PASS)]
    await runAndRecord(root, plan, factsFor(root))
    const path = treePassPath(treesOf(root), treeOf(root), 'v24.9.0')
    const { tier, ...old } = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
    expect(tier).toBe('agent')
    writeFileSync(path, JSON.stringify(old))
    expect(readTreePass(treesOf(root), treeOf(root), 'v24.9.0')?.tier).toBe('agent')
    expect(lookup(root, plan, factsFor(root, { tier: 'merge' }))).toMatchObject({ hit: false })
  })

  it('records a passing run with its facts, leaves it under the tree through a rename, and covers a repeat of the same tree', async () => {
    const root = makeRepo()
    const plan = [check('a', PASS), check('b', PASS, { env: ['TZ'] })]
    const facts = factsFor(root, { env: { TZ: 'UTC' } })
    const written = await runAndRecord(root, plan, facts)
    expect(written.recorded).toBe(true)
    expect(readTreePass(treesOf(root), treeOf(root), 'v24.9.0')).toEqual({
      tree: treeOf(root),
      base: treeOfRef(root, 'origin/main'),
      head: headOf(root),
      rangeBase: headOf(root),
      passedAt: '2026-11-06T07:00:00.000Z',
      tier: 'agent',
      checks: ['a', 'b'],
      scopes: {},
      lockfile: contentId(root, 'pnpm-lock.yaml'),
      node: 'v24.9.0',
      pnpm: '11.28.5',
      env: { TZ: 'UTC' },
    })
    expect(readdirSync(treesOf(root))).toEqual([`${treeOf(root)}-node24.json`])
    expect(lookup(root, plan, facts)).toMatchObject({ hit: true })
  })

  it('covers a fast-forward of main to the commit that passed on its branch, whatever the branch was called', async () => {
    const root = makeRepo()
    git(root, ['checkout', '-q', '-b', 'batch0/feature'])
    writeFileSync(join(root, 'src', 'a.txt'), 'feature\n')
    git(root, ['commit', '-q', '-am', 'feature'])
    const plan = [check('a', PASS), check('gates:commits', PASS, { history: true })]
    const facts = factsFor(root)
    expect((await runAndRecord(root, plan, facts)).recorded).toBe(true)
    git(root, ['checkout', '-q', 'main'])
    git(root, ['merge', '-q', '--ff-only', 'batch0/feature'])
    expect(lookup(root, plan, facts)).toMatchObject({ hit: true })
  })

  it('reruns the checks that read commits for a commit with the same tree and other history, and covers the rest', async () => {
    const root = makeRepo()
    const plan = [check('a', PASS), check('gates:commits', PASS, { history: true })]
    const facts = factsFor(root)
    expect((await runAndRecord(root, plan, facts)).recorded).toBe(true)
    git(root, ['commit', '-q', '--allow-empty', '-m', 'the same tree with other history'])
    expect(lookup(root, plan, facts)).toEqual({ hit: false, reason: 'gates:commits reads commits, and HEAD or the range base (origin/main) differs from the record' })
    expect(lookup(root, [check('a', PASS)], facts)).toMatchObject({ hit: true })
  })

  it('reruns the commit-reading checks when the range base moves, and covers the rest', async () => {
    const root = makeRepo()
    const plan = [check('a', PASS), check('gates:commits', PASS, { history: true })]
    const facts = factsFor(root)
    expect((await runAndRecord(root, plan, facts)).recorded).toBe(true)
    git(root, ['commit', '-q', '--allow-empty', '-m', 'the range base moves'])
    git(root, ['update-ref', 'refs/remotes/origin/main', 'HEAD'])
    git(root, ['reset', '-q', '--hard', 'HEAD~1'])
    expect(lookup(root, plan, facts)).toMatchObject({ hit: false, reason: expect.stringContaining('gates:commits reads commits') })
    expect(lookup(root, [check('a', PASS)], facts)).toMatchObject({ hit: true })
  })

  it('keys the commit-reading checks on a range base other than origin/main, and names it when they rerun', async () => {
    const root = makeRepo()
    git(root, ['tag', 'v-base'])
    const plan = [check('gates:commits', PASS, { history: true })]
    const facts = factsFor(root)
    expect(treeState(root, 'v-base')).toMatchObject({ rangeRef: 'v-base', rangeBase: headOf(root) })
    expect(treeState(root, 'does-not-exist')).toMatchObject({ rangeBase: null })
    expect((await runAndRecord(root, plan, facts, 'v-base')).recorded).toBe(true)
    git(root, ['commit', '-q', '--allow-empty', '-m', 'other history'])
    expect(findTreePass(treesOf(root), treeState(root, 'v-base'), plan, facts)).toEqual({ hit: false, reason: 'gates:commits reads commits, and HEAD or the range base (v-base) differs from the record' })
  })

  it('records a run whose origin/main moved while it ran, at the commit the run pinned when it started, and refuses it read live', () => {
    const root = makeRepo()
    const start = headOf(root)
    const plan = [check('gates:commits', PASS, { history: true })]
    const results = [{ id: 'gates:commits', outcome: 'passed' as const, seconds: 0 }]
    const facts = factsFor(root)
    const pinned = runRangeBase({}, ref => commitOf(root, ref))
    expect(pinned).toBe(start)
    const before = treeState(root, pinned)
    const beforeLive = treeState(root, 'origin/main')
    // Another worktree of the clone fetches during the run, and origin/main moves to a commit HEAD does not contain.
    const fetched = git(root, ['commit-tree', `${start}^{tree}`, '-p', start, '-m', 'fetched']).trim()
    git(root, ['update-ref', 'refs/remotes/origin/main', fetched])
    const readLive = recordTreePass(treesOf(root), { before: beforeLive, after: treeState(root, 'origin/main'), base: null, plan, results }, facts, new Date())
    expect(readLive).toEqual({ recorded: false, reason: 'HEAD, the range base or the working tree changed during the run' })
    const written = recordTreePass(treesOf(root), { before, after: treeState(root, pinned), base: null, plan, results }, facts, new Date())
    expect(written).toMatchObject({ recorded: true, record: { rangeBase: start } })
    // The record covers a later run only at the same base: a push that names the pinned base, not one that reads origin/main.
    expect(findTreePass(treesOf(root), treeState(root, start), plan, facts)).toMatchObject({ hit: true })
    expect(lookup(root, plan, facts)).toMatchObject({ hit: false, reason: expect.stringContaining('gates:commits reads commits') })
  })

  it('leaves a different tree to the checks, since no record names it', async () => {
    const root = makeRepo()
    const plan = [check('a', PASS)]
    const facts = factsFor(root)
    expect((await runAndRecord(root, plan, facts)).recorded).toBe(true)
    writeFileSync(join(root, 'src', 'a.txt'), 'changed\n')
    git(root, ['commit', '-q', '-am', 'change'])
    expect(lookup(root, plan, facts)).toEqual({ hit: false, reason: 'no record names this tree for Node v24.9.0, nor for any other Node' })
  })

  it('runs the checks when the lockfile, the Node or pnpm version, or a listed environment variable differs', async () => {
    const root = makeRepo()
    const plan = [check('a', PASS, { env: ['TZ'] })]
    const facts = factsFor(root, { env: { TZ: 'UTC' } })
    expect((await runAndRecord(root, plan, facts)).recorded).toBe(true)
    expect(lookup(root, plan, factsFor(root, { env: { TZ: 'UTC' }, lockfile: 'sha256:other' }))).toEqual({ hit: false, reason: 'the lockfile changed' })
    expect(lookup(root, plan, factsFor(root, { env: { TZ: 'UTC' }, node: 'v24.10.0' }))).toEqual({ hit: false, reason: 'the Node version changed' })
    expect(lookup(root, plan, factsFor(root, { env: { TZ: 'UTC' }, pnpm: () => '11.28.6' }))).toEqual({ hit: false, reason: 'the pnpm version changed' })
    expect(lookup(root, plan, factsFor(root, { env: { TZ: 'Europe/Berlin' } }))).toEqual({ hit: false, reason: 'TZ changed' })
    expect(lookup(root, plan, facts)).toMatchObject({ hit: true })
  })

  it('runs the checks when the plan selects a check the record lacks, or a scope the record does not cover', async () => {
    const root = makeRepo()
    const facts = factsFor(root)
    expect((await runAndRecord(root, [check('a', PASS, { scope: ['delorun/apps/x/'] })], facts)).recorded).toBe(true)
    expect(lookup(root, [check('a', PASS, { scope: ['delorun/apps/x/'] }), check('b', PASS)], facts)).toEqual({ hit: false, reason: 'the record has no b' })
    expect(lookup(root, [check('a', PASS)], facts)).toEqual({ hit: false, reason: 'the record does not cover the scope of a' })
    expect(lookup(root, [check('a', PASS, { scope: ['delorun/apps/y/'] })], facts)).toEqual({ hit: false, reason: 'the record does not cover the scope of a' })
    expect(lookup(root, [check('a', PASS, { scope: ['delorun/apps/x/tests/a.spec.ts'] })], facts)).toMatchObject({ hit: true })
  })

  it('covers a plan to which a stale build stamp added a build, from a record made without it, since a build is no result about the tree', async () => {
    const root = makeRepo()
    const shake = check('shake', PASS)
    const facts = factsFor(root)
    expect((await runAndRecord(root, [shake], facts)).recorded).toBe(true)
    const withBuild = [check('build:artifacts', PASS, { reason: 'needed by shake' }), { ...shake, needs: ['build:artifacts'] }]
    expect(findTreePass(treesOf(root), treeState(root, 'origin/main'), selectedChecks(withBuild), facts)).toMatchObject({ hit: true })
    expect(lookup(root, withBuild, facts)).toEqual({ hit: false, reason: 'the record has no build:artifacts' })
  })

  it('stores nothing for a failing run, and nothing when HEAD moves while the run is under way', async () => {
    const root = makeRepo()
    const facts = factsFor(root)
    expect(await runAndRecord(root, [check('a', 'process.exit(1)')], facts)).toEqual({ recorded: false, reason: 'not every planned check passed' })
    expect(existsSync(treesOf(root))).toBe(false)
    const before = treeState(root, 'origin/main')
    git(root, ['commit', '-q', '--allow-empty', '-m', 'during the run'])
    const moved = recordTreePass(treesOf(root), { before, after: treeState(root, 'origin/main'), base: null, plan: [check('a', PASS)], results: [{ id: 'a', outcome: 'passed', seconds: 0 }] }, facts, new Date())
    expect(moved).toEqual({ recorded: false, reason: 'HEAD, the range base or the working tree changed during the run' })
    expect(existsSync(treesOf(root))).toBe(false)
  })

  it('neither reads nor writes a record while the working tree differs from HEAD', async () => {
    const root = makeRepo()
    const plan = [check('a', PASS)]
    const facts = factsFor(root)
    expect((await runAndRecord(root, plan, facts)).recorded).toBe(true)
    writeFileSync(join(root, 'scratch.txt'), 'untracked\n')
    expect(lookup(root, plan, facts)).toEqual({ hit: false, reason: 'the working tree differs from HEAD, first at "scratch.txt"' })
    expect(await runAndRecord(root, plan, facts)).toEqual({ recorded: false, reason: 'the working tree differed from HEAD before the run' })
  })

  it('names the first changed path of a dirty tree, escaped as a string literal', async () => {
    const root = makeRepo()
    const plan = [check('a', PASS)]
    const facts = factsFor(root)
    expect((await runAndRecord(root, plan, facts)).recorded).toBe(true)
    writeFileSync(join(root, 'odd "name"\n.txt'), 'untracked\n')
    expect(lookup(root, plan, facts)).toEqual({ hit: false, reason: `the working tree differs from HEAD, first at ${JSON.stringify('odd "name"\n.txt')}` })
  })

  it('treats a corrupt record as absent, so its checks run again', async () => {
    const root = makeRepo()
    const plan = [check('a', PASS)]
    const facts = factsFor(root)
    expect((await runAndRecord(root, plan, facts)).recorded).toBe(true)
    const path = treePassPath(treesOf(root), treeOf(root), 'v24.9.0')
    const good = readFileSync(path, 'utf8')
    writeFileSync(path, '{ not json')
    const unreadable = { hit: false, reason: 'the record for this tree under Node v24.9.0 cannot be read, or names another tree' }
    expect(lookup(root, plan, facts)).toEqual(unreadable)
    // A record whose own tree field names another tree is not this tree's either.
    writeFileSync(path, good.replace(treeOf(root), 'f'.repeat(40)))
    expect(lookup(root, plan, facts)).toEqual(unreadable)
  })

  it('stores records in the git common directory, so a record written in one worktree of the clone covers another worktree', async () => {
    const root = makeRepo()
    const other = join(tempDir('delorun-tree-worktrees-'), 'other')
    git(root, ['worktree', 'add', '-q', '--detach', other, 'HEAD'])
    const plan = [check('a', PASS), check('gates:commits', PASS, { history: true })]
    const facts = factsFor(root)
    expect((await runAndRecord(root, plan, facts)).recorded).toBe(true)
    expect(treeRecordsDir(other)).toBe(treeRecordsDir(root))
    expect(treeRecordsDir(root).endsWith(join('.git', 'delorun-checks', 'trees'))).toBe(true)
    expect(existsSync(join(root, 'node_modules', '.cache', 'delorun-checks', 'trees'))).toBe(false)
    expect(lookup(other, plan, facts)).toMatchObject({ hit: true })
  })

  it('does not serve a record written under another Node major, and keeps one record per major', async () => {
    const root = makeRepo()
    const plan = [check('a', PASS)]
    expect((await runAndRecord(root, plan, factsFor(root, { node: 'v26.0.0' }))).recorded).toBe(true)
    expect(lookup(root, plan, factsFor(root))).toEqual({ hit: false, reason: 'no record names this tree for Node v24.9.0; records of it exist for Node 26' })
    expect(lookup(root, plan, factsFor(root, { node: 'v26.0.0' }))).toMatchObject({ hit: true })
    expect((await runAndRecord(root, plan, factsFor(root))).recorded).toBe(true)
    expect(readdirSync(treesOf(root)).sort()).toEqual([`${treeOf(root)}-node24.json`, `${treeOf(root)}-node26.json`])
    expect(lookup(root, plan, factsFor(root, { node: 'v24.10.0' }))).toEqual({ hit: false, reason: 'the Node version changed' })
  })

  it('does not serve a record to another worktree whose tree has any changed file', async () => {
    const root = makeRepo()
    const other = join(tempDir('delorun-tree-worktrees-'), 'other')
    git(root, ['worktree', 'add', '-q', '--detach', other, 'HEAD'])
    const plan = [check('a', PASS)]
    const facts = factsFor(root)
    expect((await runAndRecord(root, plan, facts)).recorded).toBe(true)
    mkdirSync(join(other, 'src', 'nested'))
    writeFileSync(join(other, 'src', 'nested', 'b.txt'), 'b\n')
    writeFileSync(join(other, 'src', 'a.txt'), 'changed\n')
    git(other, ['add', '-A'])
    git(other, ['commit', '-q', '-m', 'change two files'])
    expect(lookup(other, plan, facts)).toEqual({ hit: false, reason: 'no record names this tree for Node v24.9.0, nor for any other Node' })
  })

  it('is off with --no-cache, in CI, and when DELORUN_FULL_GATE=1 asks for the full gate', () => {
    expect(treePassEnabled({ noCache: false }, {})).toBe(true)
    expect(treePassEnabled({ noCache: true }, {})).toBe(false)
    expect(treePassEnabled({ noCache: false }, { CI: '1' })).toBe(false)
    expect(treePassEnabled({ noCache: false }, { DELORUN_FULL_GATE: '1' })).toBe(false)
    expect(treePassEnabled({ noCache: false }, { DELORUN_FULL_GATE: '0' })).toBe(true)
  })
})

describe('the base a run measures from, read once', () => {
  it('measures a branch push from the trunk commit the run read when it started, not from a fetch that moved origin/main', () => {
    const root = makeRepo()
    const base = headOf(root)
    git(root, ['checkout', '-q', '-b', 'feature'])
    writeFileSync(join(root, 'src', 'a.txt'), 'first\n')
    git(root, ['commit', '-q', '-am', 'first'])
    const first = headOf(root)
    writeFileSync(join(root, 'src', 'a.txt'), 'second\n')
    git(root, ['commit', '-q', '-am', 'second'])
    const head = headOf(root)
    const trunkAtStart = commitOf(root, 'origin/main')!
    // Another worktree's fetch, while this run waits for slots: the branch's first commit has landed.
    git(root, ['update-ref', 'refs/remotes/origin/main', first])
    const input = `refs/heads/feature ${head} refs/heads/feature ${'0'.repeat(40)}\n`
    expect(prePushBase(root, input, 'main', false, trunkAtStart)).toBe(base)
    expect(prePushBase(root, input, 'main', false, 'origin/main')).toBe(first)
  })

  it('names the merge base it measured the changed paths from, whose tree the record keeps, not the tip of the base', () => {
    const root = makeRepo()
    const base = headOf(root)
    git(root, ['checkout', '-q', '-b', 'feature'])
    writeFileSync(join(root, 'src', 'a.txt'), 'feature\n')
    git(root, ['commit', '-q', '-am', 'feature'])
    git(root, ['checkout', '-q', 'main'])
    writeFileSync(join(root, 'src', 'b.txt'), 'main\n')
    git(root, ['add', '-A'])
    git(root, ['commit', '-q', '-m', 'main moved on'])
    git(root, ['checkout', '-q', 'feature'])
    writeFileSync(join(root, 'src', 'new.txt'), 'untracked\n')
    const range = changedRange(root, 'main')
    expect(range).toEqual({ base: 'main', from: base, tree: treeOfRef(root, base), paths: ['src/a.txt', 'src/new.txt'] })
    // Another worktree moves main while the run waits; the record still names the tree the paths were measured from.
    git(root, ['update-ref', 'refs/heads/main', headOf(root)])
    expect(range.tree).toBe(treeOfRef(root, base))
    expect(range.tree).not.toBe(treeOfRef(root, 'main'))
  })
})

describe('the main fast-forward after a branch push', () => {
  it('is covered by the record a branch push left for the same tree, measured from the merge base with origin/main', async () => {
    const root = makeRepo()
    const base = headOf(root)
    git(root, ['checkout', '-q', '-b', 'feature'])
    writeFileSync(join(root, 'src', 'a.txt'), 'first\n')
    git(root, ['commit', '-q', '-am', 'first'])
    const previousTip = headOf(root)
    writeFileSync(join(root, 'src', 'a.txt'), 'second\n')
    git(root, ['commit', '-q', '-am', 'second'])
    const head = headOf(root)
    // The branch was pushed once at `previousTip`; the gate measures from the main merge base, not that tip.
    expect(prePushBase(root, `refs/heads/feature ${head} refs/heads/feature ${previousTip}\n`, 'main', false, 'origin/main')).toBe(base)
    const plan = [check('a', PASS), check('gates:commits', PASS, { history: true })]
    const facts = factsFor(root)
    expect((await runAndRecord(root, plan, facts)).recorded).toBe(true)

    git(root, ['checkout', '-q', 'main'])
    git(root, ['merge', '-q', '--ff-only', 'feature'])
    expect(prePushBase(root, `refs/heads/main ${head} refs/heads/main ${base}\n`, 'main', false, 'origin/main')).toBe(base)
    expect(lookup(root, plan, facts)).toMatchObject({ hit: true })
    expect(lookup(root, [...plan, check('extra', PASS)], facts)).toEqual({ hit: false, reason: 'the record has no extra' })
  })
})

const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url))

/**
 * A run of `run-checks.ts --pre-push`, as the pre-push hook starts it for a new branch, of the one check `gates:secrets`
 * at the merge tier. The run is handed a malformed grant, which it reads only where it would wait for slots, and stops
 * there: whatever it prints before that refusal it says before it queues, and a run that ends without the refusal never
 * reached the queue.
 * @param root - the repository.
 * @param env - variables to add.
 * @param input - the push lines; by default one new branch `lane` at HEAD.
 * @returns the run's status and output.
 */
function prePush(root: string, env: NodeJS.ProcessEnv = {}, input = `refs/heads/lane ${headOf(root)} refs/heads/lane ${'0'.repeat(40)}\n`): { status: number | null; stdout: string; stderr: string } {
  const inherited = Object.fromEntries(Object.entries(gitEnv()).filter(([name]) => !name.startsWith('DELORUN_') && name !== 'CI'))
  const run = spawnSync(join(repoRoot, 'node_modules', '.bin', 'tsx'), [join(repoRoot, 'delorun', 'apps', 'tools', 'src', 'run-checks.ts'), '--pre-push', '--only', 'gates:secrets', '--no-scope', 'origin', 'https://example.invalid/repository.git'], {
    cwd: root,
    env: { ...inherited, DELORUN_TIER: 'merge', DELORUN_CHECKS_GRANT: 'malformed', ...env },
    input,
    encoding: 'utf8',
    timeout: 120_000,
  })
  return { status: run.status, stdout: run.stdout, stderr: run.stderr }
}

/**
 * A repository with one commit on branch `lane` past `origin/main`, as a lane has before its first push.
 * @returns its root.
 */
function laneRepo(): string {
  const root = makeRepo()
  git(root, ['checkout', '-q', '-b', 'lane'])
  writeFileSync(join(root, 'src', 'a.txt'), 'lane\n')
  git(root, ['commit', '-q', '-am', 'lane'])
  return root
}

/**
 * Record a pass of `gates:secrets` for the repository's tree, with the facts a run there computes.
 * @param root - the repository.
 * @param tier - the tier the pass is for.
 */
async function recordSecretsPass(root: string, tier: RunFacts['tier']): Promise<void> {
  const pnpm = execFileSync('pnpm', ['--version'], { cwd: root, encoding: 'utf8', timeout: 30_000 }).trim().split('\n').at(-1) ?? ''
  const facts: RunFacts = { lockfile: contentId(root, 'pnpm-lock.yaml'), node: process.version, pnpm: () => pnpm, env: {}, tier }
  expect((await runAndRecord(root, [check('gates:secrets', PASS)], facts)).recorded).toBe(true)
}

const REFUSED = 'DELORUN_CHECKS_GRANT must be <slots>:<memory bytes>:<milliseconds>[:<holder pid>], got malformed'

describe('a pre-push run and the tree record', { timeout: 120_000 }, () => {
  it('pre-push-delete-runs-nothing: a push whose every line deletes a branch runs no check and takes no slots, and says so', () => {
    const root = laneRepo()
    const deletion = (ref: string): string => `(delete) ${'0'.repeat(40)} ${ref} ${headOf(root)}\n`
    const run = prePush(root, {}, `${deletion('refs/heads/old')}${deletion('refs/heads/older')}`)
    expect(run.stdout).toContain('delorun checks: this push only deletes refs/heads/old, refs/heads/older, which changes no code; nothing to check')
    expect(`${run.stdout}${run.stderr}`).not.toContain(REFUSED)
    expect(run.status).toBe(0)
    // A deletion beside a branch it pushes still checks that branch.
    const mixed = prePush(root, {}, `${deletion('refs/heads/old')}refs/heads/lane ${headOf(root)} refs/heads/lane ${'0'.repeat(40)}\n`)
    expect(`${mixed.stdout}${mixed.stderr}`).toContain(REFUSED)
    expect(mixed.status).not.toBe(0)
  })

  it('starts nothing and takes no slots for a tree whose record covers it, and says so', async () => {
    const root = laneRepo()
    await recordSecretsPass(root, 'merge')
    const run = prePush(root)
    expect(run.stdout).toMatch(/this tree passed these checks at .*: gates:secrets; nothing ran/u)
    expect(`${run.stdout}${run.stderr}`).not.toContain(REFUSED)
    expect(run.status).toBe(0)
  })

  it('says why the record does not cover it before it would wait for slots', async () => {
    const root = laneRepo()
    await recordSecretsPass(root, 'lane')
    const run = prePush(root)
    expect(run.stdout).toContain(`the record for this tree (${treeOf(root).slice(0, 10)}) does not cover this run (the record passed the lane tier and this run needs the merge tier); the checks run`)
    expect(`${run.stdout}${run.stderr}`).toContain(REFUSED)
    expect(run.status).not.toBe(0)
  })

  it('says before it would wait for slots that no record names the tree, that the tree differs from HEAD, or that records are off', async () => {
    const fresh = laneRepo()
    const unrecorded = prePush(fresh)
    expect(unrecorded.stdout).toContain(`the record for this tree (${treeOf(fresh).slice(0, 10)}) does not cover this run (no record names this tree for Node ${process.version}, nor for any other Node); the checks run`)
    expect(`${unrecorded.stdout}${unrecorded.stderr}`).toContain(REFUSED)

    const dirty = laneRepo()
    await recordSecretsPass(dirty, 'merge')
    writeFileSync(join(dirty, 'notes.txt'), 'untracked\n')
    const untracked = prePush(dirty)
    expect(untracked.stdout).toContain(`the record for this tree (${treeOf(dirty).slice(0, 10)}) does not cover this run (the working tree differs from HEAD, first at "notes.txt"); the checks run`)
    expect(`${untracked.stdout}${untracked.stderr}`).toContain(REFUSED)

    const ci = laneRepo()
    await recordSecretsPass(ci, 'merge')
    const off = prePush(ci, { CI: '1' })
    expect(off.stdout).toContain('no tree record serves this run (CI is set); the checks run')
    expect(off.stdout).not.toContain('nothing ran')
    expect(`${off.stdout}${off.stderr}`).toContain(REFUSED)
  })

  it('says a miss once across the lookups before and after the grant, and again only when the tree or the reason changes', () => {
    const lines: string[] = []
    const report = treeMissReporter(line => { lines.push(line) })
    const tree = 'a'.repeat(40)
    report(tree, 'the lockfile changed', true)
    report(tree, 'the lockfile changed', true)
    expect(lines).toEqual([`delorun checks: the record for this tree (${'a'.repeat(10)}) does not cover this run (the lockfile changed); the checks run`])
    report(tree, 'the Node version changed', true)
    report('b'.repeat(40), 'the Node version changed', true)
    expect(lines).toHaveLength(3)
    // A silent lookup, the scoped child's first, still sets what was said, so the lookup after the grant repeats nothing.
    const child: string[] = []
    const inChild = treeMissReporter(line => { child.push(line) })
    inChild(tree, 'the lockfile changed', false)
    inChild(tree, 'the lockfile changed', true)
    expect(child).toEqual([])
    inChild(tree, undefined, true)
    expect(child).toEqual([])
  })

  it('leaves the reason to the parent in the run it re-executes inside its memory scope, so the reason is said once', async () => {
    const root = laneRepo()
    await recordSecretsPass(root, 'lane')
    const child = prePush(root, { DELORUN_CHECKS_SCOPE: '1' })
    expect(child.stdout).not.toContain('does not cover this run')
    expect(`${child.stdout}${child.stderr}`).toContain(REFUSED)
  })
})
