import type { HomeLockRecord, RuntimeVersion, StartId } from '@delorun/contract-home-layout'
import { describe, expect, it } from 'vitest'
import { OFFLINE_STOP_KILL_WAIT_MS, OFFLINE_STOP_TERM_GRACE_MS, OFFLINE_STOP_WAIT_MS, offlineCommand, stopHomeProcess, type HomeProcessSignals, type StopSignal } from '../src/offline-commands.ts'

const PID = 4242
const START = 'linux:0123456789abcdef:1000'
const NAMESPACE = 'pid:[4026531836]'

/** A lock record of a home process, as the home process writes it. */
function lockRecord(overrides: Partial<HomeLockRecord> = {}): HomeLockRecord {
  return { v: 1, pid: PID, startId: 'start-1' as StartId, runtime: '0.1.0' as RuntimeVersion, startedAt: '2026-11-30T10:00:00Z', processStart: START, pidNamespace: NAMESPACE, ...overrides }
}

/** A stand-in home process and the signals a stop sends it. No real process is ever signalled here. */
interface FakeHome {
  readonly signals: HomeProcessSignals
  /** The signals sent, as `<pid> <signal>`. */
  readonly sent: string[]
  /** The fake clock, in milliseconds. */
  readonly clock: () => number
  /** The record the lock holds now. */
  record: HomeLockRecord | undefined
  /** Whether the process with {@link PID} runs, and its start identity. */
  live: { readonly start: string | undefined } | undefined
}

/**
 * A home whose lock holds `record`, held by a live process whose start identity is `START`.
 * @param options - the record, and what the process does on each signal: `exit` ends it and releases the lock.
 * @returns the fake.
 */
function fakeHome(options: { readonly record?: HomeLockRecord | undefined, readonly onSignal?: (signal: StopSignal) => 'exit' | 'ignore' | 'esrch', readonly platform?: NodeJS.Platform } = {}): FakeHome {
  let clock = 0
  const home: FakeHome = {
    sent: [],
    clock: () => clock,
    record: 'record' in options ? options.record : lockRecord(),
    live: { start: START },
    signals: {
      processes: {
        platform: options.platform ?? 'linux',
        exists: pid => pid === PID && home.live !== undefined,
        start: pid => pid === PID ? home.live?.start : undefined,
        pidNamespace: () => NAMESPACE,
      },
      kill: (pid, signal) => {
        home.sent.push(`${String(pid)} ${signal}`)
        const outcome = options.onSignal?.(signal) ?? 'exit'
        if (outcome === 'esrch') throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' })
        if (outcome === 'exit') { home.live = undefined; home.record = undefined }
      },
      readLock: () => home.record,
      now: () => clock,
      sleep: (ms) => { clock += ms; return Promise.resolve() },
    },
  }
  return home
}

describe('offlineCommand', () => {
  it('reads stop, stop --now, status, logs and doctor with profile options around them', () => {
    expect(offlineCommand(['stop'], [])).toEqual({ name: 'stop', now: false })
    expect(offlineCommand(['--profile', 'work', 'stop', '--now'], [])).toEqual({ name: 'stop', now: true })
    expect(offlineCommand(['status', '--profile=work'], [])).toEqual({ name: 'status' })
    expect(offlineCommand(['logs'], [])).toEqual({ name: 'logs' })
    expect(offlineCommand(['doctor'], [])).toEqual({ name: 'doctor' })
  })

  it('leaves every other command line to the launcher\'s refusal', () => {
    expect(offlineCommand([], [])).toBeUndefined()
    expect(offlineCommand(['start'], [])).toBeUndefined()
    expect(offlineCommand(['verify'], [])).toBeUndefined()
    expect(offlineCommand(['status', '--json'], [])).toBeUndefined()
    expect(offlineCommand(['stop', '--now', '--now'], [])).toBeUndefined()
    expect(offlineCommand(['logs', 'home'], [])).toBeUndefined()
    expect(offlineCommand(['stop', '--profile'], [])).toBeUndefined()
    expect(offlineCommand(['stop'], ['--now'])).toBeUndefined()
  })
})

describe('stopHomeProcess', () => {
  it('sends SIGTERM to the confirmed holder and reports it stopped once the lock is released', async () => {
    const home = fakeHome()
    expect(await stopHomeProcess('/home/run/default', false, home.signals)).toEqual({ kind: 'stopped', pid: PID, killed: false })
    expect(home.sent).toEqual([`${String(PID)} SIGTERM`])
  })

  it('reports not running, sending nothing, when no lock exists or its holder has exited or was replaced', async () => {
    const none = fakeHome({ record: undefined })
    expect(await stopHomeProcess('/home/run/default', true, none.signals)).toEqual({ kind: 'not-running' })
    const exited = fakeHome()
    exited.live = undefined
    expect(await stopHomeProcess('/home/run/default', true, exited.signals)).toEqual({ kind: 'not-running' })
    const replaced = fakeHome()
    replaced.live = { start: 'linux:0123456789abcdef:2000' }
    expect(await stopHomeProcess('/home/run/default', true, replaced.signals)).toEqual({ kind: 'not-running' })
    expect([...none.sent, ...exited.sent, ...replaced.sent]).toEqual([])
  })

  it('sends no signal to a holder it cannot confirm: no start identity, another pid namespace, an unreadable start, no start reader', async () => {
    // A record written before start identities existed carries none.
    const { processStart: _unused, ...withoutStart } = lockRecord()
    const cases: [FakeHome, string][] = [
      [fakeHome({ record: withoutStart }), 'no-start-identity'],
      [fakeHome({ record: lockRecord({ pidNamespace: 'pid:[1]' }) }), 'other-namespace'],
      [fakeHome({ platform: 'win32' }), 'no-start-reader'],
    ]
    const unreadable = fakeHome()
    unreadable.live = { start: undefined }
    cases.push([unreadable, 'start-unreadable'])
    for (const [home, reason] of cases) {
      expect(await stopHomeProcess('/home/run/default', true, home.signals)).toEqual({ kind: 'unconfirmed', pid: PID, reason })
      expect(home.sent).toEqual([])
    }
  })

  it('without --now, waits for the holder after SIGTERM and never sends SIGKILL', async () => {
    const home = fakeHome({ onSignal: () => 'ignore' })
    expect(await stopHomeProcess('/home/run/default', false, home.signals)).toEqual({ kind: 'still-running', pid: PID, signal: 'SIGTERM', waitedMs: OFFLINE_STOP_WAIT_MS })
    expect(home.sent).toEqual([`${String(PID)} SIGTERM`])
    expect(home.clock()).toBeGreaterThanOrEqual(OFFLINE_STOP_WAIT_MS)
  })

  it('with --now, sends SIGKILL once the grace after SIGTERM has passed', async () => {
    const home = fakeHome({ onSignal: signal => signal === 'SIGKILL' ? 'exit' : 'ignore' })
    expect(await stopHomeProcess('/home/run/default', true, home.signals)).toEqual({ kind: 'stopped', pid: PID, killed: true })
    expect(home.sent).toEqual([`${String(PID)} SIGTERM`, `${String(PID)} SIGKILL`])
    expect(home.clock()).toBeGreaterThanOrEqual(OFFLINE_STOP_TERM_GRACE_MS)
    expect(home.clock()).toBeLessThan(OFFLINE_STOP_TERM_GRACE_MS + OFFLINE_STOP_KILL_WAIT_MS)
  })

  it('sends no SIGKILL when the lock moved to another start during the grace', async () => {
    const home = fakeHome({ onSignal: () => 'ignore' })
    const sleep = home.signals.sleep
    const signals: HomeProcessSignals = {
      ...home.signals,
      sleep: async (ms) => {
        await sleep(ms)
        // The holder exits and a new home process takes the lock under the same pid: it must get no signal.
        if (home.clock() > 1_000) home.record = lockRecord({ startId: 'start-2' as StartId })
      },
    }
    expect(await stopHomeProcess('/home/run/default', true, signals)).toEqual({ kind: 'stopped', pid: PID, killed: false })
    expect(home.sent).toEqual([`${String(PID)} SIGTERM`])
  })

  it('counts a holder that is gone by the time of the signal (ESRCH) as stopped', async () => {
    const home = fakeHome({ onSignal: () => 'esrch' })
    expect(await stopHomeProcess('/home/run/default', false, home.signals)).toEqual({ kind: 'stopped', pid: PID, killed: false })
  })
})
