import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Finished } from '../src/harness/processes.ts'
import { createInterrupt, Interrupted } from '../src/interrupt.ts'
import { REPLAYS_ID_PREFIX, replayEntries, replaysDriver, ReplaysStepError, runReplays, scenarioFolders, STALE_RUNTIME_ID, stampStaleness, type ReplaysDriver } from '../src/replays.ts'

let repository: string

beforeEach(() => {
  repository = mkdtempSync(join(tmpdir(), 'delorun-shake-replays-spec-'))
  for (const folder of ['session/fs-same-mode', 'session/fs-same-mode-v2', 'session/image-compaction', 'sdk/persistent-tools', 'web/chat-basic']) {
    mkdirSync(join(repository, 'snapshots', folder), { recursive: true })
    writeFileSync(join(repository, 'snapshots', folder, 'snapshot.yml'), 'profile: x\n')
  }
  // A folder without a snapshot.yml is not a scenario.
  mkdirSync(join(repository, 'snapshots', 'session', 'shared'), { recursive: true })
})

afterEach(() => {
  rmSync(repository, { recursive: true, force: true })
})

/**
 * A vitest JSON report over the spec's repository.
 * @param files - each file's path under the repository, status, message and tests.
 * @returns the report.
 */
function report(files: readonly { readonly path: string, readonly status: string, readonly message?: string, readonly tests: readonly { readonly name: string, readonly status: string, readonly failure?: string }[] }[]): unknown {
  return {
    numTotalTests: files.reduce((sum, file) => sum + file.tests.length, 0),
    testResults: files.map(file => ({
      name: join(repository, file.path),
      status: file.status,
      message: file.message ?? '',
      assertionResults: file.tests.map(test => ({ fullName: test.name, title: test.name, status: test.status, duration: 100, failureMessages: test.failure === undefined ? [] : [test.failure] })),
    })),
  }
}

const HEADLESS = 'snapshots/session/headless.snapshot.ts'

describe('the replays\' report entries', () => {
  it('lists the scenario folders under snapshots/ by adapter', () => {
    const folders = scenarioFolders(repository)
    expect([...folders.keys()].sort()).toEqual(['snapshots/sdk', 'snapshots/session', 'snapshots/web'])
    expect([...folders.get('snapshots/session') ?? []].sort()).toEqual(['fs-same-mode', 'fs-same-mode-v2', 'image-compaction'])
  })

  it('makes one entry per scenario folder its tests name, the longest name winning, and one per file for the rest', () => {
    const entries = replayEntries(report([{
      path: HEADLESS,
      status: 'failed',
      tests: [
        { name: 'snapshot: fs-same-mode matches the expected outputs', status: 'passed' },
        { name: 'snapshot: fs-same-mode-v2 matches the expected outputs', status: 'failed', failure: 'AssertionError: expected 1 to be 2' },
        { name: 'headless recorded-session snapshots keeps fs-same-mode-v2 pinned', status: 'passed' },
        { name: 'headless recorded-session snapshots bootstraps only live recordings', status: 'passed' },
        { name: 'snapshot: image-compaction matches the expected outputs', status: 'skipped' },
      ],
    }]), repository, scenarioFolders(repository))
    expect(entries.outcomes.map(outcome => [outcome.id, outcome.outcome])).toEqual([
      ['replays:session/fs-same-mode', 'passed'],
      ['replays:session/fs-same-mode-v2', 'failed'],
      [`replays:${HEADLESS}`, 'passed'],
    ])
    expect(entries.outcomes[1]?.failure).toEqual({ step: 'snapshot: fs-same-mode-v2 matches the expected outputs', message: 'AssertionError: expected 1 to be 2' })
    expect(entries.outcomes[0]).toMatchObject({ title: 'recorded-session replay of session/fs-same-mode', pending: [], prompts: { declared: 0, met: 0 }, milliseconds: 100 })
    // vitest counts a skipped test neither passed nor failed, so an entry with only skipped tests is left out.
    expect(entries.skipped).toEqual(['replays:session/image-compaction'])
  })

  it('fails a file that failed before its tests ran, under the file, and reads a test outside the snapshots by its file', () => {
    const entries = replayEntries(report([
      { path: 'snapshots/acp/acp.snapshot.ts', status: 'failed', message: 'Error: Cannot find module system.node', tests: [] },
      { path: 'scripts/session-snapshot-corpus.corpus.ts', status: 'passed', tests: [{ name: 'keeps every recorded session owned', status: 'passed' }] },
    ]), repository, scenarioFolders(repository))
    expect(entries.outcomes.map(outcome => [outcome.id, outcome.outcome, outcome.failure?.message])).toEqual([
      ['replays:scripts/session-snapshot-corpus.corpus.ts', 'passed', undefined],
      ['replays:snapshots/acp/acp.snapshot.ts', 'failed', 'Error: Cannot find module system.node'],
    ])
  })

  it('refuses a document that is not a vitest JSON report', () => {
    expect(() => replayEntries({ checks: [] }, repository, scenarioFolders(repository))).toThrow(/no testResults/u)
  })
})

/**
 * A finished command.
 * @param code - its exit code.
 * @param text - what it printed.
 * @returns it.
 */
function finished(code: number, text = ''): Finished {
  return { code, signal: null, startedAt: 0, firstOutputAt: undefined, endedAt: 0, lines: text === '' ? [] : [{ at: 0, stream: 'stderr', text }], timedOut: false }
}

/** A runtime built at HEAD. */
const fresh = (): undefined => undefined

describe('running the replays', () => {
  it('refuses a runtime built from another commit, or with no stamp, with one failed entry and runs nothing', async () => {
    const calls: string[] = []
    const stale: ReplaysDriver = {
      staleRuntime: () => stampStaleness('b'.repeat(40), 'a'.repeat(40)),
      run(command, args) {
        calls.push([command, ...args].join(' '))
        return Promise.resolve(finished(0))
      },
    }
    const lines: string[] = []
    const entries = await runReplays(repository, createInterrupt(), line => { lines.push(line) }, stale)
    expect(calls).toEqual([])
    expect(entries).toEqual({
      outcomes: [expect.objectContaining({
        id: STALE_RUNTIME_ID,
        outcome: 'failed',
        failure: { step: 'check the runtime build', message: `the runtime build is older than the tree (the build stamp names ${'a'.repeat(40)}, not HEAD ${'b'.repeat(40)}): run \`pnpm run build:artifacts\` first` },
      })],
      skipped: [],
    })
    expect(lines).toEqual([`replays: refused, ${entries.outcomes[0]?.failure?.message ?? ''}`])
    // The entry is one of the group's, so `--set` given its id runs the group again.
    expect(STALE_RUNTIME_ID.startsWith(REPLAYS_ID_PREFIX)).toBe(true)
  })

  it('calls a runtime stale when there is no stamp, when it names another commit, or when HEAD cannot be read', () => {
    expect(stampStaleness('c'.repeat(40), 'c'.repeat(40))).toBeUndefined()
    expect(stampStaleness('c'.repeat(40), undefined)).toMatch(/^no build stamp/u)
    expect(stampStaleness('c'.repeat(40), 'd'.repeat(40))).toBe(`the build stamp names ${'d'.repeat(40)}, not HEAD ${'c'.repeat(40)}`)
    expect(stampStaleness(undefined, 'c'.repeat(40))).toMatch(/^HEAD could not be read/u)
  })

  it('reads the real stamp: a repository with no stamp is stale', () => {
    expect(replaysDriver(repository).staleRuntime()).toMatch(/^no build stamp/u)
  })

  it('builds the native addon, then runs test:snapshot as it runs today with a JSON reporter beside the default one', async () => {
    const calls: string[] = []
    const driver: ReplaysDriver = {
      staleRuntime: fresh,
      run(command, args) {
        calls.push([command, ...args].join(' '))
        const out = args.find(arg => arg.startsWith('--outputFile.json='))?.slice('--outputFile.json='.length)
        if (out !== undefined) writeFileSync(out, JSON.stringify(report([{ path: HEADLESS, status: 'failed', tests: [{ name: 'snapshot: fs-same-mode matches the expected outputs', status: 'failed', failure: 'boom' }] }])))
        return Promise.resolve(finished(out === undefined ? 0 : 1))
      },
    }
    const lines: string[] = []
    const entries = await runReplays(repository, createInterrupt(), line => { lines.push(line) }, driver)
    expect(calls).toEqual([
      'pnpm run --silent build:native-system',
      expect.stringMatching(/^pnpm run --silent test:snapshot --reporter=default --reporter=json --outputFile\.json=\S+replays\.json$/u),
    ])
    // A failing replay is an entry that failed, not a harness error.
    expect(entries.outcomes.map(outcome => [outcome.id, outcome.outcome])).toEqual([['replays:session/fs-same-mode', 'failed']])
    expect(lines.at(-1)).toBe('replays: 0 passed, 1 failed, 0 skipped')
  })

  it('stops at a native build that fails, and at replays that end without a report, naming the step', async () => {
    const failingBuild: ReplaysDriver = { staleRuntime: fresh, run: () => Promise.resolve(finished(1, 'cc: not found')) }
    await expect(runReplays(repository, createInterrupt(), () => {}, failingBuild)).rejects.toThrow(ReplaysStepError)
    await expect(runReplays(repository, createInterrupt(), () => {}, failingBuild)).rejects.toMatchObject({ step: 'build the native addon', message: expect.stringContaining('cc: not found') as string })
    const noReport: ReplaysDriver = { staleRuntime: fresh, run: (_command, args) => Promise.resolve(finished(args.includes('test:snapshot') ? 1 : 0, 'Error: config')) }
    await expect(runReplays(repository, createInterrupt(), () => {}, noReport)).rejects.toMatchObject({ step: 'run the recorded-session replays', message: expect.stringContaining('exited 1 without a report') as string })
  })

  it('passes an interrupt on', async () => {
    const interrupt = createInterrupt()
    const driver: ReplaysDriver = { staleRuntime: fresh, run: (_command, _args, _timeout, given) => { given.trigger('SIGINT'); return given.guard(new Promise<Finished>(() => {})) } }
    await expect(runReplays(repository, interrupt, () => {}, driver)).rejects.toThrow(Interrupted)
  })
})
