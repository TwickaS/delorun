import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createInterrupt, type Interrupt } from '../src/interrupt.ts'
import { REPORT_SCHEMA, type ScenarioOutcome, type ShakeReport } from '../src/report.ts'
import { faultPatches, readResults } from '../src/faults/command.ts'
import { summarise, summaryText, type BaselineLine, type FaultLine } from '../src/faults/results.ts'
import { runFaults, type FaultRunConfig, type FaultSteps } from '../src/faults/runner.ts'

/** The toy scenarios: `p` runs in pr and nightly and fails on a bug in app.txt; `n` runs in nightly only and fails on a break in other.txt. */
const LISTING = [{ id: 'p', sets: ['pr', 'nightly'] }, { id: 'n', sets: ['nightly'] }]

let root: string
let repository: string
let env: NodeJS.ProcessEnv
let base: string

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, env, encoding: 'utf8', timeout: 30_000 }).trim()
}

/**
 * A patch made in the fixture repository: change the files, take the diff, put them back.
 * @param name - the patch's file name.
 * @param files - the files and their new text.
 * @returns nothing.
 */
function writePatch(name: string, files: Record<string, string>): void {
  for (const [file, text] of Object.entries(files)) writeFileSync(join(repository, file), text)
  writeFileSync(join(root, 'faults', name), `${git(repository, ['diff'])}\n`)
  git(repository, ['checkout', '--', '.'])
}

/** Fake steps that read the worktree's files instead of building and installing. */
function toySteps(calls: string[], onShake?: () => void): FaultSteps {
  const read = (worktree: string, file: string): string => readFileSync(join(worktree, file), 'utf8')
  return {
    async prepare(worktree) { calls.push(`prepare ${String(existsSync(join(worktree, 'app.txt')))}`) },
    async install() { calls.push('install'); return { ok: true } },
    async checks(worktree, _base, only) {
      calls.push(only === undefined ? 'checks' : `checks only ${only.join(',')}`)
      const typed = read(worktree, 'types.txt').includes('wrong')
      const tests = read(worktree, 'tests.txt')
      // A flaky failure fails the first run only.
      const tested = tests.includes('caught') || (tests.includes('flaky') && only === undefined)
      const failed = [
        ...typed ? [{ check: 'typecheck:toy', reason: 'a type error', excerpt: null }] : [],
        ...tested ? [{ check: 'tests:toy', reason: '1 failed', excerpt: 'FAIL toy.spec.ts' }] : [],
      ]
      return { tier: 'lane', code: failed.length === 0 ? 0 : 1, failed, declined: [] }
    },
    async build() { calls.push('build'); return { ok: true } },
    async list() { calls.push('list'); return LISTING },
    async shake(worktree, selection, reportPath) {
      calls.push(`shake ${selection.join(',')}`)
      onShake?.()
      const ids = LISTING.filter(scenario => selection.some(chosen => chosen === scenario.id || scenario.sets.includes(chosen))).map(scenario => scenario.id)
      const outcome = (id: string): ScenarioOutcome => {
        const broken = id === 'p' ? read(worktree, 'app.txt').includes('bug') : read(worktree, 'other.txt').includes('broken')
        return { id, title: id, outcome: broken ? 'failed' : 'passed', ...broken ? { failure: { step: `${id} step`, message: `${id} failed` } } : {}, pending: [], prompts: { declared: 0, met: 0 }, model: { turnRequests: 0, unscripted: 0 }, milliseconds: 1 }
      }
      const report: ShakeReport = { schema: REPORT_SCHEMA, commit: git(worktree, ['rev-parse', 'HEAD']), startedAt: new Date().toISOString(), sets: [...selection], status: 'completed', warnings: [], scenarios: ids.map(outcome) }
      writeFileSync(reportPath, JSON.stringify(report))
      return { report }
    },
  }
}

function config(extra: Partial<FaultRunConfig> = {}): FaultRunConfig {
  return {
    repository, base, patches: faultPatches(join(root, 'faults')), scratch: join(root, 'scratch'), out: join(root, 'results', 'faults.jsonl'),
    sets: ['pr', 'nightly'], allSets: false, firstCatch: true, model: 'Toy Model via a spec', resume: false, keep: false, env, ...extra,
  }
}

const quiet = (interrupt: Interrupt = createInterrupt()): { log: (text: string) => void, interrupt: Interrupt } => ({ log: () => {}, interrupt })

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'delorun-shake-faults-spec-'))
  repository = join(root, 'repository')
  mkdirSync(repository)
  mkdirSync(join(root, 'faults'))
  writeFileSync(join(root, 'gitconfig'), '')
  // The fixture repository has no hooks, and the person's git configuration stays out of it.
  env = { ...process.env, GIT_CONFIG_GLOBAL: join(root, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'Spec', GIT_AUTHOR_EMAIL: 'spec@example.invalid', GIT_COMMITTER_NAME: 'Spec', GIT_COMMITTER_EMAIL: 'spec@example.invalid' }
  git(repository, ['init', '--quiet', '--initial-branch=main'])
  writeFileSync(join(repository, 'app.txt'), 'ok\n')
  writeFileSync(join(repository, 'other.txt'), 'fine\n')
  writeFileSync(join(repository, 'types.txt'), 'right\n')
  writeFileSync(join(repository, 'tests.txt'), 'fine\n')
  git(repository, ['add', '.'])
  git(repository, ['commit', '--quiet', '-m', 'base'])
  base = git(repository, ['rev-parse', 'HEAD'])
  writePatch('01-caught.patch', { 'app.txt': 'bug\n' })
  writeFileSync(join(root, 'faults', '02-rejected.patch'), 'diff --git a/missing.txt b/missing.txt\n--- a/missing.txt\n+++ b/missing.txt\n@@ -1 +1 @@\n-was\n+is\n')
  writePatch('03-nightly.patch', { 'other.txt': 'broken\n' })
  writePatch('04-typed.patch', { 'types.txt': 'wrong\n' })
  writeFileSync(join(root, 'faults', 'notes.md'), 'not a patch\n')
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

/**
 * Write a patch into a folder of its own, for a round of that one fault.
 * @param name - the patch's file name.
 * @param files - the files and their new text.
 * @returns the patch's path.
 */
function lonePatch(name: string, files: Record<string, string>): string {
  const folder = join(root, `lone-${name}`)
  mkdirSync(folder)
  for (const [file, text] of Object.entries(files)) writeFileSync(join(repository, file), text)
  writeFileSync(join(folder, name), `${git(repository, ['diff'])}\n`)
  git(repository, ['checkout', '--', '.'])
  return join(folder, name)
}

describe('the planted-fault runner', () => {
  it('plants each fault in a throwaway worktree of the base and records what caught it, one line per fault', async () => {
    const calls: string[] = []
    const result = await runFaults(config(), toySteps(calls), quiet())
    expect(result.interrupted).toBe(false)
    const lines = readResults(join(root, 'results', 'faults.jsonl')) as FaultLine[]
    expect(lines).toEqual(result.lines)
    expect(lines.map(line => line.id)).toEqual(['01-caught', '02-rejected', '03-nightly', '04-typed'])

    // Caught by pr, and confirmed by running the failed scenario again; nightly does not run.
    const [caught, rejected, nightly, typed] = lines
    expect(caught?.rejected).toBeUndefined()
    expect(caught?.base).toBe(base)
    expect(caught?.sets).toEqual([{ set: 'pr', selection: ['pr'], status: 'caught', failures: [{ scenario: 'p', step: 'p step', message: 'p failed' }], milliseconds: expect.any(Number) as number, confirmed: true }])
    // The fault's commit carries the trailers the commit standard asks for, and only the fault.
    const commit = caught?.commit ?? ''
    expect(git(repository, ['show', '-s', '--format=%B', commit])).toMatch(/^test\(shake\): plant the fault 01-caught\n[\s\S]*Changelog: none \(a planted fault, never pushed\)\nSigned-off-by: Spec <spec@example\.invalid>\nModel: Toy Model via a spec$/u)
    expect(git(repository, ['diff', '--name-only', base, commit])).toBe('app.txt')

    // A patch that does not apply is refused before anything runs.
    expect(rejected?.rejected?.at).toBe('apply')
    expect(rejected?.sets).toEqual([])
    expect(rejected?.commit).toBeUndefined()

    // pr misses it; nightly runs only the scenario pr did not, and catches it.
    expect(nightly?.sets.map(run => [run.set, run.selection, run.status, run.confirmed])).toEqual([['pr', ['pr'], 'missed', undefined], ['nightly', ['n'], 'caught', true]])

    // A fault the typecheck catches proves nothing about the shake test: refused, and no set runs.
    expect(typed?.rejected).toEqual({ at: 'typecheck', detail: 'typecheck:toy' })
    expect(typed?.sets).toEqual([])

    // Each fault started from the base: the first fault's bug was gone when the third ran.
    expect(calls).toEqual([
      'prepare true',
      'checks', 'build', 'shake pr', 'shake p',
      'checks', 'build', 'shake pr', 'list', 'shake n', 'shake n',
      'checks',
    ])
    expect(summarise(lines)).toMatchObject({ faults: 4, rejected: 2, caughtByPr: 1, caughtByChecks: 0, landed: 1, landedCaughtByNightly: 1, landedIds: ['03-nightly'] })
    // The worktree is gone.
    expect(git(repository, ['worktree', 'list', '--porcelain']).split('\n').filter(line => line.startsWith('worktree '))).toHaveLength(1)
  })

  it('leaves out the faults the result file already has with --resume', async () => {
    await runFaults(config({ patches: faultPatches(join(root, 'faults')).slice(0, 2) }), toySteps([]), quiet())
    const calls: string[] = []
    const result = await runFaults(config({ resume: true }), toySteps(calls), quiet())
    expect(result.lines.map(line => line.kind === 'fault' ? line.id : '')).toEqual(['03-nightly', '04-typed'])
    expect(readResults(join(root, 'results', 'faults.jsonl'))).toHaveLength(4)
  })

  it('runs the unplanted base the number of times asked, every scenario once a round', async () => {
    const calls: string[] = []
    const result = await runFaults(config({ patches: [], baseline: 2, out: join(root, 'results', 'baseline.jsonl') }), toySteps(calls), quiet())
    const lines = result.lines as BaselineLine[]
    expect(lines.map(line => [line.kind, line.round, line.base])).toEqual([['baseline', 1, base], ['baseline', 2, base]])
    expect(lines[0]?.sets.map(run => [run.set, run.selection, run.status])).toEqual([['pr', ['pr'], 'missed'], ['nightly', ['n'], 'missed']])
    expect(calls).toEqual(['prepare true', 'build', 'shake pr', 'list', 'shake n', 'shake pr', 'list', 'shake n'])
  })

  it('writes no line for the fault in flight when interrupted, and removes the worktree', async () => {
    const interrupt = createInterrupt()
    const result = await runFaults(config(), toySteps([], () => { interrupt.trigger('SIGINT') }), quiet(interrupt))
    expect(result).toEqual({ lines: [], interrupted: true })
    expect(existsSync(join(root, 'results', 'faults.jsonl'))).toBe(false)
    expect(existsSync(join(root, 'scratch', 'worktree'))).toBe(false)
  })

  it('stops at the first catch: a fault the checks catch, and catch again on their own, runs no build and no set', async () => {
    const calls: string[] = []
    const result = await runFaults(config({ patches: [lonePatch('05-checked.patch', { 'tests.txt': 'caught\n' })] }), toySteps(calls), quiet())
    const [checked] = result.lines as FaultLine[]
    expect(checked?.stoppedAtChecks).toBe(true)
    expect(checked?.checks?.confirmed).toBe(true)
    expect(checked?.checks?.failed).toEqual([{ check: 'tests:toy', reason: '1 failed', excerpt: 'FAIL toy.spec.ts' }])
    expect(checked?.sets).toEqual([])
    expect(calls).toEqual(['prepare true', 'checks', 'checks only tests:toy'])
    const summary = summarise(result.lines)
    expect(summary).toMatchObject({ faults: 1, caughtByChecksFirst: 1, caughtByChecks: 0, caughtByPr: 0, landed: 0, undecided: 0 })
    expect(summaryText(summary)).toContain('caught first by the lane tier\'s checks, pr not run: 1')
  })

  it('runs every layer with --every-layer, and counts a checks catch the rerun does not repeat as undecided', async () => {
    const every: string[] = []
    const all = await runFaults(config({ firstCatch: false, patches: [lonePatch('05-checked.patch', { 'tests.txt': 'caught\n' })] }), toySteps(every), quiet())
    expect(every).toEqual(['prepare true', 'checks', 'build', 'shake pr', 'list', 'shake n'])
    expect((all.lines[0] as FaultLine).stoppedAtChecks).toBeUndefined()
    expect(summarise(all.lines)).toMatchObject({ caughtByChecks: 1, caughtByChecksFirst: 0 })

    const flaky: string[] = []
    const once = await runFaults(config({ out: join(root, 'results', 'flaky.jsonl'), patches: [lonePatch('06-flaky.patch', { 'tests.txt': 'flaky\n' })] }), toySteps(flaky), quiet())
    expect((once.lines[0] as FaultLine).checks?.confirmed).toBe(false)
    expect(summarise(once.lines)).toMatchObject({ undecided: 1, caughtByChecksFirst: 0 })
  })
})
