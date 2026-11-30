/**
 * The commands the launcher answers itself when the installed runtime fails its start check (#269, L392): `delorun
 * stop [--now]`, `delorun status`, `delorun logs` and `delorun doctor`. Each runs no release. Each reads the home
 * process's own record, the profile's home lock, instead of asking the changed runtime, so a running Delorun whose
 * files changed on disk can still be seen, stopped and diagnosed.
 *
 * The stop sends signals and never uses the update channel: the channel's protocol belongs to the release the home
 * process runs, and its token is that release's. A signal goes only to a process that `checkHomeProcess` confirms as
 * running Delorun from this home's recorded release, with evidence from outside the lock record as well as inside it:
 * the record's start identity and pid namespace, the user the process runs as, and its argument vector naming an entry
 * file of the recorded release. It goes only while the profile's lock still holds that
 * record. A record rewritten to name an unrelated process therefore gets no signal. The check and the signal are two
 * steps, and without a pidfd a process can exit and its id be reused between them; `@delorun/home`'s
 * `home-process-check` says what bounds that window. `SIGTERM` runs the home process's own orderly shutdown (contract
 * C19, "The home process"), which does not wait for running chats. `--now` adds `SIGKILL` once
 * {@link OFFLINE_STOP_TERM_GRACE_MS} pass. A holder the launcher cannot confirm gets no signal.
 *
 * `delorun repair` uses the same stop, after the person agrees, to stop a running home process before it replaces the
 * program.
 *
 * @module @delorun/npm-launcher/offline-commands
 */
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import type { HomeLockRecord, RuntimeVersion } from '@delorun/contract-home-layout'
import { checkHolder, checkHomeProcess, codedReason, isRuntimeVersionText, profileOption, readHomeLock, runDirectory, SYSTEM_PROCESS_TABLE, type HomeProcessExpectation, type ProcessTable, type UnconfirmedHolder } from '@delorun/home'
import { readLines, Redactor, resolveSurface } from '@delorun/logs'
import type { RuntimeStoreError } from '@delorun/runtime-store'
import type { LauncherOutput } from './launcher.ts'
import { LAUNCHER_EXIT, refusalFor, renderLauncherRefusal } from './refusals.ts'

/**
 * How long a stop waits for the home process to exit after `SIGTERM`, in milliseconds: contract C19's
 * `START_WAIT_MS`, the wait `delorun stop` gives a home process that accepted its stop.
 */
export const OFFLINE_STOP_WAIT_MS = 120_000

/** With `--now`, how long after `SIGTERM` the stop sends `SIGKILL`, in milliseconds: contract C19's `STOP_TERM_GRACE_MS`. */
export const OFFLINE_STOP_TERM_GRACE_MS = 30_000

/** How long a stop waits for the home process to exit after `SIGKILL`, in milliseconds: contract C19's `STOP_KILL_WAIT_MS`. */
export const OFFLINE_STOP_KILL_WAIT_MS = 5_000

/** How often a stop checks whether the home process has exited, in milliseconds. */
const EXIT_POLL_MS = 100

/** How many of a log's last lines `delorun logs` prints from the launcher. */
export const OFFLINE_LOG_LINES = 20

/** A signal the launcher sends a home process. */
export type StopSignal = 'SIGTERM' | 'SIGKILL'

/** A command the launcher answers itself. */
export type OfflineCommand =
  | { readonly name: 'stop', readonly now: boolean }
  | { readonly name: 'status' | 'logs' | 'doctor' }

/** What a stop reads and signals through; the real process table, `process.kill` and clock by default. */
export interface HomeProcessSignals {
  /** The processes a lock's holder is checked against. */
  readonly processes: ProcessTable
  /**
   * Send a signal to a process.
   * @param pid - the process id.
   * @param signal - the signal.
   * @throws the operating system's error, `ESRCH` when no process has the id.
   */
  readonly kill: (pid: number, signal: StopSignal) => void
  /**
   * Read a profile's lock record, as `readHomeLock` does.
   * @param directory - the profile's run directory.
   * @returns the record, or `undefined` when no lock exists.
   * @throws {Error} when the file is not a lock record.
   */
  readonly readLock: (directory: string) => HomeLockRecord | undefined
  /**
   * The current time.
   * @returns milliseconds since the epoch.
   */
  readonly now: () => number
  /**
   * Wait.
   * @param ms - how long, in milliseconds.
   * @returns once the time has passed.
   */
  readonly sleep: (ms: number) => Promise<void>
}

/** This machine's processes, signals, lock files and clock. */
export const SYSTEM_HOME_PROCESS_SIGNALS: HomeProcessSignals = {
  processes: SYSTEM_PROCESS_TABLE,
  kill: (pid, signal) => { process.kill(pid, signal) },
  readLock: readHomeLock,
  now: () => Date.now(),
  sleep: ms => sleep(ms),
}

/** How a stop ended. */
export type StopOutcome =
  /** No home process held the profile's lock, or its holder had exited before any signal. */
  | { readonly kind: 'not-running' }
  /** The holder exited after the signal, or released the lock; `killed` when it took `SIGKILL`. */
  | { readonly kind: 'stopped', readonly pid: number, readonly killed: boolean }
  /** A process may hold the lock, but it cannot be confirmed as this home's home process, so it got no signal. */
  | { readonly kind: 'unconfirmed', readonly pid: number, readonly reason: UnconfirmedHolder }
  /** The lock now names another start whose process runs, `holder`: a hand-over or a new start. It gets no signal. */
  | { readonly kind: 'moved', readonly pid: number, readonly holder: number }
  /** The holder still ran when the wait after the last signal ended. */
  | { readonly kind: 'still-running', readonly pid: number, readonly signal: StopSignal, readonly waitedMs: number }
  /** Sending the signal failed other than because the process had gone, such as `EPERM`. */
  | { readonly kind: 'signal-failed', readonly pid: number, readonly signal: StopSignal, readonly code: string }

/**
 * Which command of {@link OfflineCommand} the arguments run, with only `--profile` options around it, `--now` after
 * `stop`, and nothing after `--`.
 * @param args - the runtime's arguments.
 * @param passedThrough - the arguments after `--`.
 * @returns the command, or `undefined` for any other command line, which the launcher refuses as before.
 */
export function offlineCommand(args: readonly string[], passedThrough: readonly string[]): OfflineCommand | undefined {
  if (passedThrough.length > 0) return undefined
  const words: string[] = []
  for (let at = 0; at < args.length; at++) {
    const argument = args[at]!
    if (argument === '--profile') {
      if (at + 1 === args.length) return undefined
      at++
    } else if (!argument.startsWith('--profile=')) {
      words.push(argument)
    }
  }
  const [name, ...rest] = words
  if (name === 'stop') {
    if (rest.length === 0) return { name, now: false }
    if (rest.length === 1 && rest[0] === '--now') return { name, now: true }
    return undefined
  }
  if ((name === 'status' || name === 'logs' || name === 'doctor') && rest.length === 0) return { name }
  return undefined
}

/** Where the profile's lock stands against the record a stop began with. */
type LockState = 'held' | 'gone' | { readonly moved: number }

/**
 * Where the profile's lock stands: still the record's, with its process alive; gone, because the lock is absent, its
 * record's process exited, or another start's record names a process that exited; or moved to another start whose
 * process runs.
 * @param directory - the profile's run directory.
 * @param record - the record read when the stop began.
 * @param signals - the process table and lock reader.
 * @returns the state.
 */
function lockState(directory: string, record: HomeLockRecord, signals: HomeProcessSignals): LockState {
  const lock = signals.readLock(directory)
  if (lock === undefined) return 'gone'
  const ended = (holder: HomeLockRecord): boolean => ['exited', 'replaced'].includes(checkHolder(holder, signals.processes).kind)
  if (lock.startId !== record.startId) return ended(lock) ? 'gone' : { moved: lock.pid }
  return ended(record) ? 'gone' : 'held'
}

/**
 * Send one signal to the recorded holder, only while the lock still holds its record and {@link checkHomeProcess}
 * confirms the process as running Delorun from the recorded release in this home. The process can still exit and its
 * id be reused between the check and the signal; see `@delorun/home`'s `home-process-check` for that window and what
 * bounds it.
 * @param directory - the profile's run directory.
 * @param record - the record read when the stop began.
 * @param signal - the signal.
 * @param expected - the home.
 * @param signals - the process table, lock reader and `kill`.
 * @returns `sent`; `gone`; the moved lock's holder; the reason the holder is unconfirmed; or the code `kill` failed with.
 */
function signalHolder(directory: string, record: HomeLockRecord, signal: StopSignal, expected: HomeProcessExpectation, signals: HomeProcessSignals): 'sent' | 'gone' | { readonly moved: number } | { readonly unconfirmed: UnconfirmedHolder } | { readonly failed: string } {
  const state = lockState(directory, record, signals)
  if (state !== 'held') return state
  const check = checkHomeProcess(record, expected, signals.processes)
  if (check.kind === 'exited' || check.kind === 'replaced') return 'gone'
  if (check.kind === 'unconfirmed') return { unconfirmed: check.reason }
  try {
    signals.kill(record.pid, signal)
  } catch (error) {
    const code = error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : 'UNKNOWN'
    return code === 'ESRCH' ? 'gone' : { failed: code }
  }
  return 'sent'
}

/**
 * Wait until the holder no longer holds the lock, the lock moves to another running start, or the time is up.
 * @param directory - the profile's run directory.
 * @param record - the record read when the stop began.
 * @param limitMs - the longest wait.
 * @param signals - the process table, lock reader and clock.
 * @returns `gone`, the moved lock's holder, or `timeout`.
 */
async function waitUntilGone(directory: string, record: HomeLockRecord, limitMs: number, signals: HomeProcessSignals): Promise<'gone' | 'timeout' | { readonly moved: number }> {
  const deadline = signals.now() + limitMs
  for (;;) {
    const state = lockState(directory, record, signals)
    if (state !== 'held') return state
    if (signals.now() >= deadline) return 'timeout'
    await signals.sleep(EXIT_POLL_MS)
  }
}

/**
 * The outcome of a signal that was not sent.
 * @param record - the record the stop began with.
 * @param result - what {@link signalHolder} returned.
 * @param signal - the signal.
 * @param gone - the outcome when the holder had gone.
 * @returns the outcome.
 */
function notSent(record: HomeLockRecord, result: Exclude<ReturnType<typeof signalHolder>, 'sent'>, signal: StopSignal, gone: StopOutcome): StopOutcome {
  if (result === 'gone') return gone
  if ('moved' in result) return { kind: 'moved', pid: record.pid, holder: result.moved }
  if ('unconfirmed' in result) return { kind: 'unconfirmed', pid: record.pid, reason: result.unconfirmed }
  return { kind: 'signal-failed', pid: record.pid, signal, code: result.failed }
}

/**
 * Stop the home process that holds a profile's lock by signal: `SIGTERM`, then, with `now`, `SIGKILL` once
 * {@link OFFLINE_STOP_TERM_GRACE_MS} pass. Without `now` it waits {@link OFFLINE_STOP_WAIT_MS} and sends nothing more.
 * Only a holder {@link checkHomeProcess} confirms gets a signal.
 * @param home - the resolved Delorun home.
 * @param profile - the CLI profile.
 * @param now - whether to end the process with `SIGKILL` when `SIGTERM` does not.
 * @param signals - the process table, lock reader, `kill` and clock.
 * @returns how the stop ended.
 * @throws {Error} when the lock file is not a lock record.
 */
export async function stopHomeProcess(home: string, profile: string, now: boolean, signals: HomeProcessSignals): Promise<StopOutcome> {
  const directory = runDirectory(home, profile)
  const expected: HomeProcessExpectation = { home }
  const record = signals.readLock(directory)
  if (record === undefined) return { kind: 'not-running' }
  const first = checkHomeProcess(record, expected, signals.processes)
  if (first.kind === 'exited' || first.kind === 'replaced') return { kind: 'not-running' }
  if (first.kind === 'unconfirmed') return { kind: 'unconfirmed', pid: record.pid, reason: first.reason }
  const term = signalHolder(directory, record, 'SIGTERM', expected, signals)
  if (term !== 'sent') return notSent(record, term, 'SIGTERM', { kind: 'not-running' })
  const termWait = now ? OFFLINE_STOP_TERM_GRACE_MS : OFFLINE_STOP_WAIT_MS
  const afterTerm = await waitUntilGone(directory, record, termWait, signals)
  if (afterTerm === 'gone') return { kind: 'stopped', pid: record.pid, killed: false }
  if (afterTerm !== 'timeout') return { kind: 'moved', pid: record.pid, holder: afterTerm.moved }
  if (!now) return { kind: 'still-running', pid: record.pid, signal: 'SIGTERM', waitedMs: termWait }
  const kill = signalHolder(directory, record, 'SIGKILL', expected, signals)
  if (kill !== 'sent') return notSent(record, kill, 'SIGKILL', { kind: 'stopped', pid: record.pid, killed: false })
  const afterKill = await waitUntilGone(directory, record, OFFLINE_STOP_KILL_WAIT_MS, signals)
  if (afterKill === 'gone') return { kind: 'stopped', pid: record.pid, killed: true }
  if (afterKill !== 'timeout') return { kind: 'moved', pid: record.pid, holder: afterKill.moved }
  return { kind: 'still-running', pid: record.pid, signal: 'SIGKILL', waitedMs: OFFLINE_STOP_KILL_WAIT_MS }
}

/**
 * Why a holder cannot be confirmed, as a clause.
 * @param reason - the reason.
 * @returns the clause.
 */
export function unconfirmedClause(reason: UnconfirmedHolder): string {
  switch (reason) {
    case 'no-start-reader':
      return 'this system cannot read a process\'s start time, so a process that reused the id cannot be told apart'
    case 'no-start-identity':
      return 'its lock record carries no start identity'
    case 'other-namespace':
      return 'it runs in another pid namespace, such as another container'
    case 'start-unreadable':
      return 'its start time cannot be read now'
    case 'program-unreadable':
      return 'what it runs cannot be read on this system'
    case 'other-user':
      return 'it runs as another user'
    case 'not-a-home-process':
      return 'it does not run Delorun\'s recorded release from this home'
  }
}

/** What one launcher-answered command is given. */
export interface OfflineRun {
  /** The command. */
  readonly command: OfflineCommand
  /** The resolved Delorun home. */
  readonly home: string
  /** The CLI profile. */
  readonly profile: string
  /** The start check's refusal of `current`. */
  readonly error: RuntimeStoreError
  /** The version `current` names, when the pointers read. */
  readonly current: RuntimeVersion | undefined
  /** The version `previous` names, when it passed its own start check. */
  readonly previous: RuntimeVersion | undefined
  /** Where the answer is printed. */
  readonly output: LauncherOutput
  /** The process table, lock reader, `kill` and clock. */
  readonly signals: HomeProcessSignals
}

const REDACTOR = new Redactor()

/** C0 and C1 control characters other than newline and tab, and the bidirectional overrides and isolates. */
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu

/** A path that names a Unix socket, such as the update channel's `run/<profile>/update.sock`. */
const SOCKET_PATH = /[^\s'"`<>|]*\.sock(?![\w.-])/gu

/**
 * Text as the launcher prints it: redacted, with no socket path and no control character a terminal would act on.
 * Whatever a home's records or logs hold, and whoever wrote them, prints as plain text.
 * @param text - the text.
 * @returns the printable text.
 */
export function terminalText(text: string): string {
  // Control characters go first, so one placed inside a token or a socket path cannot hide it from the patterns.
  return REDACTOR.text(text.replace(CONTROL, '')).replace(SOCKET_PATH, '[socket path]')
}

/** An ISO 8601 time as a lock record's `startedAt` carries it. */
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/u

/**
 * A lock record's release and start time, each only when it reads as one, else `unreadable`: a rewritten record cannot
 * put other text on the terminal through them.
 * @param record - the record.
 * @returns the two fields as printable text.
 */
export function recordFields(record: HomeLockRecord): { readonly runtime: string, readonly startedAt: string } {
  const runtime = String(record.runtime)
  const startedAt = record.startedAt
  return {
    runtime: isRuntimeVersionText(runtime) ? runtime : 'unreadable',
    startedAt: ISO_TIME.test(startedAt) && !Number.isNaN(Date.parse(startedAt)) ? startedAt : 'unreadable',
  }
}

/**
 * Answer a command without running a release.
 * @param original - the command and what it needs.
 * @returns the exit code.
 * @throws {Error} when the profile's lock file is not a lock record, for the launcher to print.
 */
export async function runOfflineCommand(original: OfflineRun): Promise<number> {
  // Everything an answer prints passes terminalText, whatever the home's records or logs hold: redacted, with no
  // socket path and no control character. No command here reads the start token.
  const run: OfflineRun = { ...original, output: { stdout: text => original.output.stdout(terminalText(text)), stderr: text => original.output.stderr(terminalText(text)) } }
  switch (run.command.name) {
    case 'stop':
      return stopCommand(run, run.command.now)
    case 'status':
      return statusCommand(run)
    case 'logs':
      return logsCommand(run)
    case 'doctor':
      return doctorCommand(run)
  }
}

/**
 * The release that failed, as a noun phrase.
 * @param run - the command's inputs.
 * @returns `release <version>`, or `the installed release` when the pointers did not read.
 */
function failedRelease(run: OfflineRun): string {
  return run.current === undefined ? 'the installed release' : `release ${String(run.current)}`
}

/**
 * What the person can do about the failed start check: the store's own remedies, and the rollback when `previous`
 * passed its start check.
 * @param run - the command's inputs.
 * @returns the remedies.
 */
function installationRemedies(run: OfflineRun): string[] {
  const remedies = refusalFor(run.error, { home: run.home, profile: run.profile }).remedies.filter(remedy => !remedy.includes('delorun recover rollback'))
  if (run.previous !== undefined) remedies.push(`Or start release ${String(run.previous)}, the version before the last update, to roll back to it: delorun recover rollback${profileOption({ profile: run.profile })}`)
  return remedies
}

/**
 * The block every answer ends with on standard error: the failed start check and what to do about it.
 * @param run - the command's inputs.
 * @returns the redacted text.
 */
function installationText(run: OfflineRun): string {
  return renderLauncherRefusal({
    lead: `The launcher answered delorun ${run.command.name} itself and ran no release: ${failedRelease(run)} failed its start check.`,
    reason: codedReason(run.error.code, run.error.detail),
    remedies: installationRemedies(run),
  })
}

/**
 * The home process's state from its lock record, as one line.
 * @param run - the command's inputs.
 * @returns the line, without a newline.
 */
function holderLine(run: OfflineRun): string {
  const record = run.signals.readLock(runDirectory(run.home, run.profile))
  if (record === undefined) return `Delorun isn't running for the profile ${run.profile}.`
  const check = checkHomeProcess(record, { home: run.home }, run.signals.processes)
  if (check.kind === 'exited' || check.kind === 'replaced') return `Delorun isn't running for the profile ${run.profile}.`
  if (check.kind === 'unconfirmed') return `Process ${String(record.pid)} holds the lock of the profile ${run.profile}, and the launcher cannot confirm it is Delorun's home process: ${unconfirmedClause(check.reason)}.`
  const fields = recordFields(record)
  return `Delorun is running for the profile ${run.profile}: process ${String(record.pid)}, release ${fields.runtime}, since ${fields.startedAt}.`
}

/**
 * `delorun stop [--now]`, by signal.
 * @param run - the command's inputs.
 * @param now - whether `--now` was given.
 * @returns 0 when no home process runs or it stopped, else 1.
 */
async function stopCommand(run: OfflineRun, now: boolean): Promise<number> {
  const outcome = await stopHomeProcess(run.home, run.profile, now, run.signals)
  const option = profileOption({ profile: run.profile })
  switch (outcome.kind) {
    case 'not-running':
      run.output.stdout(`Delorun isn't running for the profile ${run.profile}.\n`)
      run.output.stderr(installationText(run))
      return LAUNCHER_EXIT.ok
    case 'stopped':
      run.output.stdout(`Delorun stopped for the profile ${run.profile} (process ${String(outcome.pid)}). Running chats were ended, not waited for: the launcher stops by signal when the release fails its start check.\n`)
      if (outcome.killed) run.output.stdout('It was ended with SIGKILL, so commands Delorun started may still run.\n')
      run.output.stderr(installationText(run))
      return LAUNCHER_EXIT.ok
    case 'unconfirmed':
      run.output.stderr(renderLauncherRefusal({
        lead: `Delorun did not stop process ${String(outcome.pid)}: the launcher cannot confirm it is the home process of the profile ${run.profile}, so it sent no signal.`,
        reason: codedReason('HOLDER_UNCONFIRMED', unconfirmedClause(outcome.reason)),
        remedies: [`Check process ${String(outcome.pid)} yourself and end it if it is Delorun's home process, then repair the installation.`],
      }))
      run.output.stderr(installationText(run))
      return LAUNCHER_EXIT.failed
    case 'moved':
      run.output.stderr(renderLauncherRefusal({
        lead: `Delorun did not stop: the lock of the profile ${run.profile} passed from process ${String(outcome.pid)} to process ${String(outcome.holder)}, another start of Delorun, which got no signal.`,
        reason: codedReason('HOME_RUNNING', `process ${String(outcome.holder)} now holds the lock of the profile ${run.profile}`),
        remedies: [`See what runs now, then stop it if you want to: delorun status${option}`],
      }))
      run.output.stderr(installationText(run))
      return LAUNCHER_EXIT.failed
    case 'signal-failed':
      run.output.stderr(renderLauncherRefusal({
        lead: `Delorun did not stop: ${outcome.signal} could not be sent to process ${String(outcome.pid)}.`,
        reason: codedReason('SIGNAL_FAILED', `kill ${outcome.code}`),
        remedies: [`Check process ${String(outcome.pid)} yourself and end it if it is Delorun's home process, then repair the installation.`],
      }))
      run.output.stderr(installationText(run))
      return LAUNCHER_EXIT.failed
    case 'still-running':
      run.output.stderr(renderLauncherRefusal({
        lead: `Delorun did not stop: process ${String(outcome.pid)} still runs ${String(outcome.waitedMs / 1000)} seconds after ${outcome.signal}.`,
        reason: codedReason('STOP_TIMEOUT', `process ${String(outcome.pid)} still holds the lock of the profile ${run.profile}`),
        remedies: outcome.signal === 'SIGTERM' ? [`End it at once: delorun stop --now${option}`] : [`End process ${String(outcome.pid)} yourself.`],
      }))
      run.output.stderr(installationText(run))
      return LAUNCHER_EXIT.failed
  }
}

/**
 * `delorun status`: the home process's state from its lock record.
 * @param run - the command's inputs.
 * @returns 0.
 */
function statusCommand(run: OfflineRun): number {
  run.output.stdout(`${holderLine(run)}\n`)
  run.output.stderr(installationText(run))
  return LAUNCHER_EXIT.ok
}

/**
 * `delorun logs`: where the profile's home and supervisor logs are, and their last lines, redacted.
 * @param run - the command's inputs.
 * @returns 0, or 1 when a log could not be read.
 */
function logsCommand(run: OfflineRun): number {
  let status: number = LAUNCHER_EXIT.ok
  for (const kind of ['home', 'supervisor'] as const) {
    const location = resolveSurface({ kind, home: run.home, profile: run.profile })
    run.output.stdout(`${location.surface}: ${location.file}\n`)
    let lines
    try {
      lines = readLines(location, OFFLINE_LOG_LINES, () => true)
    } catch (error) {
      run.output.stdout(`  could not be read: ${error instanceof Error ? error.message : String(error)}\n`)
      status = LAUNCHER_EXIT.failed
      continue
    }
    if (lines.length === 0) run.output.stdout('  no records\n')
    for (const line of lines) run.output.stdout(`  ${line.line}\n`)
  }
  run.output.stdout(`The repair log: ${join(run.home, 'logs', 'repair.log')}\n`)
  run.output.stderr(installationText(run))
  return status
}

/**
 * `delorun doctor`: the launcher's offline checks, which read the home and write nothing (L392): the installed release
 * against its signed file list, by the start check that just failed, and the home process's state.
 * @param run - the command's inputs.
 * @returns 1, because the installed release failed its check.
 */
function doctorCommand(run: OfflineRun): number {
  run.output.stdout([
    `Delorun doctor, from the launcher: ${failedRelease(run)} failed its start check, so these checks ran without it.`,
    `✗ The installed program: ${codedReason(run.error.code, run.error.detail)}`,
    `• The home process: ${holderLine(run)}`,
    '',
  ].join('\n'))
  run.output.stderr(installationText(run))
  return LAUNCHER_EXIT.failed
}
