/**
 * The tree pass record against temporary git repositories: a passing pre-push run records its pass, a repeat of the
 * same tree is covered, a commit with the same tree and other history reruns the checks that read commits, and a plan
 * the record does not cover, a dirty tree, a failing run or a changed fact leaves the checks to run. Records are shared by
 * the worktrees of a clone, and a record of one Node major never serves another.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { contentId } from '../src/checks/cache.ts'
import { selectedChecks, type Planned } from '../src/checks/plan.ts'
import { runPlan } from '../src/checks/run.ts'
import { runRangeBase } from '../src/checks/gates/index.ts'
import { commitOf, prePushBase } from '../src/run-checks.ts'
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
    const plan = [check('a', PASS), check('boundary', PASS, { history: true })]
    const facts = factsFor(root)
    expect((await runAndRecord(root, plan, facts)).recorded).toBe(true)
    git(root, ['checkout', '-q', 'main'])
    git(root, ['merge', '-q', '--ff-only', 'batch0/feature'])
    expect(lookup(root, plan, facts)).toMatchObject({ hit: true })
  })

  it('reruns the checks that read commits for a commit with the same tree and other history, and covers the rest', async () => {
    const root = makeRepo()
    const plan = [check('a', PASS), check('boundary', PASS, { history: true })]
    const facts = factsFor(root)
    expect((await runAndRecord(root, plan, facts)).recorded).toBe(true)
    git(root, ['commit', '-q', '--allow-empty', '-m', 'the same tree with other history'])
    expect(lookup(root, plan, facts)).toEqual({ hit: false, reason: 'boundary reads commits, and HEAD or the range base (origin/main) differs from the record' })
    expect(lookup(root, [check('a', PASS)], facts)).toMatchObject({ hit: true })
  })

  it('reruns the commit-reading checks when the range base moves, and covers the rest', async () => {
    const root = makeRepo()
    const plan = [check('a', PASS), check('boundary', PASS, { history: true })]
    const facts = factsFor(root)
    expect((await runAndRecord(root, plan, facts)).recorded).toBe(true)
    git(root, ['commit', '-q', '--allow-empty', '-m', 'the range base moves'])
    git(root, ['update-ref', 'refs/remotes/origin/main', 'HEAD'])
    git(root, ['reset', '-q', '--hard', 'HEAD~1'])
    expect(lookup(root, plan, facts)).toMatchObject({ hit: false, reason: expect.stringContaining('boundary reads commits') })
    expect(lookup(root, [check('a', PASS)], facts)).toMatchObject({ hit: true })
  })

  it('keys the commit-reading checks on a range base other than origin/main, and names it when they rerun', async () => {
    const root = makeRepo()
    git(root, ['tag', 'v-base'])
    const plan = [check('boundary', PASS, { history: true })]
    const facts = factsFor(root)
    expect(treeState(root, 'v-base')).toMatchObject({ rangeRef: 'v-base', rangeBase: headOf(root) })
    expect(treeState(root, 'does-not-exist')).toMatchObject({ rangeBase: null })
    expect((await runAndRecord(root, plan, facts, 'v-base')).recorded).toBe(true)
    git(root, ['commit', '-q', '--allow-empty', '-m', 'other history'])
    expect(findTreePass(treesOf(root), treeState(root, 'v-base'), plan, facts)).toEqual({ hit: false, reason: 'boundary reads commits, and HEAD or the range base (v-base) differs from the record' })
  })

  it('records a run whose origin/main moved while it ran, at the commit the run pinned when it started, and refuses it read live', () => {
    const root = makeRepo()
    const start = headOf(root)
    const plan = [check('boundary', PASS, { history: true })]
    const results = [{ id: 'boundary', outcome: 'passed' as const, seconds: 0 }]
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
    expect(lookup(root, plan, facts)).toMatchObject({ hit: false, reason: expect.stringContaining('boundary reads commits') })
  })

  it('leaves a different tree to the checks, since no record names it', async () => {
    const root = makeRepo()
    const plan = [check('a', PASS)]
    const facts = factsFor(root)
    expect((await runAndRecord(root, plan, facts)).recorded).toBe(true)
    writeFileSync(join(root, 'src', 'a.txt'), 'changed\n')
    git(root, ['commit', '-q', '-am', 'change'])
    expect(lookup(root, plan, facts)).toEqual({ hit: false })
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
    const journey = check('journey', PASS)
    const facts = factsFor(root)
    expect((await runAndRecord(root, [journey], facts)).recorded).toBe(true)
    const withBuild = [check('build:artifacts', PASS, { reason: 'needed by journey' }), { ...journey, needs: ['build:artifacts'] }]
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
    expect(lookup(root, plan, facts)).toEqual({ hit: false })
    expect(await runAndRecord(root, plan, facts)).toEqual({ recorded: false, reason: 'the working tree differed from HEAD before the run' })
  })

  it('treats a corrupt record as absent, so its checks run again', async () => {
    const root = makeRepo()
    const plan = [check('a', PASS)]
    const facts = factsFor(root)
    expect((await runAndRecord(root, plan, facts)).recorded).toBe(true)
    writeFileSync(treePassPath(treesOf(root), treeOf(root), 'v24.9.0'), '{ not json')
    expect(lookup(root, plan, facts)).toEqual({ hit: false })
  })

  it('stores records in the git common directory, so a record written in one worktree of the clone covers another worktree', async () => {
    const root = makeRepo()
    const other = join(tempDir('delorun-tree-worktrees-'), 'other')
    git(root, ['worktree', 'add', '-q', '--detach', other, 'HEAD'])
    const plan = [check('a', PASS), check('boundary', PASS, { history: true })]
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
    expect(lookup(root, plan, factsFor(root))).toEqual({ hit: false })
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
    expect(lookup(other, plan, facts)).toEqual({ hit: false })
  })

  it('is off with --no-cache, in CI, and when DELORUN_FULL_GATE=1 asks for the full gate', () => {
    expect(treePassEnabled({ noCache: false }, {})).toBe(true)
    expect(treePassEnabled({ noCache: true }, {})).toBe(false)
    expect(treePassEnabled({ noCache: false }, { CI: '1' })).toBe(false)
    expect(treePassEnabled({ noCache: false }, { DELORUN_FULL_GATE: '1' })).toBe(false)
    expect(treePassEnabled({ noCache: false }, { DELORUN_FULL_GATE: '0' })).toBe(true)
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
    const plan = [check('a', PASS), check('boundary', PASS, { history: true })]
    const facts = factsFor(root)
    expect((await runAndRecord(root, plan, facts)).recorded).toBe(true)

    git(root, ['checkout', '-q', 'main'])
    git(root, ['merge', '-q', '--ff-only', 'feature'])
    expect(prePushBase(root, `refs/heads/main ${head} refs/heads/main ${base}\n`, 'main', false, 'origin/main')).toBe(base)
    expect(lookup(root, plan, facts)).toMatchObject({ hit: true })
    expect(lookup(root, [...plan, check('extra', PASS)], facts)).toEqual({ hit: false, reason: 'the record has no extra' })
  })
})
