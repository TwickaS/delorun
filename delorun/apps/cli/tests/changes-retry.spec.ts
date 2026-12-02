/**
 * The retry of a start that left a change out: which starts may leave a change out, the words in the terminal, and the
 * background starter's second start. The profile runner and the child processes are replaced here; the whole start is
 * in `changes-left-out.integration.spec.ts`.
 */
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import { activeDirectory, ACTIVE_RECORD_SCHEMA, APPROVED_RECORD_SCHEMA, CHANGE_LOG_SCHEMA, readChangeLog, writeActiveRecord, writeApproved, writeBootRecord, writeChangeLog, type ChangeEntry, type ChangeId, type ContentVersion, type LeftOutFact } from '@delorun/changes'
import { runDirectory } from '@delorun/home'
import type { DelorunLogger } from '@delorun/logs'
import { RuntimeStoreError } from '@delorun/runtime-store'
import { bootMarkerPath, readBootMarker, recordBootExit, writeBootMarker } from '../src/changes/boot-marker.ts'
import { CHANGES_RETRY_ENV, CHANGES_STARTER_ENV, diskRefusesWrite, diskRefusesWriteNow, endedWhileLoading, failedWhileLoading, leaveOutEndedBoot, noChangeCause, retryDetached, retryEndedHandOff, retryForeground, SECOND_FAILURE_LINE, startRetry, type DetachedOutcome, type ForegroundRequest } from '../src/changes/retry.ts'
import { CliError, EXIT } from '../src/exit.ts'
import { profileDirectory } from '../src/profile.ts'

const PROFILE = 'default'
const FROM = brandString<ContentVersion>('a'.repeat(64))
const TO = brandString<ContentVersion>('b'.repeat(64))
const ID = brandString<ChangeId>('c0123456789')

let home: string
let printed: string[]
let warnings: string[]
const output = { stdout: (text: string) => void printed.push(text), stderr: (text: string) => void printed.push(text) }
const logger: DelorunLogger = { error: () => {}, warn: message => void warnings.push(message), info: () => {}, debug: () => {} }

beforeEach(() => {
  home = join(realpathSync(mkdtempSync(join(tmpdir(), 'delorun-retry-'))), '.delorun')
  mkdirSync(home, { mode: 0o700 })
  printed = []
  warnings = []
})

afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(join(home, '..'), { recursive: true, force: true })
})

/** The applied change of `plug` from {@link FROM} to {@link TO}. */
const APPLIED: ChangeEntry = { id: ID, kind: 'plugin-edit', state: 'applied', subject: { plugin: 'plug', source: '/src/plug' }, from: FROM, to: TO, summary: 'plug: changes in /src/plug', createdAt: '2026-11-10T10:00:00.000Z', decidedAt: '2026-11-10T11:00:00.000Z', decidedFrom: 'terminal' }

/**
 * A profile under Changes whose newest change is {@link APPLIED}, written without a start: `plug` is linked to its active
 * directory, approved and active at {@link TO}.
 */
async function profileWithAppliedChange(): Promise<void> {
  const profileDir = profileDirectory(home, PROFILE)
  mkdirSync(profileDir, { recursive: true })
  writeFileSync(join(profileDir, 'package.json'), `${JSON.stringify({ name: 'dsh-profile-default', dependencies: { plug: `link:${activeDirectory(home, PROFILE, 'plug')}` } })}\n`)
  await writeApproved(profileDir, { schema: APPROVED_RECORD_SCHEMA, plugins: { plug: { source: '/src/plug', version: TO, approvedAt: '2026-11-10T11:00:00.000Z' } } })
  await writeActiveRecord(home, PROFILE, { schema: ACTIVE_RECORD_SCHEMA, plugins: { plug: { version: TO, kind: 'approved' } } })
  await writeChangeLog(home, PROFILE, { schema: CHANGE_LOG_SCHEMA, entries: [APPLIED] })
}

/**
 * @param env - the start's environment.
 * @param successor - whether it is an update's successor.
 * @returns the retry part of a start of the fixture's profile.
 */
function retryOf(env: Record<string, string> = {}, successor = false): ReturnType<typeof startRetry> {
  return startRetry({ home, profile: PROFILE, env, successor, output, logger })
}

describe('which start may leave a change out', () => {
  it('a fresh start leaves out the newest change and fails with the words that name it; the second start and a successor do not', async () => {
    await profileWithAppliedChange()
    const first = retryOf()
    expect(first.role).toBe('first')
    const thrown = await first.afterFailure(new Error('SyntaxError in plug')).then(() => undefined, (error: unknown) => error)
    expect(thrown).toBeInstanceOf(CliError)
    expect(thrown).toMatchObject({ exit: EXIT.changeLeftOut, message: `Delorun did not start with your latest change to plug (${ID}): SyntaxError in plug.\nIt starts without it now; your files are unchanged.\nTo try it again: delorun changes apply ${ID}. To undo it: delorun changes undo ${ID}.` })
    expect((await readChangeLog(home, PROFILE)).entries).toEqual([expect.objectContaining({ id: ID, state: 'left-out-at-start', decidedFrom: 'start', leftOut: expect.objectContaining({ failure: 'SyntaxError in plug' }) })])
    // Nothing more is left out after that.
    await expect(first.afterFailure('again')).resolves.toBeUndefined()

    await profileWithAppliedChange()
    for (const retry of [retryOf({ [CHANGES_RETRY_ENV]: '1' }), retryOf({}, true)]) {
      expect(retry.role).not.toBe('first')
      await expect(retry.afterFailure(new Error('boom'))).resolves.toBeUndefined()
      await expect(retry.checkRows([{ id: 'plug', name: 'plug', disabled: false, state: 'failed' }])).resolves.toBeUndefined()
    }
    expect((await readChangeLog(home, PROFILE)).entries).toEqual([APPLIED])
  })

  it('refuses a booted Host in which a row of the newest change\'s plugin did not activate, and no other', async () => {
    await profileWithAppliedChange()
    const first = retryOf()
    await expect(first.checkRows([
      { id: 'plug', name: 'plug', disabled: false, state: 'failed' },
      { id: 'plug-extra', name: 'plug/extra', disabled: false, state: 'not-imported' },
      { id: 'plug-off', name: 'plug/off', disabled: true, state: 'not-imported' },
      { id: 'plugin', name: 'plugin', disabled: false, state: 'failed' },
    ])).rejects.toMatchObject({ exit: EXIT.failed, message: 'plug did not load: row plug is failed, row plug-extra is not-imported' })
    await expect(first.checkRows([{ id: 'plug', name: 'plug', disabled: false, state: 'active' }, { id: 'other', name: 'other', disabled: false, state: 'failed' }])).resolves.toBeUndefined()
  })

  it('logs a failure to read or write the records and fails as before', async () => {
    // No profile: the manifest cannot be read.
    const first = retryOf()
    await expect(first.checkRows([{ id: 'plug', name: 'plug', disabled: false, state: 'failed' }])).resolves.toBeUndefined()
    await expect(first.afterFailure(new Error('boom'))).resolves.toBeUndefined()
    expect(warnings).toEqual([
      expect.stringMatching(/^Delorun could not read which change it would leave out: .*package\.json/),
      expect.stringMatching(/^Delorun could not leave the newest change out after the start failed: /),
    ])
    expect(printed).toEqual([])
  })

  it('prints the safe-mode line only when the second start fails, and takes both markers out of this process\'s environment', () => {
    vi.stubEnv(CHANGES_RETRY_ENV, '1')
    vi.stubEnv(CHANGES_STARTER_ENV, 'detached')
    retryOf().stopped()
    expect(process.env[CHANGES_RETRY_ENV]).toBeUndefined()
    expect(process.env[CHANGES_STARTER_ENV]).toBeUndefined()
    retryOf({}, true).stopped()
    expect(printed).toEqual([])
    retryOf({ [CHANGES_RETRY_ENV]: '1' }).stopped()
    expect(printed).toEqual([`${SECOND_FAILURE_LINE}\n`])
  })
})

describe('the second start in the terminal', () => {
  const request: ForegroundRequest = { profile: PROFILE, open: true, output, env: { HOME: '/home/person' } }

  it('prints the words, escaped, and runs the second start once', async () => {
    const relaunch = vi.fn((_request: ForegroundRequest) => Promise.resolve(undefined))
    const left = new CliError(EXIT.changeLeftOut, 'Delorun did not start with your latest change to plug (c0123456789): \u001b[2Jboom.')
    expect(await retryForeground(request, () => Promise.reject(left), relaunch)).toBeUndefined()
    expect(printed).toEqual(['Delorun did not start with your latest change to plug (c0123456789): \\u001b[2Jboom.\n'])
    expect(relaunch).toHaveBeenCalledExactlyOnceWith(request)
  })

  it('returns a start\'s result, rethrows any other failure, and leaves the second start to a background starter', async () => {
    const relaunch = vi.fn((_request: ForegroundRequest) => Promise.resolve(EXIT.ok))
    expect(await retryForeground(request, () => Promise.resolve(EXIT.ok), relaunch)).toBe(EXIT.ok)
    const failed = new CliError(EXIT.failed, 'boom')
    await expect(retryForeground(request, () => Promise.reject(failed), relaunch)).rejects.toBe(failed)
    const plain = new Error('boom')
    await expect(retryForeground(request, () => Promise.reject(plain), relaunch)).rejects.toBe(plain)
    const left = new CliError(EXIT.changeLeftOut, 'left out')
    await expect(retryForeground({ ...request, env: { [CHANGES_STARTER_ENV]: 'detached' } }, () => Promise.reject(left), relaunch)).rejects.toBe(left)
    expect(relaunch).not.toHaveBeenCalled()
    expect(printed).toEqual([])
  })
})

describe('the second start in the background', () => {
  /**
   * @param outcomes - each launch's outcome, in order.
   * @returns a launch that answers them and records the variables it was given.
   */
  function launching(...outcomes: DetachedOutcome[]): { readonly launch: (variables: Readonly<Record<string, string>>) => Promise<DetachedOutcome>, readonly seen: Readonly<Record<string, string>>[] } {
    const seen: Readonly<Record<string, string>>[] = []
    return { launch: (variables) => { seen.push(variables); return Promise.resolve(outcomes[seen.length - 1]!) }, seen }
  }

  it('starts once more without the change after the home process left it out, naming it', async () => {
    await writeChangeLog(home, PROFILE, { schema: CHANGE_LOG_SCHEMA, entries: [{ ...APPLIED, state: 'left-out-at-start', decidedFrom: 'start', leftOut: { at: '2026-11-10T12:00:00.000Z', failure: 'boom' } }] })
    const { launch, seen } = launching({ kind: 'exited', code: EXIT.changeLeftOut }, { kind: 'running' })
    expect(await retryDetached({ home, profile: PROFILE, output }, launch)).toBe(EXIT.ok)
    expect(seen).toEqual([{ [CHANGES_STARTER_ENV]: 'detached' }, { [CHANGES_STARTER_ENV]: 'detached', [CHANGES_RETRY_ENV]: '1' }])
    expect(printed.join('')).toBe(`Delorun did not start with your latest change to plug (${ID}): boom.\nIt starts without it now; your files are unchanged.\nTo try it again: delorun changes apply ${ID}. To undo it: delorun changes undo ${ID}.\n`)
  })

  it('stops with the safe-mode line when the second start fails too, and does not start a third', async () => {
    const { launch, seen } = launching({ kind: 'exited', code: EXIT.changeLeftOut }, { kind: 'exited', code: EXIT.failed })
    expect(await retryDetached({ home, profile: PROFILE, output }, launch)).toBe(EXIT.failed)
    expect(seen).toHaveLength(2)
    expect(printed).toEqual([`${SECOND_FAILURE_LINE}\n`])
  })

  it('starts once when the home process runs, fails, or does not answer in time', async () => {
    for (const [outcome, exit] of [[{ kind: 'running' }, EXIT.ok], [{ kind: 'exited', code: EXIT.failed }, EXIT.failed], [{ kind: 'exited', code: null }, EXIT.failed], [{ kind: 'timeout' }, EXIT.failed]] as const) {
      const { launch, seen } = launching(outcome)
      expect(await retryDetached({ home, profile: PROFILE, output }, launch)).toBe(exit)
      expect(seen).toHaveLength(1)
    }
    expect(printed).toEqual([])
  })

  it('still starts once more when the change log cannot be read, saying so', async () => {
    mkdirSync(join(home, 'changes', 'profiles', PROFILE), { recursive: true, mode: 0o700 })
    writeFileSync(join(home, 'changes', 'profiles', PROFILE, 'log.json'), 'not json', { mode: 0o600 })
    const { launch, seen } = launching({ kind: 'exited', code: EXIT.changeLeftOut }, { kind: 'running' })
    expect(await retryDetached({ home, profile: PROFILE, output }, launch)).toBe(EXIT.ok)
    expect(seen).toHaveLength(2)
    expect(printed.join('')).toMatch(/^Delorun left a change out but could not read which: .*log\.json is not a record Delorun wrote: it is not JSON\.\n$/)
  })
})

/** A process id no process has: above Linux's and macOS's largest. */
const ENDED = 999_999_999

/**
 * Write the record of a start whose Host loads, and its exit code, as the start and its `exit` listener do.
 * @param marker - the process, its parent, when its Host began to load and the code it ended with, if any.
 * @param marker.pid - the process.
 * @param marker.parent - its parent.
 * @param marker.at - when its Host began to load.
 * @param marker.exit - the code it ended with.
 */
async function endedStart(marker: { readonly pid: number, readonly parent?: number, readonly at?: Date, readonly exit?: number }): Promise<void> {
  await writeBootMarker(home, PROFILE, { pid: marker.pid, parent: marker.parent ?? 1 }, marker.at ?? new Date())
  if (marker.exit !== undefined) recordBootExit(home, PROFILE, marker.pid, marker.exit)
}

/**
 * @param child - the process that started the start, when this process did.
 * @returns what the judgement left out, if anything.
 */
function judged(child?: Parameters<typeof leaveOutEndedBoot>[0]['child']): ReturnType<typeof leaveOutEndedBoot> {
  return leaveOutEndedBoot({ home, profile: PROFILE, warn: (what, error) => { warnings.push(`${what}: ${String(error)}`) }, child })
}

/** The failure recorded for a start that ended with code 1 while its Host loaded. */
const ENDED_FAILURE = 'Delorun ended with exit code 1 while it loaded its plugins'

describe('a start that ended while its Host loaded (#276)', () => {
  it('counts every recorded exit as a failure but a change already left out, success and signal codes included', () => {
    // Delorun's own ends record no code, so 0 and 130 in a record are a plugin's process.exit or a crash.
    expect([EXIT.ok, 1, 2, 3, 9, 130, 137].map(failedWhileLoading)).toEqual([true, true, true, true, true, true, true])
    expect(failedWhileLoading(EXIT.changeLeftOut)).toBe(false)
    expect(endedWhileLoading(1)).toBe(ENDED_FAILURE)
  })

  it('is judged by the process that started it only when the record names its child, came after it, and holds the code it saw', async () => {
    await profileWithAppliedChange()
    const since = new Date(Date.now() - 1000)
    // A record dated in the future is not judged, even naming the child with its code.
    await endedStart({ pid: 4242, parent: 4241, exit: 1, at: new Date(Date.now() + 60_000) })
    await expect(judged({ pid: 4242, since, code: 1 })).resolves.toBeUndefined()
    await endedStart({ pid: 4242, parent: 4241, exit: 1 })
    // Another process's record, one written before this child was started, and one with another code are not this child's.
    await expect(judged({ pid: 9999, since, code: 1 })).resolves.toBeUndefined()
    await expect(judged({ pid: 4242, since: new Date(Date.now() + 60_000), code: 1 })).resolves.toBeUndefined()
    await expect(judged({ pid: 4242, since, code: 3 })).resolves.toBeUndefined()
    expect((await readChangeLog(home, PROFILE)).entries).toEqual([APPLIED])
    expect(await readBootMarker(home, PROFILE)).toMatchObject({ pid: 4242, exit: 1 })
    // The signed installation that handed off is named as the record's parent.
    expect(await judged({ pid: 4241, since, code: 1 })).toMatchObject({ id: ID, state: 'left-out-at-start', decidedFrom: 'start', leftOut: { failure: ENDED_FAILURE } })
    await expect(readBootMarker(home, PROFILE)).resolves.toBeUndefined()
  })

  it('is judged by a later start only when its process no longer runs and no start booted after it', async () => {
    await profileWithAppliedChange()
    const profileDir = profileDirectory(home, PROFILE)
    // A process that runs, a record from the future, and a record older than the last recorded boot are not judged.
    await endedStart({ pid: process.pid, exit: 1 })
    await expect(judged()).resolves.toBeUndefined()
    await endedStart({ pid: ENDED, at: new Date(Date.now() + 60_000), exit: 1 })
    await expect(judged()).resolves.toBeUndefined()
    const booted = new Date(Date.now() - 30_000)
    await writeBootRecord({ home, profile: PROFILE, profileDir, rows: [], now: () => booted })
    await endedStart({ pid: ENDED, at: new Date(booted.getTime() - 30_000), exit: 1 })
    await expect(judged()).resolves.toBeUndefined()
    // Nor is a start that may still be loading, with no code.
    await endedStart({ pid: ENDED })
    await expect(judged()).resolves.toBeUndefined()
    expect((await readChangeLog(home, PROFILE)).entries).toEqual([APPLIED])
    expect(await readBootMarker(home, PROFILE)).toMatchObject({ pid: ENDED })

    // A start that left its own change out leaves nothing more out, and its record goes.
    await endedStart({ pid: ENDED, exit: EXIT.changeLeftOut })
    await expect(judged()).resolves.toBeUndefined()
    await expect(readBootMarker(home, PROFILE)).resolves.toBeUndefined()
    await endedStart({ pid: ENDED, exit: 1 })
    expect(await judged()).toMatchObject({ id: ID, state: 'left-out-at-start', leftOut: { failure: ENDED_FAILURE } })
    expect(warnings).toEqual([])
  })

  it('leaves out at most the newest change decided before a forged record, once, with the words, and no more for a second', async () => {
    await profileWithAppliedChange()
    // A change decided after the record did not run in the start it names.
    await endedStart({ pid: ENDED, at: new Date(Date.parse(APPLIED.decidedAt!) - 1000), exit: 1 })
    await expect(judged()).resolves.toBeUndefined()
    await expect(readBootMarker(home, PROFILE)).resolves.toBeUndefined()

    // A plugin writes a record of an ended start: the next start leaves the newest change out and names it.
    await endedStart({ pid: ENDED, exit: 1 })
    const first = retryOf()
    await first.afterEndedBoot()
    expect(first.role).toBe('retry')
    expect(printed.join('')).toBe(`Delorun did not start with your latest change to plug (${ID}): ${ENDED_FAILURE}.\nIt starts without it now; your files are unchanged.\nTo try it again: delorun changes apply ${ID}. To undo it: delorun changes undo ${ID}.\n`)
    // That start runs as the second start: it records no load of its own.
    await first.beforeBoot()
    await expect(readBootMarker(home, PROFILE)).resolves.toBeUndefined()

    // It writes another, at every start: nothing more is left out, since the newest decision is the change left out.
    printed.length = 0
    for (let start = 0; start < 3; start += 1) {
      await endedStart({ pid: ENDED, exit: 1 })
      const next = retryOf()
      await next.afterEndedBoot()
      expect(next.role).toBe('first')
    }
    expect(printed).toEqual([])
    expect((await readChangeLog(home, PROFILE)).entries).toEqual([expect.objectContaining({ id: ID, state: 'left-out-at-start' })])
  })

  it('records that the Host loads only in a fresh first start, and the exit code only while the record names the process', async () => {
    const listeners: Array<(code: number) => void> = []
    const first = startRetry({ home, profile: PROFILE, env: {}, successor: false, output, logger, onExit: (listener) => { listeners.push(listener) } })
    await first.beforeBoot()
    await first.beforeBoot()
    expect(listeners).toHaveLength(1)
    expect(await readBootMarker(home, PROFILE)).toEqual({ schema: 'delorun.changes-booting/1', pid: process.pid, parent: process.ppid, at: expect.any(String) })
    await first.afterBoot()
    await expect(readBootMarker(home, PROFILE)).resolves.toBeUndefined()
    // Once the start has judged its boot, an exit records nothing.
    listeners[0]!(1)
    await expect(readBootMarker(home, PROFILE)).resolves.toBeUndefined()
    await first.beforeBoot()
    listeners[0]!(1)
    expect(await readBootMarker(home, PROFILE)).toMatchObject({ pid: process.pid, exit: 1 })
    // A second code does not replace the first, and another process's exit records nothing.
    listeners[0]!(7)
    recordBootExit(home, PROFILE, process.pid + 1, 9)
    expect(await readBootMarker(home, PROFILE)).toMatchObject({ pid: process.pid, exit: 1 })

    for (const retry of [retryOf({ [CHANGES_RETRY_ENV]: '1' }), retryOf({}, true)]) {
      await first.afterBoot()
      await retry.beforeBoot()
      await expect(readBootMarker(home, PROFILE)).resolves.toBeUndefined()
    }

    // Delorun's own end (a stop, a signal it answers, a hand-over) records no code, whatever the code.
    const stopping: Array<(code: number) => void> = []
    const own = startRetry({ home, profile: PROFILE, env: {}, successor: false, output, logger, onExit: (listener) => { stopping.push(listener) } })
    await own.beforeBoot()
    own.endsItself()
    stopping[0]!(130)
    expect(await readBootMarker(home, PROFILE)).toEqual({ schema: 'delorun.changes-booting/1', pid: process.pid, parent: process.ppid, at: expect.any(String) })
  })

  it('records an exit code only into a regular file of at most 4096 bytes, never through a link', async () => {
    await writeBootMarker(home, PROFILE, { pid: process.pid, parent: process.ppid }, new Date())
    const path = bootMarkerPath(home, PROFILE)
    // A link at the record's path, to a record naming this process: the exit listener neither follows it nor throws.
    const target = join(home, 'elsewhere.json')
    writeFileSync(target, readFileSync(path, 'utf8'), { mode: 0o600 })
    rmSync(path)
    symlinkSync(target, path)
    recordBootExit(home, PROFILE, process.pid, 1)
    expect(lstatSync(path).isSymbolicLink()).toBe(true)
    expect(JSON.parse(readFileSync(target, 'utf8'))).not.toHaveProperty('exit')
    // A file larger than any record is left as it is.
    rmSync(path)
    const large = `${JSON.stringify({ schema: 'delorun.changes-booting/1', pid: process.pid, parent: process.ppid, at: new Date().toISOString() })}${' '.repeat(4096)}`
    writeFileSync(path, large, { mode: 0o600 })
    recordBootExit(home, PROFILE, process.pid, 1)
    expect(readFileSync(path, 'utf8')).toBe(large)
  })

  it('is judged by the signed installation after the composed tree\'s start, in the terminal only and once', async () => {
    await profileWithAppliedChange()
    const since = new Date(Date.now() - 1000)
    await endedStart({ pid: 4243, parent: process.pid, exit: 1 })
    const request = { home, profile: PROFILE, env: { HOME: '/home/person' }, output, runtime: () => undefined }
    for (const [env, code] of [[{ [CHANGES_RETRY_ENV]: '1' }, 1], [{ [CHANGES_STARTER_ENV]: 'detached' }, 1], [{}, EXIT.ok], [{}, 130], [{}, undefined]] as const) {
      await expect(retryEndedHandOff({ ...request, env }, code, since)).resolves.toBeUndefined()
    }
    expect(printed).toEqual([])
    expect(await retryEndedHandOff(request, 1, since)).toEqual({ HOME: '/home/person', [CHANGES_RETRY_ENV]: '1' })
    expect(printed.join('')).toContain(`Delorun did not start with your latest change to plug (${ID}): ${ENDED_FAILURE}.`)
  })
})

describe('a background start whose home process ended while its Host loaded (#276)', () => {
  const fact: LeftOutFact = { id: ID, plugin: 'plug', kind: 'plugin-edit', at: '2026-11-30T12:00:00.000Z', failure: ENDED_FAILURE }
  const words = `Delorun did not start with your latest change to plug (${ID}): ${ENDED_FAILURE}.\nIt starts without it now; your files are unchanged.\nTo try it again: delorun changes apply ${ID}. To undo it: delorun changes undo ${ID}.\n`

  it('judges an earlier start first, and then starts as the second start', async () => {
    const outcomes: DetachedOutcome[] = [{ kind: 'running' }]
    const seen: Readonly<Record<string, string>>[] = []
    const judge = vi.fn((_child?: unknown) => Promise.resolve(seen.length === 0 ? fact : undefined))
    expect(await retryDetached({ home, profile: PROFILE, output }, (variables) => { seen.push(variables); return Promise.resolve(outcomes[seen.length - 1]!) }, judge)).toBe(EXIT.ok)
    expect(judge).toHaveBeenCalledExactlyOnceWith()
    expect(seen).toEqual([{ [CHANGES_STARTER_ENV]: 'detached', [CHANGES_RETRY_ENV]: '1' }])
    expect(printed.join('')).toBe(words)
  })

  it('judges its own child after it exited, and prints the failed start\'s words only when it leaves nothing out', async () => {
    const started = { pid: 4244, since: new Date() }
    const exited: DetachedOutcome = { kind: 'exited', code: 1, report: 'delorun start: Delorun did not start.\n', started }
    const judge = vi.fn((child?: unknown) => Promise.resolve(child === undefined ? undefined : fact))
    let seen: Readonly<Record<string, string>>[] = []
    const launch = (outcomes: readonly DetachedOutcome[]) => (variables: Readonly<Record<string, string>>): Promise<DetachedOutcome> => { seen.push(variables); return Promise.resolve(outcomes[seen.length - 1]!) }
    expect(await retryDetached({ home, profile: PROFILE, output }, launch([exited, { kind: 'running' }]), judge)).toBe(EXIT.ok)
    expect(judge.mock.calls).toEqual([[], [{ ...started, code: 1 }]])
    expect(seen).toEqual([{ [CHANGES_STARTER_ENV]: 'detached' }, { [CHANGES_STARTER_ENV]: 'detached', [CHANGES_RETRY_ENV]: '1' }])
    expect(printed.join('')).toBe(words)

    // The second start fails too: its words, then the safe-mode line.
    printed.length = 0
    seen = []
    expect(await retryDetached({ home, profile: PROFILE, output }, launch([exited, exited]), judge)).toBe(EXIT.failed)
    expect(printed.join('')).toBe(`${words}delorun start: Delorun did not start.\n${SECOND_FAILURE_LINE}\n`)

    // Nothing to leave out: the failed start's words, and no second start.
    printed.length = 0
    seen = []
    expect(await retryDetached({ home, profile: PROFILE, output }, launch([exited]), () => Promise.resolve(undefined))).toBe(EXIT.failed)
    expect(seen).toHaveLength(1)
    expect(printed).toEqual(['delorun start: Delorun did not start.\n'])
  })
})

/** What upstream's runner throws for a required plugin whose own listen found its port taken. */
const TAKEN_PORT = 'dsh: startup failed: 2 required plugins did not activate Failed plugins (1): webserver (required) Package: @deepseek-ai/dsh-host-webserver Error: listen EADDRINUSE: address already in use 127.0.0.1:20201'

/** What upstream's runner throws for a required plugin whose write found the disk full. */
const FULL_DISK = 'dsh: startup failed: 1 required plugin did not activate Failed plugins (1): store (required) Error: ENOSPC: no space left on device, write'

/** The codes a probe write must fail with for a full or over-quota disk. */
const NO_ROOM = new Set(['ENOSPC', 'EDQUOT'])

describe('a failure no change causes (#266)', () => {
  it('names a full, over-quota or read-only disk, each to be proved by a probe write, and the runtime store\'s refusal', () => {
    expect(noChangeCause(new Error(FULL_DISK))).toEqual({ why: 'a disk Delorun writes to is full', probe: NO_ROOM })
    expect(noChangeCause(Object.assign(new Error('the write failed'), { code: 'ENOSPC' }))).toEqual({ why: 'a disk Delorun writes to is full', probe: NO_ROOM })
    expect(noChangeCause(new Error('the boot failed', { cause: Object.assign(new Error('x'), { code: 'EDQUOT' }) }))).toEqual({ why: 'this user\'s disk quota is used up', probe: NO_ROOM })
    expect(noChangeCause(new AggregateError([new Error('boom'), new Error('EROFS: read-only file system, open \'/h/x\'')], 'two failures'))).toEqual({ why: 'a disk Delorun writes to is read-only', probe: new Set(['EROFS']) })
    expect(noChangeCause(new RuntimeStoreError('RUNTIME_CHANGED', '/h/runtimes/1.0.0', 'app/x.js differs from the signed list', []))).toEqual({ why: 'the installed release failed its check' })
    const busy = new RuntimeStoreError('STORE_BUSY', '/h/runtimes', 'another process holds the store', [])
    expect(noChangeCause(busy)).toEqual({ why: `the runtime store refused the start: ${busy.message}` })
  })

  it('counts a taken port and any other failure as one a change may cause', () => {
    for (const error of [new Error(TAKEN_PORT), Object.assign(new Error('listen'), { code: 'EADDRINUSE' }), new Error('SyntaxError: Unexpected token in plug'), 'boom', undefined, null, Object.assign(new Error('x'), { code: 'ENOENT' })]) {
      expect(noChangeCause(error)).toBeUndefined()
    }
  })

  it('reads each value once and at most 64 of them, and a field that throws as no cause', () => {
    const cyclic = new Error('outer')
    Object.defineProperty(cyclic, 'cause', { value: cyclic })
    expect(noChangeCause(cyclic)).toBeUndefined()
    const fanned = new AggregateError([], 'self')
    Object.defineProperty(fanned, 'errors', { value: Array.from({ length: 1000 }, () => fanned) })
    expect(noChangeCause(fanned)).toBeUndefined()
    let deep: Error = Object.assign(new Error('the write failed'), { code: 'ENOSPC' })
    for (let depth = 0; depth < 100; depth += 1) deep = new Error('wrapped', { cause: deep })
    expect(noChangeCause(deep)).toBeUndefined()
    const throwing = new Error('a getter')
    Object.defineProperty(throwing, 'cause', { get: () => { throw new Error('no cause') } })
    Object.defineProperty(throwing, 'code', { get: () => { throw new Error('no code') } })
    expect(noChangeCause(throwing)).toBeUndefined()
  })

  it('keeps the change for a disk cause a probe write confirms, naming it and the command that leaves it out', async () => {
    await profileWithAppliedChange()
    const probes: ReadonlySet<string>[] = []
    const kept = startRetry({ home, profile: PROFILE, env: {}, successor: false, output, logger, diskRefuses: async (codes) => { probes.push(codes); return Promise.resolve(true) } })
    await expect(kept.afterFailure(new Error(FULL_DISK))).resolves.toBeUndefined()
    expect(probes).toEqual([NO_ROOM])
    expect((await readChangeLog(home, PROFILE)).entries).toEqual([APPLIED])
    const line = `Delorun kept your latest change to plug (${ID}), since a disk Delorun writes to is full, which no change causes. If the change is the cause, leave it out: delorun changes undo ${ID}.`
    // In the log as well, where a start in the background reads it.
    expect(warnings).toEqual([line])
    expect(printed).toEqual([`${line}\n`])
  })

  it('leaves the change out when the probe write succeeds, and for a taken port the start checked before its Host loaded', async () => {
    await profileWithAppliedChange()
    const passes = startRetry({ home, profile: PROFILE, env: {}, successor: false, output, logger, diskRefuses: async () => Promise.resolve(false) })
    await expect(passes.afterFailure(new Error(FULL_DISK))).rejects.toMatchObject({ exit: EXIT.changeLeftOut })
    await profileWithAppliedChange()
    await expect(retryOf().afterFailure(new Error(TAKEN_PORT))).rejects.toMatchObject({ exit: EXIT.changeLeftOut })
  })

  it('leaves the change out for a refusal of its own plugin\'s row, whatever its row ids say', async () => {
    await profileWithAppliedChange()
    const retry = startRetry({ home, profile: PROFILE, env: {}, successor: false, output, logger, diskRefuses: async () => Promise.resolve(true) })
    const refusal = await retry.checkRows([{ id: 'ENOSPC: no space left on device', name: 'plug/listen EADDRINUSE', disabled: false, state: 'failed' }]).then(() => undefined, (error: unknown) => error)
    expect(refusal).toBeInstanceOf(CliError)
    await expect(retry.afterFailure(refusal)).rejects.toMatchObject({ exit: EXIT.changeLeftOut })
  })

  it('writes and removes a probe file in the profile\'s run folder, and names only the codes asked for', async () => {
    const run = runDirectory(home, PROFILE)
    mkdirSync(run, { recursive: true, mode: 0o700 })
    await expect(diskRefusesWrite(home, PROFILE, NO_ROOM)).resolves.toBe(false)
    expect(diskRefusesWriteNow(home, PROFILE, NO_ROOM)).toBe(false)
    expect(readdirSync(run)).toEqual([])
    chmodSync(run, 0o500)
    try {
      await expect(diskRefusesWrite(home, PROFILE, NO_ROOM)).resolves.toBe(false)
      await expect(diskRefusesWrite(home, PROFILE, new Set(['EACCES']))).resolves.toBe(true)
      // The same probe without awaiting, as a process inside its exit event writes it.
      expect(diskRefusesWriteNow(home, PROFILE, NO_ROOM)).toBe(false)
      expect(diskRefusesWriteNow(home, PROFILE, new Set(['EACCES']))).toBe(true)
    } finally {
      chmodSync(run, 0o700)
    }
    expect(readdirSync(run)).toEqual([])
  })
})

describe('a start the last-resort handler ended while its Host loaded (#266 with #276)', () => {
  /**
   * Run a fresh first start's exit listener for a process the last-resort handler ends while its Host loads.
   * @param error - the failure the handler ends the process for, or nothing when it reported none.
   * @param refuses - what the probe write finds.
   * @returns the code the record holds, and how many probe writes ran.
   */
  async function endedBy(error: { readonly error: unknown } | undefined, refuses: boolean): Promise<{ readonly exit: number | undefined, readonly probes: number }> {
    const listeners: Array<(code: number) => void> = []
    let probes = 0
    const retry = startRetry({
      home, profile: PROFILE, env: {}, successor: false, output, logger, onExit: (listener) => { listeners.push(listener) },
      fatal: () => error, diskRefusesNow: () => { probes += 1; return refuses },
    })
    await retry.beforeBoot()
    listeners[0]!(1)
    return { exit: (await readBootMarker(home, PROFILE))?.exit, probes }
  }

  it('records no code for a disk the probe write finds full, over quota or read-only, or the runtime store\'s refusal', async () => {
    expect(await endedBy({ error: Object.assign(new Error('the write failed'), { code: 'ENOSPC' }) }, true)).toEqual({ exit: undefined, probes: 1 })
    expect(await endedBy({ error: new Error(FULL_DISK) }, true)).toEqual({ exit: undefined, probes: 1 })
    expect(await endedBy({ error: new Error('the boot failed', { cause: Object.assign(new Error('x'), { code: 'EROFS' }) }) }, true)).toEqual({ exit: undefined, probes: 1 })
    expect(await endedBy({ error: new RuntimeStoreError('RUNTIME_CHANGED', '/h/runtimes/1.0.0', 'app/x.js differs from the signed list', []) }, false)).toEqual({ exit: undefined, probes: 0 })
  })

  it('records the code, so the start is judged, for a disk the probe write does not confirm, a stray EADDRINUSE, any other failure and none', async () => {
    expect(await endedBy({ error: Object.assign(new Error('the write failed'), { code: 'ENOSPC' }) }, false)).toEqual({ exit: 1, probes: 1 })
    expect(await endedBy({ error: Object.assign(new Error(TAKEN_PORT), { code: 'EADDRINUSE' }) }, true)).toEqual({ exit: 1, probes: 0 })
    expect(await endedBy({ error: new Error('SyntaxError: Unexpected token in plug') }, true)).toEqual({ exit: 1, probes: 0 })
    expect(await endedBy({ error: undefined }, true)).toEqual({ exit: 1, probes: 0 })
    expect(await endedBy(undefined, true)).toEqual({ exit: 1, probes: 0 })
  })

  it('records the code for a refusal of the change\'s own plugin\'s row, as the failure path leaves the change out for it', async () => {
    await profileWithAppliedChange()
    const listeners: Array<(code: number) => void> = []
    let fatal: { readonly error: unknown } | undefined
    let probes = 0
    const retry = startRetry({
      home, profile: PROFILE, env: {}, successor: false, output, logger, onExit: (listener) => { listeners.push(listener) },
      fatal: () => fatal, diskRefusesNow: () => { probes += 1; return true },
    })
    await retry.beforeBoot()
    const refusal = await retry.checkRows([{ id: 'ENOSPC: no space left on device', name: 'plug/listen EADDRINUSE', disabled: false, state: 'failed' }]).then(() => undefined, (error: unknown) => error)
    expect(refusal).toBeInstanceOf(CliError)
    fatal = { error: refusal }
    listeners[0]!(1)
    expect({ exit: (await readBootMarker(home, PROFILE))?.exit, probes }).toEqual({ exit: 1, probes: 0 })

    // Carried as a wrapper's cause, or among an aggregate's errors next to a disk's words, it is still the change's.
    const wrapped = new Error(`the Host did not stop: ${String((refusal as Error).message)}`, { cause: refusal })
    const aggregate = new AggregateError([Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' }), refusal], 'two failures')
    for (const error of [wrapped, aggregate]) {
      expect(noChangeCause(error)).toBeDefined()
      await writeBootMarker(home, PROFILE, { pid: process.pid, parent: process.ppid }, new Date())
      fatal = { error }
      listeners[0]!(1)
      expect({ exit: (await readBootMarker(home, PROFILE))?.exit, probes }).toEqual({ exit: 1, probes: 0 })
    }
  })
})
