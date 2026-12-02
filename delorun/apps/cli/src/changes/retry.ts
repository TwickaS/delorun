/**
 * A start that fails right after a change starts again without that change (contract C21, "When a start fails"). A
 * failed upstream boot cannot be repeated in the same process, so the second start is a new `delorun start
 * --foreground` process.
 *
 * - A fresh start of the home process (never an update's successor, never the second start itself) whose profile
 *   runner throws, whose booted Host is refused, or in which a row of the plugin of the newest change Changes may leave
 *   out did not activate, leaves that change out ([`@delorun/changes`](../../../../packages/changes/src/left-out.ts)) and
 *   fails with {@link EXIT.changeLeftOut} and words that name it. Nothing in the profile is written: the second start's
 *   pre-start step `changes` makes the plugin's active directory hold what it held before the change.
 * - In the terminal, the start prints those words and runs `delorun start --foreground` once more in a child process
 *   with the same terminal and {@link CHANGES_RETRY_ENV}, forwarding `SIGTERM` and `SIGHUP` to it; the child's exit code
 *   becomes this process's.
 * - `delorun start` in the background marks its child with {@link CHANGES_STARTER_ENV}, so the child exits with the code
 *   instead, and starts it once more with {@link CHANGES_RETRY_ENV}.
 * - The second start never leaves a change out; when it fails, the start prints {@link SECOND_FAILURE_LINE}.
 * - A start whose process ends while its Host loads, as one a plugin ends by calling `process.exit` when it is
 *   imported, runs none of these paths, so it is judged from outside its process, from the record a fresh first start
 *   keeps while its Host loads ([boot marker](./boot-marker.ts)): `delorun start` in the background after its child
 *   exits, the signed process after the composed tree's `delorun` exits, and otherwise the next start, before its
 *   pre-start steps ({@link leaveOutEndedBoot}). A record whose process exited with a failure leaves the newest change out
 *   when it was decided before that start began to load, and the start then runs as the second start. A process the
 *   last-resort handler ends for a cause no change makes, judged as below, records no code, so it is not judged.
 * - A failure no change causes leaves no change out ({@link noChangeCause}): a disk Delorun writes to is full, over this
 *   user's quota or read-only, which a write in the home proves from outside the Host ({@link diskRefusesWrite}), or the
 *   runtime store refused the start. The start fails as before, prints the change it kept with the command that leaves
 *   it out ({@link keptWords}), and the log says why nothing was left out. A studio port another program holds fails
 *   the start before its Host loads (the start's own probe), so a taken port reaching here is an ordinary failure.
 * - When the signed installation handed off and the composed tree's `delorun` exited with a failure before its start ran
 *   ([harness start](./harness-start.ts)), the signed process leaves the runtime's newest harness change out, prints the
 *   words that name it and starts once more in the same process with {@link CHANGES_RETRY_ENV} set, through the same
 *   decision, which composes without the change or runs the signed installation ({@link retryHandOff}). A start already
 *   marked as the second one, or one with no harness change to leave out, prints {@link harnessFailureWords} instead.
 *
 * Both markers are read from the environment `delorun` was started with and removed from this process's environment,
 * so nothing the Host starts inherits them. Neither weakens a check: the retry marker only stops a start from leaving a
 * change out, and the starter marker only hands the second start to the starter.
 *
 * @module @delorun/cli/changes/retry
 */
import { isChangesError, lastLeftOut, leaveOutNewestChange, readBootRecord, leaveOutNewestHarnessChange, leftOutFact, leftOutWords, newestAppliedHarnessChange, newestLeavableChange, pluginRows, SECOND_FAILURE_LINE, type ChangeEntry, type ChangeId, type LeftOutFact } from '@delorun/changes'
import type { DelorunLogger } from '@delorun/logs'
import { randomBytes } from 'node:crypto'
import { closeSync, openSync, rmSync, writeSync } from 'node:fs'
import { open, rm, type FileHandle } from 'node:fs/promises'
import { join } from 'node:path'
import { runDirectory } from '@delorun/home'
import { RuntimeStoreError } from '@delorun/runtime-store'
import type { CommandOutput, CommandResult } from '../command.ts'
import type { BootedRow } from '../delorun-bundles.ts'
import { CliError, EXIT } from '../exit.ts'
import { profileDirectory } from '../profile.ts'
import { printableText } from '../terminal-text.ts'
import { readBootMarker, recordBootExit, removeBootMarker, writeBootMarker, type BootMarker } from './boot-marker.ts'
import { runChild, startEntry } from './harness-start.ts'

export { SECOND_FAILURE_LINE }

/** Set to `1` on the second start, which leaves no change out. */
export const CHANGES_RETRY_ENV = 'DELORUN_CHANGES_RETRY'

/** Set to `detached` on a home process `delorun start` started in the background, whose starter runs the second start. */
export const CHANGES_STARTER_ENV = 'DELORUN_CHANGES_STARTER'

/** The environment a start reads its markers from. */
type Environment = Readonly<Record<string, string | undefined>>

/** The start a {@link StartRetry} is for. */
export interface StartRetryRequest {
  /** The Delorun home. */
  readonly home: string
  /** The CLI profile. */
  readonly profile: string
  /** The environment `delorun` was started with. */
  readonly env: Environment
  /** Whether this start is an update's or a rollback's successor, which never leaves a change out. */
  readonly successor: boolean
  /** Where the second start's failure line goes. */
  readonly output: CommandOutput
  /** The home process's logger, which records a failure to leave a change out. */
  readonly logger: DelorunLogger
  /** The runtime version the start runs from the runtime store, whose harness changes it may leave out; absent outside the store. */
  readonly runtime?: string
  /**
   * Registers a listener for this process's `exit` event, which records the exit code of a process that ends while its
   * Host loads; without it, nothing records one and such a start is not judged.
   */
  readonly onExit?: (listener: (code: number) => void) => void
  /**
   * Whether a probe write in the home fails with one of these codes; {@link diskRefusesWrite} by default. A disk cause
   * leaves no change out only when it does.
   */
  readonly diskRefuses?: (codes: ReadonlySet<string>) => Promise<boolean>
  /**
   * The failure this process's last-resort handler ends it for, if any (the CLI's `fatalFailure`). When it is one no
   * change causes ({@link noChangeCause}), judged as {@link StartRetry.afterFailure} judges it, the `exit` listener records
   * no code, so no judgment of the ended start leaves a change out for it.
   */
  readonly fatal?: () => { readonly error: unknown } | undefined
  /**
   * Whether a probe write in the home fails with one of these codes now, from inside the `exit` event;
   * {@link diskRefusesWriteNow} by default.
   */
  readonly diskRefusesNow?: (codes: ReadonlySet<string>) => boolean
}

/**
 * What a start's failure paths call. Only a fresh first start (`first`) checks rows and leaves a change out; the second
 * start (`retry`) prints {@link SECOND_FAILURE_LINE} when it fails; a successor (`none`) does neither.
 */
export interface StartRetry {
  /** `retry` too for a first start that left out the change of an earlier start that ended while its Host loaded. */
  readonly role: 'first' | 'retry' | 'none'
  /**
   * Judge an earlier start of the profile that ended while its Host loaded, before this start's pre-start steps: leave
   * its newest change out ({@link leaveOutEndedBoot}), print the words that name it, and run on as the second start.
   */
  readonly afterEndedBoot: () => Promise<void>
  /** Before the Host loads: record that it loads, so a process that ends meanwhile is judged from outside it. */
  readonly beforeBoot: () => Promise<void>
  /** Once the start has judged its boot itself, or the Host booted: remove that record. */
  readonly afterBoot: () => Promise<void>
  /**
   * Delorun ends this process itself: its own stop, a termination signal or a hand-over, each through the home process's
   * exit. The record that its Host loads then gets no exit code, so no start judges this end.
   */
  readonly endsItself: () => void
  /**
   * Refuse a booted Host in which a row of the plugin of the newest change Changes may leave out did not activate.
   * @param rows - the Loader's rows after startup settled.
   * @throws {CliError} naming the plugin and its rows; the caller stops the Host and calls {@link StartRetry.afterFailure}.
   */
  readonly checkRows: (rows: readonly BootedRow[]) => Promise<void>
  /**
   * Leave the newest change out after the boot failed or the booted Host was refused.
   * @param error - what the start failed with; its message is recorded.
   * @returns when nothing was left out, so the caller reports the failure as before.
   * @throws {CliError} {@link EXIT.changeLeftOut}, with the words that name the change, when a change was left out.
   */
  readonly afterFailure: (error: unknown) => Promise<void>
  /** Print {@link SECOND_FAILURE_LINE} when the second start failed. */
  readonly stopped: () => void
}

/**
 * @param error - a thrown value.
 * @returns its message, without a stack.
 */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * @param error - a thrown value.
 * @returns its words for the person: a Changes failure's detail, otherwise its message.
 */
function detailOf(error: unknown): string {
  return isChangesError(error) ? error.detail : messageOf(error)
}

/**
 * @param text - one or more lines of words.
 * @returns them escaped and wrapped for the terminal, each ending in a line break.
 */
function printed(text: string): string {
  return printableText(text).map(line => `${line}\n`).join('')
}

/** A failure no change causes, and what proves it from outside the Host. */
export interface NoChangeCause {
  /** Why no change caused it, for the log and the words. */
  readonly why: string
  /** The codes a probe write in the home must fail with for the cause to hold; absent for one the start's own code raised. */
  readonly probe?: ReadonlySet<string>
}

/** The codes of a disk with no room left, by blocks or by this user's quota. */
const NO_ROOM_CODES: ReadonlySet<string> = new Set(['ENOSPC', 'EDQUOT'])

/** The code of a file system mounted read-only. */
const READ_ONLY_CODES: ReadonlySet<string> = new Set(['EROFS'])

/**
 * Whether a start that ended while its Host loaded failed, by its exit code. Delorun's own ends record no code
 * ({@link StartRetry.endsItself}), so a recorded code is one a plugin's module or a crash ended the process with, and
 * counts whatever it is, 0 and 130 included.
 * @param code - the exit code a process ended with while its Host loaded.
 * @returns whether it is a failure a change may have caused: any code but {@link EXIT.changeLeftOut}, which a start
 *   that left its own change out ends with.
 */
export function failedWhileLoading(code: number): boolean {
  return code !== EXIT.changeLeftOut
}

/**
 * The failure the change log records for a start that ended while its Host loaded.
 * @param code - the exit code.
 * @returns what a start that ended with it while its Host loaded failed with, as the change log records it.
 */
export function endedWhileLoading(code: number): string {
  return `Delorun ended with exit code ${String(code)} while it loaded its plugins`
}

/** What the process that started a home process saw of it: who it started, when, and the code it exited with. */
export interface StartedChild {
  /** The process it started: the home process, or the signed installation that handed off to it. */
  readonly pid: number
  /** When, before it started it. */
  readonly since: Date
  /** The code it exited with. */
  readonly code: number
}

/** A start judged from outside its process: the profile, and the runtime whose harness changes it may leave out. */
export interface EndedBootRequest {
  readonly home: string
  readonly profile: string
  /** The runtime version the start runs from the runtime store; absent outside the store. */
  readonly runtime?: string | undefined
  /** Records what Delorun could not do, and why. */
  readonly warn: (what: string, error: unknown) => void
  /** The process that started it, when this process did; otherwise the start is an earlier one of the profile's. */
  readonly child?: StartedChild | undefined
}

/**
 * @param pid - a process id.
 * @returns whether a process with that id runs, which another user's process also counts as.
 */
function running(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/**
 * Whether a record of a start that ended while its Host loaded is bound to the start it names. Any process of this
 * user can write the record, a plugin's included, so a record that does not hold is not judged.
 * - For the process that started it: the record names that child, or that child as its parent (a hand-off), it was
 *   written after the child was started, and its code is the one the child exited with.
 * - For a later start: the record's process no longer runs, and the record is newer than the profile's last recorded
 *   boot, since every start judges a record before its own boot.
 * - Either way, the record is not from the future.
 * @param marker - the record, with its exit code.
 * @param request - the profile and the child, if any.
 * @returns whether it holds.
 */
async function boundToItsStart(marker: BootMarker & { readonly exit: number }, request: EndedBootRequest): Promise<boolean> {
  const at = Date.parse(marker.at)
  const { child } = request
  if (at > Date.now()) return false
  if (child !== undefined) return (marker.pid === child.pid || marker.parent === child.pid) && at >= child.since.getTime() && marker.exit === child.code
  // A process that is still exiting, or not yet reaped, counts as running: its record is overwritten at this start's boot,
  // and its change is judged at a later failure.
  if (running(marker.pid)) return false
  const boot = await readBootRecord(request.home, request.profile).catch((error: unknown) => {
    request.warn('Delorun could not read its last start\'s record, so it does not judge a start that ended while it loaded', error)
    return null
  })
  return boot !== null && (boot === undefined || Date.parse(boot.at) < at)
}

/**
 * Judge a start of the profile whose process ended while its Host loaded, from the record that start kept
 * ([boot marker](./boot-marker.ts)), when the record is bound to that start. A record whose process exited with a
 * failure ({@link failedWhileLoading}) leaves the newest change out, as the start's own failure path would have, unless
 * that change was decided after the start began to load. A bound record is judged once: it goes whatever the outcome.
 * A record with no exit code, or one that is not bound, stays until the next boot writes over it.
 *
 * What a forged record can do is bounded: it leaves out at most the newest change the person decided before it, once,
 * with the words that name it at this start and at every later one; a second record leaves nothing more out, since the
 * newest decision is then the one this left out.
 * @param request - the home, the profile, the runtime, where a failure to judge is recorded, and the child, if any.
 * @returns the change it left out, or undefined when it left nothing out.
 */
export async function leaveOutEndedBoot(request: EndedBootRequest): Promise<ChangeEntry | undefined> {
  const { home, profile, warn } = request
  const marker = await readBootMarker(home, profile).catch((error: unknown) => {
    warn('Delorun could not read whether its last start ended while it loaded', error)
    return undefined
  })
  if (marker?.exit === undefined || !(await boundToItsStart({ ...marker, exit: marker.exit }, request))) return undefined
  const ctx = { home, profile, profileDir: profileDirectory(home, profile) }
  const entry = failedWhileLoading(marker.exit)
    ? await leaveOutNewestChange(ctx, endedWhileLoading(marker.exit), request.runtime, marker.at).catch((error: unknown) => {
      warn('Delorun could not leave the newest change out after a start ended while it loaded', error)
      return undefined
    })
    : undefined
  await removeBootMarker(home, profile).catch((error: unknown) => { warn('Delorun could not remove the record of a start that ended while it loaded', error) })
  return entry
}

/**
 * The disk failures no change causes, by the code Node gives them and the words it writes for that code, which a failure
 * upstream reports in its own message carries. A change can write either, so each holds only when a probe write in the
 * home fails the same way.
 */
const DISK_CAUSES: ReadonlyArray<{ readonly code: string, readonly words: RegExp, readonly why: string, readonly probe: ReadonlySet<string> }> = [
  { code: 'ENOSPC', words: /\bENOSPC\b|no space left on device/u, why: 'a disk Delorun writes to is full', probe: NO_ROOM_CODES },
  { code: 'EDQUOT', words: /\bEDQUOT\b|disk quota exceeded/u, why: 'this user\'s disk quota is used up', probe: NO_ROOM_CODES },
  { code: 'EROFS', words: /\bEROFS\b|read-only file system/u, why: 'a disk Delorun writes to is read-only', probe: READ_ONLY_CODES },
]

/** The runtime store's codes that mean the installed release failed its check. */
const RELEASE_CHECK_CODES: ReadonlySet<string> = new Set(['RUNTIME_CHANGED', 'INSTALL_VERIFY_FAILED'])

/** How many values {@link noChangeCause} reads at most: the error, its causes and the errors aggregates hold. */
const CAUSE_READS = 64

/**
 * The cause no change makes that a failed start names, if any (contract C21, "When a start fails"): a full, over-quota
 * or read-only disk, which holds only once {@link diskRefusesWrite} agrees, or the runtime store's refusal. The error,
 * its causes and an aggregate's errors are read, each value once and at most {@link CAUSE_READS} of them, for a Node
 * `code` and the words Node writes for it, since upstream reports a plugin that did not activate in a message of its
 * own. A value whose fields throw when read counts as no cause.
 * @param error - what the start failed with.
 * @param own - failures a change made, such as a refusal of its own plugin's row: when any value read is one, the whole
 *   failure is that change's, whatever the others say.
 * @returns the cause, or undefined when a change may have caused it.
 */
export function noChangeCause(error: unknown, own?: WeakSet<object>): NoChangeCause | undefined {
  const read = new Set<unknown>()
  const pending: unknown[] = [error]
  let found: NoChangeCause | undefined
  while (pending.length > 0 && read.size < CAUSE_READS) {
    const value = pending.shift()
    if (read.has(value)) continue
    read.add(value)
    if (own !== undefined && typeof value === 'object' && value !== null && own.has(value)) return undefined
    // Without failures of a change's own to look for, the first cause found decides.
    if (found !== undefined && own === undefined) return found
    try {
      found ??= causeIn(value)
      if (value instanceof AggregateError) {
        const errors: unknown[] = value.errors
        pending.push(...errors.slice(0, CAUSE_READS))
      }
      if (value instanceof Error && value.cause !== undefined) pending.push(value.cause)
    } catch (_unreadable) {
      // A field whose getter throws is no cause; the start keeps its own words.
    }
  }
  return found
}

/**
 * @param value - one value of a failure: the error, a cause or an aggregate's error.
 * @returns the cause no change makes that it names by itself, if any.
 * @throws whatever a field's getter throws.
 */
function causeIn(value: unknown): NoChangeCause | undefined {
  if (value instanceof RuntimeStoreError) return { why: RELEASE_CHECK_CODES.has(value.code) ? 'the installed release failed its check' : `the runtime store refused the start: ${value.message}` }
  const code = typeof value === 'object' && value !== null ? (value as { readonly code?: unknown }).code : undefined
  const message = value instanceof Error ? value.message : typeof value === 'string' ? value : ''
  const disk = DISK_CAUSES.find(cause => cause.words.test(message)) ?? DISK_CAUSES.find(cause => cause.code === code)
  return disk === undefined ? undefined : { why: disk.why, probe: disk.probe }
}

/** The bytes the probe write holds: more than a record's, so a disk with no block left refuses it. */
const PROBE_BYTES = 4096

/**
 * Whether the disk that holds the profile's `run/` folder refuses a small write now: writes, flushes and removes a
 * probe file, from the process that judges the start, outside anything a change wrote.
 * @param home - the Delorun home.
 * @param profile - the CLI profile.
 * @param codes - the codes that count as refused.
 * @returns whether the write failed with one of them.
 */
export async function diskRefusesWrite(home: string, profile: string, codes: ReadonlySet<string>): Promise<boolean> {
  const path = join(runDirectory(home, profile), `.write-probe-${randomBytes(6).toString('hex')}`)
  let handle: FileHandle | undefined
  try {
    handle = await open(path, 'wx', 0o600)
    await handle.write(Buffer.alloc(PROBE_BYTES))
    await handle.sync()
    return false
  } catch (error) {
    return codes.has((error as NodeJS.ErrnoException).code ?? '')
  } finally {
    await handle?.close().catch(() => undefined)
    await rm(path, { force: true }).catch(() => undefined)
  }
}

/**
 * {@link diskRefusesWrite} without awaiting anything, for a process inside its `exit` event: writes and removes the same
 * probe file in the profile's `run/` folder, without flushing it. The exit's own record is written there the same way,
 * so a disk that stalls this probe stalls the exit anyway; a refusal that only a flush would show is missed, and the
 * start is then judged, as before #266.
 * @param home - the Delorun home.
 * @param profile - the CLI profile.
 * @param codes - the codes that count as refused.
 * @returns whether the write failed with one of them.
 */
export function diskRefusesWriteNow(home: string, profile: string, codes: ReadonlySet<string>): boolean {
  const path = join(runDirectory(home, profile), `.write-probe-${randomBytes(6).toString('hex')}`)
  let descriptor: number | undefined
  try {
    descriptor = openSync(path, 'wx', 0o600)
    writeSync(descriptor, Buffer.alloc(PROBE_BYTES))
    return false
  } catch (error) {
    return codes.has((error as NodeJS.ErrnoException).code ?? '')
  } finally {
    // The process is ending: a probe file that stays holds no record and nothing reads it, so neither step may throw.
    try {
      if (descriptor !== undefined) closeSync(descriptor)
    } catch (_unclosed) {
      // The remove below still runs.
    }
    try {
      rmSync(path, { force: true })
    } catch (_unremoved) {
      // Left behind, as above.
    }
  }
}

/** How the line of a failed start that kept its newest change begins, which a start in the background reads in the home log. */
export const KEPT_LINE_START = 'Delorun kept your latest change to '

/**
 * The line a failed start prints, and writes to the home log, when it kept its newest change because no change causes
 * the failure.
 * @param fact - the kept change, named as a left-out one is.
 * @param why - why no change caused the failure.
 * @returns the line.
 */
export function keptWords(fact: Pick<LeftOutFact, 'id' | 'plugin'>, why: string): string {
  return `${KEPT_LINE_START}${fact.plugin} (${fact.id}), since ${why}, which no change causes. If the change is the cause, leave it out: delorun changes undo ${fact.id}.`
}

/**
 * The retry part of one start of the home process. Removes both markers from this process's environment.
 * @param request - the home, the profile, the start's environment, whether it is a successor, the output and the logger.
 * @returns what the start's failure paths call.
 */
export function startRetry(request: StartRetryRequest): StartRetry {
  const { home, profile, logger } = request
  delete process.env[CHANGES_RETRY_ENV]
  delete process.env[CHANGES_STARTER_ENV]
  let role: StartRetry['role'] = request.successor ? 'none' : request.env[CHANGES_RETRY_ENV] === '1' ? 'retry' : 'first'
  let listening = false
  let ownEnd = false
  const ctx = { home, profile, profileDir: profileDirectory(home, profile) }
  /**
   * @param what - what Delorun could not do, for the log.
   * @param error - why.
   */
  const warn = (what: string, error: unknown): void => {
    logger.warn(`${what}: ${detailOf(error)}`)
  }
  const refuses = request.diskRefuses ?? (async (codes: ReadonlySet<string>) => diskRefusesWrite(home, profile, codes))
  // A refusal for a row of the change's own plugin is that change's failure, whatever its row ids say.
  const rowRefusals = new WeakSet<object>()
  /**
   * The cause no change makes that a failure names, as both the failure path and the `exit` listener judge it.
   * @param error - the failure.
   * @returns the cause, or undefined for a failure a change may cause: one that is or holds, as a cause or among an
   *   aggregate's errors, a refusal for its own plugin's row.
   */
  const causeOf = (error: unknown): NoChangeCause | undefined => noChangeCause(error, rowRefusals)
  /**
   * Whether the last-resort handler ends this process for a cause no change makes, judged now as
   * {@link StartRetry.afterFailure} judges it: a disk cause holds only when a probe write fails the same way.
   * @returns whether the `exit` listener records no code.
   */
  const endedForNoChangeCause = (): boolean => {
    const fatal = request.fatal?.()
    const cause = fatal === undefined ? undefined : causeOf(fatal.error)
    if (cause === undefined) return false
    return cause.probe === undefined || (request.diskRefusesNow ?? (codes => diskRefusesWriteNow(home, profile, codes)))(cause.probe)
  }
  return {
    get role() {
      return role
    },
    async afterEndedBoot() {
      if (role !== 'first') return
      const entry = await leaveOutEndedBoot({ home, profile, runtime: request.runtime, warn })
      if (entry === undefined) return
      request.output.stderr(printed(leftOutWords(leftOutFact(entry))))
      role = 'retry'
    },
    async beforeBoot() {
      if (role !== 'first') return
      if (!listening && request.onExit !== undefined) {
        listening = true
        const pid = process.pid
        request.onExit((code) => {
          if (!ownEnd && !endedForNoChangeCause()) recordBootExit(home, profile, pid, code)
        })
      }
      await writeBootMarker(home, profile, { pid: process.pid, parent: process.ppid }, new Date()).catch((error: unknown) => {
        warn('Delorun could not record that its Host loads, so a start that ends while it loads leaves nothing out', error)
      })
    },
    async afterBoot() {
      if (role !== 'first') return
      await removeBootMarker(home, profile).catch((error: unknown) => {
        warn('Delorun could not remove the record that its Host loads', error)
      })
    },
    endsItself() {
      ownEnd = true
    },
    async checkRows(rows) {
      if (role !== 'first') return
      const newest = await newestLeavableChange(ctx, request.runtime).catch((error: unknown) => {
        warn('Delorun could not read which change it would leave out', error)
        return undefined
      })
      // A change to the harness itself has no rows of its own; the start's failure decides it.
      if (newest === undefined || newest.kind === 'harness-edit') return
      const plugin = newest.subject.plugin!
      const inactive = pluginRows(plugin, rows).filter(row => !row.disabled && row.state !== 'active')
      if (inactive.length > 0) {
        const refusal = new CliError(EXIT.failed, `${plugin} did not load: ${inactive.map(row => `row ${row.id} is ${row.state}`).join(', ')}`)
        rowRefusals.add(refusal)
        throw refusal
      }
    },
    async afterFailure(error) {
      if (role !== 'first') return
      const cause = causeOf(error)
      if (cause !== undefined && (cause.probe === undefined || await refuses(cause.probe))) {
        const kept = await newestLeavableChange(ctx, request.runtime).catch((readError: unknown) => {
          warn('Delorun could not read which change it kept', readError)
          return undefined
        })
        if (kept === undefined) {
          logger.warn(`Delorun left no change out after the start failed, since no change causes this: ${cause.why}`)
          return
        }
        // In the log too: a start in the background reads it there, since its process has no terminal.
        const words = keptWords(leftOutFact(kept), cause.why)
        logger.warn(words)
        request.output.stderr(printed(words))
        return
      }
      const entry = await leaveOutNewestChange(ctx, messageOf(error), request.runtime).catch((leaveError: unknown) => {
        warn('Delorun could not leave the newest change out after the start failed', leaveError)
        return undefined
      })
      if (entry !== undefined) throw new CliError(EXIT.changeLeftOut, leftOutWords(leftOutFact(entry)))
    },
    stopped() {
      if (role === 'retry') request.output.stderr(`${SECOND_FAILURE_LINE}\n`)
    },
  }
}

/** The foreground start the second start repeats. */
export interface ForegroundRequest {
  /** The CLI profile. */
  readonly profile: string
  /** Whether the studio opens once Delorun runs. */
  readonly open: boolean
  /** Where the words go. */
  readonly output: CommandOutput
  /** The environment `delorun` was started with. */
  readonly env: Environment
}

/**
 * How the second foreground start runs: `delorun start --foreground` with {@link CHANGES_RETRY_ENV} set.
 * @param request - the profile, the studio choice and the environment.
 * @returns the command's result.
 */
export type ForegroundRelaunch = (request: ForegroundRequest) => Promise<CommandResult>

/**
 * Run a foreground start, and when it left a change out, print the words that name it and run the second start. A
 * home process `delorun start` started in the background lets its starter run the second start instead.
 * @param request - the profile, the studio choice, the output and the environment.
 * @param start - the first start.
 * @param relaunch - the second start; {@link relaunchForeground} in a real start.
 * @returns the first start's result, or the second start's.
 * @throws what the first start threw, unless it left a change out in the terminal.
 */
export async function retryForeground(request: ForegroundRequest, start: () => Promise<CommandResult>, relaunch: ForegroundRelaunch): Promise<CommandResult> {
  try {
    return await start()
  } catch (error) {
    if (!(error instanceof CliError) || error.exit !== EXIT.changeLeftOut || request.env[CHANGES_STARTER_ENV] === 'detached') throw error
    request.output.stderr(printed(error.message))
    return relaunch(request)
  }
}

/**
 * Run the second foreground start in a child process with this terminal: `delorun start --foreground` for the same
 * profile, with `--open` when the first start opened the studio, and {@link CHANGES_RETRY_ENV} set. The child is the
 * signed installation's `delorun` ([harness start](./harness-start.ts)), never a composed tree's, so the signed code
 * composes the harness again without a harness change the first start left out. This process forwards `SIGTERM` and
 * `SIGHUP` to it and leaves `SIGINT`, which the terminal sends to both, to the child.
 * @param request - the profile, the studio choice and the environment `delorun` was started with.
 * @param command - the command's entry point, Node's options, such as a source checkout's loader, and the Node
 *   executable; this process's by default, mapped to the signed installation by {@link startEntry}.
 * @returns `undefined`, with this process's exit code set to the child's, or to {@link EXIT.failed} when a signal ended
 *   it.
 * @throws {CliError} when the entry point is unknown or the child cannot be started.
 */
export function relaunchForeground(request: ForegroundRequest, command: { readonly entry: string | undefined, readonly execArgv: readonly string[], readonly node?: string } = { entry: process.argv[1], execArgv: process.execArgv }): Promise<CommandResult> {
  const { entry, execArgv } = command
  if (entry === undefined) return Promise.reject(new CliError(EXIT.failed, 'delorun: the command\'s own entry point is unknown, so Delorun cannot start again without the change'))
  const signed = startEntry({ node: command.node ?? process.execPath, entry })
  return runChild(
    { node: signed.node, args: [...execArgv, signed.entry, 'start', '--foreground', '--profile', request.profile, ...request.open ? ['--open'] : []] },
    { ...request.env, [CHANGES_RETRY_ENV]: '1' },
    'inherit',
    'delorun: Delorun could not start again without the change',
  )
}

/** How one background start ended. */
export type DetachedOutcome =
  /** The home process reported `running`. */
  | { readonly kind: 'running' }
  /**
   * It exited before it ran, with this code; `report` is the failed start's words, which the starter prints when it does
   * not start again, and `started` the process it started and when.
   */
  | { readonly kind: 'exited', readonly code: number | null, readonly report?: string, readonly started?: Omit<StartedChild, 'code'> }
  /** It did not report `running` in time. */
  | { readonly kind: 'timeout' }

/**
 * Start the home process in the background, and when it exited with {@link EXIT.changeLeftOut}, print the words that
 * name the change it left out and start it once more without it. A start that ended while its Host loaded is judged
 * here, outside it ({@link leaveOutEndedBoot}): an earlier one before the first launch, this one after its child exited;
 * when that leaves a change out, the words name it and the home process starts as the second start.
 * @param request - the home, the profile and the output.
 * @param launch - starts the home process detached with these variables added and waits for it.
 * @param judge - judges a start that ended while its Host loaded, the child this process started when it names one,
 *   and returns the change it left out; {@link endedBootJudge} in a real start.
 * @returns {@link EXIT.ok} when a start runs, otherwise {@link EXIT.failed}.
 */
export async function retryDetached(request: { readonly home: string, readonly profile: string, readonly output: CommandOutput }, launch: (variables: Readonly<Record<string, string>>) => Promise<DetachedOutcome>, judge: (child?: StartedChild) => Promise<LeftOutFact | undefined> = () => Promise.resolve(undefined)): Promise<CommandResult> {
  const second = async (): Promise<CommandResult> => {
    const outcome = await launch({ [CHANGES_STARTER_ENV]: 'detached', [CHANGES_RETRY_ENV]: '1' })
    if (outcome.kind === 'running') return EXIT.ok
    if (outcome.kind === 'exited' && outcome.report !== undefined) request.output.stderr(outcome.report)
    request.output.stderr(`${SECOND_FAILURE_LINE}\n`)
    return EXIT.failed
  }
  const earlier = await judge()
  if (earlier !== undefined) {
    request.output.stderr(printed(leftOutWords(earlier)))
    return second()
  }
  const first = await launch({ [CHANGES_STARTER_ENV]: 'detached' })
  if (first.kind === 'running') return EXIT.ok
  if (first.kind !== 'exited') return EXIT.failed
  if (first.code === EXIT.changeLeftOut) {
    const left = await lastLeftOut(request.home, request.profile).catch((error: unknown) => {
      // The words come from the change log; the second start still runs, and its notice names the change.
      request.output.stderr(printed(`Delorun left a change out but could not read which: ${detailOf(error)}`))
      return undefined
    })
    if (left !== undefined) request.output.stderr(printed(leftOutWords(left)))
    return second()
  }
  const ended = first.code === null || first.started === undefined ? undefined : await judge({ ...first.started, code: first.code })
  if (ended !== undefined) {
    request.output.stderr(printed(leftOutWords(ended)))
    return second()
  }
  if (first.report !== undefined) request.output.stderr(first.report)
  return EXIT.failed
}

/**
 * The judge a real background start passes to {@link retryDetached}.
 * @param request - the home, the profile, the runtime the start runs from the store, if any, and the output, which a
 *   failure to judge is printed to.
 * @returns the judge.
 */
export function endedBootJudge(request: { readonly home: string, readonly profile: string, readonly runtime?: string | undefined, readonly output: CommandOutput }): (child?: StartedChild) => Promise<LeftOutFact | undefined> {
  return async (child) => {
    const entry = await leaveOutEndedBoot({ ...request, child, warn: (what, error) => { request.output.stderr(printed(`${what}: ${detailOf(error)}`)) } })
    return entry === undefined ? undefined : leftOutFact(entry)
  }
}

/**
 * After the composed tree's `delorun` ran its start and exited with a failure, judge that start from this process: when
 * it ended while its Host loaded ({@link leaveOutEndedBoot}) and left a change out, print the words that name the change
 * and return the second start's environment, which carries {@link CHANGES_RETRY_ENV}. A second start, and a home process
 * `delorun start` started in the background, whose starter judges it, judge nothing here.
 * @param request - the home, the profile, the environment `delorun` was started with, the output, and the runtime,
 *   read only when the child left a record with a code.
 * @param code - the code the child exited with.
 * @param since - when, before it handed off, this process started the child, whose record names this process as its
 *   parent.
 * @returns the second start's environment, or undefined when nothing was left out.
 */
export async function retryEndedHandOff(request: { readonly home: string, readonly profile: string, readonly env: Environment, readonly output: CommandOutput, readonly runtime: () => string | undefined }, code: number | undefined, since: Date): Promise<Environment | undefined> {
  const { home, profile, env, output } = request
  if (code === undefined || !failedWhileLoading(code) || env[CHANGES_RETRY_ENV] === '1' || env[CHANGES_STARTER_ENV] === 'detached') return undefined
  // A child that left no record with a code ended outside its Host's load; the judgement below reads it again.
  if ((await readBootMarker(home, profile).catch(() => undefined))?.exit === undefined) return undefined
  const fact = await endedBootJudge({ home, profile, output, runtime: request.runtime() })({ pid: process.pid, since, code })
  if (fact === undefined) return undefined
  output.stderr(printed(leftOutWords(fact)))
  return { ...env, [CHANGES_RETRY_ENV]: '1' }
}

/**
 * The words of a start whose composed tree's `delorun` failed before its start ran and that leaves no harness change
 * out: how to undo the newest change to Delorun itself, and how to run the installed release without any.
 * @param id - the runtime's newest applied harness change, when there is one.
 * @returns the lines, joined by line breaks, without a final one.
 */
export function harnessFailureWords(id: ChangeId | undefined): string {
  return [
    'Delorun did not start with your changes to Delorun itself.',
    id === undefined ? 'See them with: delorun changes list.' : `To undo the newest one: delorun changes undo ${id}.`,
    'To start the installed release without any of them: delorun changes edit-harness --discard.',
  ].join('\n')
}

/** What a start does after the composed tree's `delorun` failed before its start ran. */
export type HandOffRetry =
  /** Start once more with this environment, which carries {@link CHANGES_RETRY_ENV}. */
  | { readonly kind: 'again', readonly env: Environment }
  /** End with this exit code. */
  | { readonly kind: 'stop', readonly code: number }

/**
 * Leave the runtime's newest harness change out after the composed tree's `delorun` exited with a failure before its
 * start ran. A start marked with {@link CHANGES_RETRY_ENV} leaves nothing out; a home process `delorun start` started in
 * the background ends with {@link EXIT.changeLeftOut} and lets its starter name the change and start again.
 * @param request - the home, the environment `delorun` was started with and the output.
 * @param failed - the runtime the start runs and the child's exit code.
 * @returns `again` with the second start's environment, or `stop` with the exit code.
 */
export async function retryHandOff(request: { readonly home: string, readonly env: Environment, readonly output: CommandOutput }, failed: { readonly runtime: string, readonly code: number }): Promise<HandOffRetry> {
  const { home, env, output } = request
  if (env[CHANGES_RETRY_ENV] !== '1') {
    const failure = `Delorun's harness with your changes exited with code ${String(failed.code)} while it loaded, before it started`
    const entry = await leaveOutNewestHarnessChange(home, failed.runtime, failure).catch((error: unknown) => {
      output.stderr(printed(`Delorun could not leave the newest change to Delorun itself out: ${detailOf(error)}`))
      return undefined
    })
    if (entry !== undefined) {
      if (env[CHANGES_STARTER_ENV] === 'detached') return { kind: 'stop', code: EXIT.changeLeftOut }
      output.stderr(printed(leftOutWords(leftOutFact(entry))))
      return { kind: 'again', env: { ...env, [CHANGES_RETRY_ENV]: '1' } }
    }
  }
  const applied = await newestAppliedHarnessChange(home, failed.runtime).catch((_unreadable: unknown) => {
    // A harness log Delorun cannot read names no change; the words then point to `delorun changes list`, which says why.
    return undefined
  })
  output.stderr(printed(harnessFailureWords(applied?.id)))
  return { kind: 'stop', code: failed.code }
}
