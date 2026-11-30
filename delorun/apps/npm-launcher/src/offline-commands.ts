/**
 * The commands the launcher answers itself when the installed runtime fails its start check (#269, L392): `delorun
 * stop [--now]`, `delorun status`, `delorun logs` and `delorun doctor`. Each runs no release. Each reads the home
 * process's own record, the profile's home lock, instead of asking the changed runtime, so a running Delorun whose
 * files changed on disk can still be seen, stopped and diagnosed.
 *
 * The stop sends signals and never uses the update channel: the channel's protocol belongs to the release the home
 * process runs, and its token is that release's. A signal goes only to a process that `checkHolder` confirms as the
 * lock record's holder (same process id, same start identity, same pid namespace), and only while the profile's lock
 * still holds that record. `SIGTERM` runs the home process's own orderly shutdown (contract C19, "The home process"),
 * which does not wait for running chats. `--now` adds `SIGKILL` once {@link OFFLINE_STOP_TERM_GRACE_MS} pass. A holder
 * the launcher cannot confirm gets no signal.
 *
 * `delorun repair` uses the same stop, after the person agrees, to stop a running home process before it replaces the
 * program.
 *
 * @module @delorun/npm-launcher/offline-commands
 */
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import type { HomeLockRecord, RuntimeVersion } from '@delorun/contract-home-layout'
import { checkHolder, codedReason, profileOption, readHomeLock, runDirectory, SYSTEM_PROCESS_TABLE, type ProcessTable, type UnconfirmedHolder } from '@delorun/home'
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
  /** No home process held the profile's lock, or its holder had exited. */
  | { readonly kind: 'not-running' }
  /** The holder exited after the signal; `killed` when it took `SIGKILL`. */
  | { readonly kind: 'stopped', readonly pid: number, readonly killed: boolean }
  /** A process may hold the lock, but whether it is the recorded holder cannot be told, so it got no signal. */
  | { readonly kind: 'unconfirmed', readonly pid: number, readonly reason: UnconfirmedHolder }
  /** The holder still ran when the wait after the last signal ended. */
  | { readonly kind: 'still-running', readonly pid: number, readonly signal: StopSignal, readonly waitedMs: number }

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

/**
 * Whether the recorded holder still runs and still holds the profile's lock under the same start.
 * @param directory - the profile's run directory.
 * @param record - the record read when the stop began.
 * @param signals - the process table and lock reader.
 * @returns `true` while both hold.
 */
function stillHolds(directory: string, record: HomeLockRecord, signals: HomeProcessSignals): boolean {
  const check = checkHolder(record, signals.processes)
  if (check.kind === 'exited' || check.kind === 'replaced') return false
  return signals.readLock(directory)?.startId === record.startId
}

/**
 * Send one signal to the recorded holder, only while the lock still holds its record and the process is confirmed as it.
 * @param directory - the profile's run directory.
 * @param record - the record read when the stop began.
 * @param signal - the signal.
 * @param signals - the process table, lock reader and `kill`.
 * @returns `sent`, `gone` when the holder had exited or the lock moved on, or the reason the holder is unconfirmed.
 */
function signalHolder(directory: string, record: HomeLockRecord, signal: StopSignal, signals: HomeProcessSignals): 'sent' | 'gone' | { readonly unconfirmed: UnconfirmedHolder } {
  if (signals.readLock(directory)?.startId !== record.startId) return 'gone'
  const check = checkHolder(record, signals.processes)
  if (check.kind === 'exited' || check.kind === 'replaced') return 'gone'
  if (check.kind === 'unconfirmed') return { unconfirmed: check.reason }
  try {
    signals.kill(record.pid, signal)
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ESRCH') return 'gone'
    throw error
  }
  return 'sent'
}

/**
 * Wait until the holder no longer holds the lock, or the time is up.
 * @param directory - the profile's run directory.
 * @param record - the record read when the stop began.
 * @param limitMs - the longest wait.
 * @param signals - the process table, lock reader and clock.
 * @returns whether the holder is gone.
 */
async function waitUntilGone(directory: string, record: HomeLockRecord, limitMs: number, signals: HomeProcessSignals): Promise<boolean> {
  const deadline = signals.now() + limitMs
  for (;;) {
    if (!stillHolds(directory, record, signals)) return true
    if (signals.now() >= deadline) return false
    await signals.sleep(EXIT_POLL_MS)
  }
}

/**
 * Stop the home process that holds a profile's lock by signal: `SIGTERM`, then, with `now`, `SIGKILL` once
 * {@link OFFLINE_STOP_TERM_GRACE_MS} pass. Without `now` it waits {@link OFFLINE_STOP_WAIT_MS} and sends nothing more.
 * @param directory - the profile's run directory.
 * @param now - whether to end the process with `SIGKILL` when `SIGTERM` does not.
 * @param signals - the process table, lock reader, `kill` and clock.
 * @returns how the stop ended.
 * @throws {Error} when the lock file is not a lock record, or `kill` fails other than with `ESRCH`.
 */
export async function stopHomeProcess(directory: string, now: boolean, signals: HomeProcessSignals): Promise<StopOutcome> {
  const record = signals.readLock(directory)
  if (record === undefined) return { kind: 'not-running' }
  const first = checkHolder(record, signals.processes)
  if (first.kind === 'exited' || first.kind === 'replaced') return { kind: 'not-running' }
  if (first.kind === 'unconfirmed') return { kind: 'unconfirmed', pid: record.pid, reason: first.reason }
  const term = signalHolder(directory, record, 'SIGTERM', signals)
  if (term === 'gone') return { kind: 'stopped', pid: record.pid, killed: false }
  if (term !== 'sent') return { kind: 'unconfirmed', pid: record.pid, reason: term.unconfirmed }
  const termWait = now ? OFFLINE_STOP_TERM_GRACE_MS : OFFLINE_STOP_WAIT_MS
  if (await waitUntilGone(directory, record, termWait, signals)) return { kind: 'stopped', pid: record.pid, killed: false }
  if (!now) return { kind: 'still-running', pid: record.pid, signal: 'SIGTERM', waitedMs: termWait }
  const kill = signalHolder(directory, record, 'SIGKILL', signals)
  if (kill === 'gone') return { kind: 'stopped', pid: record.pid, killed: false }
  if (kill !== 'sent') return { kind: 'unconfirmed', pid: record.pid, reason: kill.unconfirmed }
  if (await waitUntilGone(directory, record, OFFLINE_STOP_KILL_WAIT_MS, signals)) return { kind: 'stopped', pid: record.pid, killed: true }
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

/**
 * Answer a command without running a release.
 * @param original - the command and what it needs.
 * @returns the exit code.
 * @throws {Error} when the profile's lock file is not a lock record, for the launcher to print.
 */
export async function runOfflineCommand(original: OfflineRun): Promise<number> {
  // Everything an answer prints passes the redactor, whatever the home's records or logs hold. No answer prints the
  // start token or the update channel's socket path: they are read by no command here.
  const run: OfflineRun = { ...original, output: { stdout: text => original.output.stdout(REDACTOR.text(text)), stderr: text => original.output.stderr(REDACTOR.text(text)) } }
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
  const check = checkHolder(record, run.signals.processes)
  if (check.kind === 'exited' || check.kind === 'replaced') return `Delorun isn't running for the profile ${run.profile}.`
  if (check.kind === 'unconfirmed') return `Process ${String(record.pid)} holds the lock of the profile ${run.profile}, and the launcher cannot confirm it is Delorun's home process: ${unconfirmedClause(check.reason)}.`
  return `Delorun is running for the profile ${run.profile}: process ${String(record.pid)}, release ${String(record.runtime)}, since ${record.startedAt}.`
}

/**
 * `delorun stop [--now]`, by signal.
 * @param run - the command's inputs.
 * @param now - whether `--now` was given.
 * @returns 0 when no home process runs or it stopped, else 1.
 */
async function stopCommand(run: OfflineRun, now: boolean): Promise<number> {
  const outcome = await stopHomeProcess(runDirectory(run.home, run.profile), now, run.signals)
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
      run.output.stdout(`  could not be read: ${REDACTOR.text(error instanceof Error ? error.message : String(error))}\n`)
      status = LAUNCHER_EXIT.failed
      continue
    }
    if (lines.length === 0) run.output.stdout('  no records\n')
    for (const line of lines) run.output.stdout(`  ${REDACTOR.text(line.line)}\n`)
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
    `✗ The installed program: ${REDACTOR.text(codedReason(run.error.code, run.error.detail))}`,
    `• The home process: ${holderLine(run)}`,
    '',
  ].join('\n'))
  run.output.stderr(installationText(run))
  return LAUNCHER_EXIT.failed
}
