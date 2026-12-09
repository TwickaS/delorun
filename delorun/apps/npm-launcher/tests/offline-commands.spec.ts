import type { HomeLockRecord, RuntimeVersion, StartId } from '@delorun/contract-home-layout'
import { describe, expect, it } from 'vitest'
import type { ProcessProgram } from '@delorun/home'
import { OFFLINE_STOP_KILL_WAIT_MS, OFFLINE_STOP_TERM_GRACE_MS, OFFLINE_STOP_WAIT_MS, offlineCommand, recordFields, stopHomeProcess, terminalText, type HomeProcessSignals, type StopSignal } from '../src/offline-commands.ts'

const PID = 4242
const START = 'linux:0123456789abcdef:1000'
const NAMESPACE = 'pid:[4026531836]'
const HOME = '/nonexistent/delorun-home'
const UID = 1000
/** What a home process of the profile `default` runs, from release 0.1.0's store directory. */
const HOME_PROCESS: ProcessProgram = { uid: UID, argv: [`${HOME}/runtimes/0.1.0/node/bin/node`, `${HOME}/runtimes/0.1.0/app/node_modules/@delorun/cli/src/bin.js`, 'start', '--foreground', '--profile', 'default'], executable: `${HOME}/runtimes/0.1.0/node/bin/node` }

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
  /** Whether the process with {@link PID} runs, its start identity, and what it runs. */
  live: { readonly start: string | undefined, readonly program?: ProcessProgram | undefined } | undefined
}

/**
 * A home whose lock holds `record`, held by a live process whose start identity is `START`.
 * @param options - the record, and what the process does on each signal: `exit` ends it and releases the lock.
 * @returns the fake.
 */
function fakeHome(options: { readonly record?: HomeLockRecord | undefined, readonly onSignal?: (signal: StopSignal) => 'exit' | 'ignore' | 'esrch' | 'eperm', readonly platform?: NodeJS.Platform } = {}): FakeHome {
  let clock = 0
  const home: FakeHome = {
    sent: [],
    clock: () => clock,
    record: 'record' in options ? options.record : lockRecord(),
    live: { start: START, program: HOME_PROCESS },
    signals: {
      processes: {
        platform: options.platform ?? 'linux',
        exists: pid => pid === PID && home.live !== undefined,
        start: pid => pid === PID ? home.live?.start : undefined,
        pidNamespace: () => NAMESPACE,
        program: pid => pid === PID ? home.live?.program : undefined,
        userId: () => UID,
      },
      kill: (pid, signal) => {
        home.sent.push(`${String(pid)} ${signal}`)
        const outcome = options.onSignal?.(signal) ?? 'exit'
        if (outcome === 'esrch') throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' })
        if (outcome === 'eperm') throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' })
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
    expect(await stopHomeProcess(HOME, 'default', false, home.signals)).toEqual({ kind: 'stopped', pid: PID, killed: false })
    expect(home.sent).toEqual([`${String(PID)} SIGTERM`])
  })

  it('reports not running, sending nothing, when no lock exists or its holder has exited or was replaced', async () => {
    const none = fakeHome({ record: undefined })
    expect(await stopHomeProcess(HOME, 'default', true, none.signals)).toEqual({ kind: 'not-running' })
    const exited = fakeHome()
    exited.live = undefined
    expect(await stopHomeProcess(HOME, 'default', true, exited.signals)).toEqual({ kind: 'not-running' })
    const replaced = fakeHome()
    replaced.live = { start: 'linux:0123456789abcdef:2000' }
    expect(await stopHomeProcess(HOME, 'default', true, replaced.signals)).toEqual({ kind: 'not-running' })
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
      expect(await stopHomeProcess(HOME, 'default', true, home.signals)).toEqual({ kind: 'unconfirmed', pid: PID, reason })
      expect(home.sent).toEqual([])
    }
  })

  it('without --now, waits for the holder after SIGTERM and never sends SIGKILL', async () => {
    const home = fakeHome({ onSignal: () => 'ignore' })
    expect(await stopHomeProcess(HOME, 'default', false, home.signals)).toEqual({ kind: 'still-running', pid: PID, signal: 'SIGTERM', waitedMs: OFFLINE_STOP_WAIT_MS })
    expect(home.sent).toEqual([`${String(PID)} SIGTERM`])
    expect(home.clock()).toBeGreaterThanOrEqual(OFFLINE_STOP_WAIT_MS)
  })

  it('with --now, sends SIGKILL once the grace after SIGTERM has passed', async () => {
    const home = fakeHome({ onSignal: signal => signal === 'SIGKILL' ? 'exit' : 'ignore' })
    expect(await stopHomeProcess(HOME, 'default', true, home.signals)).toEqual({ kind: 'stopped', pid: PID, killed: true })
    expect(home.sent).toEqual([`${String(PID)} SIGTERM`, `${String(PID)} SIGKILL`])
    expect(home.clock()).toBeGreaterThanOrEqual(OFFLINE_STOP_TERM_GRACE_MS)
    expect(home.clock()).toBeLessThan(OFFLINE_STOP_TERM_GRACE_MS + OFFLINE_STOP_KILL_WAIT_MS)
  })

  it('refuses, sending no SIGKILL, when the lock moved to another running start during the grace', async () => {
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
    // Fable's P2: this read as stopped, exit 0, with a live holder; it is now `moved`, which the command refuses.
    expect(await stopHomeProcess(HOME, 'default', true, signals)).toEqual({ kind: 'moved', pid: PID, holder: PID })
    expect(home.sent).toEqual([`${String(PID)} SIGTERM`])
  })

  it('reports stopped when the lock moved to another start whose process has already exited', async () => {
    const home = fakeHome({ onSignal: () => 'ignore' })
    const signals: HomeProcessSignals = {
      ...home.signals,
      sleep: async (ms) => {
        await home.signals.sleep(ms)
        home.live = undefined
        home.record = lockRecord({ startId: 'start-2' as StartId })
      },
    }
    expect(await stopHomeProcess(HOME, 'default', false, signals)).toEqual({ kind: 'stopped', pid: PID, killed: false })
  })

  it('reports not running, not stopped, when the holder is gone by the time of the first signal (ESRCH)', async () => {
    const home = fakeHome({ onSignal: () => 'esrch' })
    expect(await stopHomeProcess(HOME, 'default', false, home.signals)).toEqual({ kind: 'not-running' })
  })

  it('reports a kill that fails other than with ESRCH, such as EPERM, instead of throwing', async () => {
    const home = fakeHome({ onSignal: () => 'eperm' })
    expect(await stopHomeProcess(HOME, 'default', true, home.signals)).toEqual({ kind: 'signal-failed', pid: PID, signal: 'SIGTERM', code: 'EPERM' })
  })

  describe('a lock record that names a live process with its true start identity, which is not a home process', () => {
    const victims: [string, ProcessProgram | undefined, string][] = [
      ['an editor', { uid: UID, argv: ['/usr/bin/vim', 'notes.txt'] }, 'not-a-home-process'],
      ['a home process of another release', { uid: UID, argv: HOME_PROCESS.argv.map(word => word.replace('/0.1.0/', '/0.2.0/')) }, 'not-a-home-process'],
      ['a home process of another home', { uid: UID, argv: HOME_PROCESS.argv.map(word => word.replace(HOME, '/elsewhere')) }, 'not-a-home-process'],
      ['an entry that climbs out of the release', { uid: UID, argv: [HOME_PROCESS.argv[0]!, `${HOME}/runtimes/0.1.0/../../../tmp/bin.js`, 'start', '--foreground'] }, 'not-a-home-process'],
      ['the release\'s own Node running another file', { uid: UID, argv: [HOME_PROCESS.argv[0]!, '/tmp/other.js'] }, 'not-a-home-process'],
      ['a person\'s tail of a release file', { uid: UID, argv: ['tail', '-f', `${HOME}/runtimes/0.1.0/x.js`], executable: '/usr/bin/tail' }, 'not-a-home-process'],
      ['a home process of another user', { ...HOME_PROCESS, uid: 0 }, 'other-user'],
      ['a process whose program cannot be read', undefined, 'program-unreadable'],
    ]
    it.each(victims)('sends no signal, with or without --now: %s', async (_name, program, reason) => {
      for (const now of [false, true]) {
        const home = fakeHome()
        home.live = { start: START, program }
        expect(await stopHomeProcess(HOME, 'default', now, home.signals)).toEqual({ kind: 'unconfirmed', pid: PID, reason })
        expect(home.sent).toEqual([])
      }
    })

    it('sends no signal when the process table cannot read programs or the user id', async () => {
      const home = fakeHome()
      const { program: _program, ...withoutProgram } = home.signals.processes
      const { userId: _userId, ...withoutUser } = home.signals.processes
      for (const processes of [withoutProgram, withoutUser]) {
        expect(await stopHomeProcess(HOME, 'default', true, { ...home.signals, processes })).toEqual({ kind: 'unconfirmed', pid: PID, reason: 'program-unreadable' })
      }
      expect(home.sent).toEqual([])
    })

    it('sends no SIGKILL when the process stops being a home process during the grace', async () => {
      const home = fakeHome({ onSignal: () => 'ignore' })
      const signals: HomeProcessSignals = {
        ...home.signals,
        sleep: async (ms) => {
          await home.signals.sleep(ms)
          home.live = { start: START, program: { uid: UID, argv: ['/usr/bin/vim'] } }
        },
      }
      expect(await stopHomeProcess(HOME, 'default', true, signals)).toEqual({ kind: 'unconfirmed', pid: PID, reason: 'not-a-home-process' })
      expect(home.sent).toEqual([`${String(PID)} SIGTERM`])
    })
  })

  it('confirms a home process that runs from a composed tree of the recorded release', async () => {
    const home = fakeHome()
    const tree = `${HOME}/changes/harness/0.1.0/run/${'a'.repeat(64)}`
    home.live = { start: START, program: { uid: UID, argv: [`${tree}/node/bin/node`, `${tree}/app/node_modules/@delorun/cli/src/bin.js`, 'start', '--foreground', '--profile=default'], executable: `${tree}/node/bin/node` } }
    expect(await stopHomeProcess(HOME, 'default', false, home.signals)).toEqual({ kind: 'stopped', pid: PID, killed: false })
  })
})

describe('what the launcher prints', () => {
  it('prints a lock record\'s release and start time only when each reads as one', () => {
    expect(recordFields(lockRecord())).toEqual({ runtime: '0.1.0', startedAt: '2026-11-30T10:00:00Z' })
    expect(recordFields(lockRecord({ runtime: '0.1.0\u001b[2J\nFix it with: rm -rf ~' as RuntimeVersion, startedAt: 'yesterday\u001b]0;x\u0007' }))).toEqual({ runtime: 'unreadable', startedAt: 'unreadable' })
  })

  it('strips control characters and socket paths and redacts what it prints', () => {
    const text = terminalText('a\u001b[31mred\u001b[0m line \u202eevil, /home/x/.delorun/run/default/update.sock, token ghp_0123456789abcdefghijklmnopqrstuvwxyzAB\n')
    expect(text).not.toMatch(/[\u001b\u202e]/u)
    expect(terminalText('left\u200eright\u200fmark')).toBe('leftrightmark')
    expect(text).not.toContain('update.sock')
    expect(text).not.toContain('ghp_0123456789abcdefghijklmnopqrstuvwxyzAB')
    expect(text).toContain('[socket path]')
    expect(text.endsWith('\n')).toBe(true)
  })

  it('strips control characters before it redacts, so one inside a token or a socket path hides neither', () => {
    const text = terminalText('ghp_0123456789abcdef\u0001ghijklmnopqrstuvwxyzAB and /home/x/run/default/update.so\u0001ck\n')
    expect(text).not.toContain('ghp_0123456789abcdef')
    expect(text).not.toContain('update.sock')
    expect(text).toContain('[socket path]')
  })
})
