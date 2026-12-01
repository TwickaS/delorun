/**
 * The restart (contract C19, "The restart"): the home process starts a successor on the runtime it already runs, so a
 * change to Delorun itself that the person applied or undid runs, and keeps its own Host when the successor fails.
 *
 * It is its own path beside the update handshake and shares only the chat gate, the Host's stop and boot, the successor
 * start and C3's health check with it. It writes no runtime pointer, moves no update record or stash, commits no
 * session-data copy and runs no retention: the successor's handover line has the type `restart`, and a successor of a
 * restart settles no update record. It refuses while an update or a rollback runs, while the update record is in any
 * phase but `committed` (which it never reads further or writes), and while another restart runs.
 *
 * The order: `waiting` holds the gate (new turns are refused, as an update's `waiting` refuses them), cancels the
 * running chats when asked, or with `resumeChats` pauses them at safe points and writes them to the profile's
 * `suspended-chats.json` (L385), and waits for none to run within its bound; a wait that ends without a new Host,
 * or a cancel that lands while the record is written, removes the record and continues the paused chats in this one.
 * While it pauses chats, its view names each running top-level chat with what it waits for, and once the resume bound
 * ({@link RESUME_BOUND_S}) has passed with something not paused, the person may keep waiting another bound or stop what
 * has not paused ({@link RestartControl.stopUnpaused}); the paused chats stay paused either way.
 * The record names this process's start id and the successor's, the runtime and the time, and where each chat's log
 * ended; a Host continues them only when it is one of those two processes, on that runtime, within ten minutes, and
 * only while each log still ends there. The successor continues none before it has passed its health check and taken
 * over, and removes the record only then; until then a failed successor leaves the record to this process's Host,
 * which boots again and continues them. `starting` stops the Host, starts the
 * successor and holds it to H1 to H5 with no plugin named, against this Host's own failed rows, rows and sandbox
 * protection, so any plugin the successor disables at boot beyond those already disabled fails it. On `ready` the lock
 * goes to the successor and this process ends. On any failure the successor's process group is killed, this process's
 * Host boots again, and {@link RestartSupport.leaveOut} leaves the newest harness change out when the successor carried
 * one this Host does not run. A Host that does not boot again stops this process, as after a failed update's switch.
 *
 * @module @delorun/home-process/restart
 */
import { randomBytes } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { brandString } from '@deepseek-ai/dsh-brand'
import { RUN_ENTRIES, type RuntimeVersion, type StartId } from '@delorun/contract-home-layout'
import type { HomeProcessState } from '@delorun/contract-home-process'
import { runDirectory, writeProtectedFile } from '@delorun/home'
import type { DelorunLogger } from '@delorun/logs'
import { HomeProcessError } from './errors.ts'
import type { HandoverLine, Successor } from './handover.ts'
import { readJournal } from './journal.ts'
import type { BootRow, ChatGate, HealthExpectations, HostProtection, RestartPreflight } from './seams.ts'

/** The change a failed restart left out. */
export interface LeftOutChange {
  /** Its id in the harness's change log. */
  readonly id: string
  /** Its file, relative to the runtime, under `app/`. */
  readonly file: string
}

/** What a restart needs beyond the home process: the leave-out after a failed successor, which Changes owns. */
export interface RestartSupport {
  /**
   * Leave the runtime's newest harness change out after a successor failed, when it is a change the running Host does
   * not run.
   * @param failure - why the successor failed, for the change log.
   * @returns the change left out, or undefined when none was.
   */
  leaveOut(failure: string): Promise<LeftOutChange | undefined>
}

/** Why a restart ended without a new Host. */
export type RestartFailureReason =
  /** The successor exited, failed or did not answer within its health check. */
  | 'health'
  /** Chats still ran when the wait's bound passed; nothing was stopped. */
  | 'chats'
  /** The Host did not stop for the switch; nothing was started and the Host runs again. */
  | 'host'
  /**
   * The profile changed during the wait into one the successor could not boot, or with a weaker sandbox; nothing was
   * stopped, and the chats the wait paused continue in this Host (#368).
   */
  | 'profile'

/** The restart as the studio reads it. */
export type RestartView =
  | { readonly kind: 'idle' }
  | {
    readonly kind: 'restarting'
    /** RFC 3339 UTC time it began. */
    readonly since: string
    /** `waiting`: the Host answers and refuses new turns; `starting`: no Host answers until the successor or this one runs. */
    readonly phase: 'waiting' | 'starting'
    /** The chats it waits for now. */
    readonly runningChats: number
    /** While `waiting`, the top-level chats it waits for, at most {@link RESTART_CHATS_SHOWN}; absent without a Host's view. */
    readonly chats?: readonly RestartChat[]
    /** The top-level chats beyond those in {@link chats}. */
    readonly moreChats?: number
    /** While `waiting`, the helpers and background jobs it waits for: running work that is not a chat the person continues. */
    readonly others?: number
    /**
     * True once the resume bound has passed while a restart that pauses chats still waits: the person may keep waiting
     * ({@link RestartControl.keepWaiting}) or stop what has not paused ({@link RestartControl.stopUnpaused}).
     */
    readonly overdue?: boolean
  }
  | {
    readonly kind: 'failed'
    /** RFC 3339 UTC time it ended. */
    readonly at: string
    /** Why, in the person's words, without a path under the home. */
    readonly failure: string
    readonly reason: RestartFailureReason
    /** The change it left out, when it left one out. */
    readonly leftOut?: LeftOutChange
  }

/** How a restart treats running chats. */
export interface RestartRequest {
  /** Cancel running turns and background jobs instead of waiting for them. */
  readonly stopChats: boolean
  /** The longest wait for running chats, in seconds, and the bound of the Host's stop. */
  readonly drainTimeoutS: number
  /**
   * Pause running top-level turns at their next safe point and continue them on the new Host, instead of waiting for
   * them to end (L385). Helpers and background jobs are still waited for. Ignored with {@link stopChats}.
   */
  readonly resumeChats?: boolean
  /**
   * With {@link resumeChats}, how long the restart waits before its view says it is overdue, in seconds;
   * {@link RESUME_BOUND_S} by default. It does not end the wait, which {@link drainTimeoutS} bounds.
   */
  readonly resumeBoundS?: number
}

/** How long a restart that pauses chats waits for them to pause before the person is asked, in seconds (L385). */
export const RESUME_BOUND_S = 60

/** The most top-level chats a restart's view names; the rest are counted. */
export const RESTART_CHATS_SHOWN = 20

/** A top-level chat a restart waits for, as its view names it. */
export interface RestartChat {
  /** The chat's session id. */
  readonly id: string
  /** Its title, when it has one. */
  readonly title?: string
  /**
   * What the restart waits for: `paused`, at a safe point or already stopped there, to continue after the restart;
   * `finishing-step`, until its step reaches a safe point; `running`, until it ends, for a restart that pauses no chat.
   */
  readonly state: 'paused' | 'finishing-step' | 'running'
}

/** What a restart waits for now, as the Host's chats say. */
export interface ChatWaits {
  /** Every running or paused top-level chat. */
  readonly chats: readonly RestartChat[]
  /** The helpers and background jobs that run. */
  readonly others: number
}

/**
 * @param home - the Delorun home.
 * @param profile - the profile.
 * @returns the path of the profile's record of the chats a restart suspended, which the next Host reads, marks and
 *   removes before its first row mounts.
 */
export function suspendedChatsPath(home: string, profile: string): string {
  return join(runDirectory(home, profile), RUN_ENTRIES.suspendedChats)
}

/** One chat a restart suspended, and where its log ended, which a continuation must find again. */
export interface SuspendedChat {
  /** The chat's session id. */
  readonly id: string
  /** The open turn. */
  readonly turn: number
  /** The turn's last closed step. */
  readonly step: number
  /** The seq of the log's last event when the turn was suspended. */
  readonly lastSeq: number
}

/** The record of the chats a restart suspended, bound to that restart. */
export interface SuspendedChatsRecord {
  readonly v: 1
  /** The start id of the home process that wrote it, whose Host boots again when the successor fails. */
  readonly writer: string
  /** The runtime version the writer runs: a restart's successor runs it too, an update's runs {@link version}. */
  readonly writerVersion: string
  /** The start id the restart or update gave its successor. */
  readonly successor: string
  /** The runtime version the successor runs. */
  readonly version: string
  /** RFC 3339 UTC time it was written. */
  readonly writtenAt: string
  readonly chats: readonly SuspendedChat[]
}

/** The most chats one record names; a longer record is not read. */
export const SUSPENDED_CHATS_LIMIT = 1000

/** The longest a record stays usable after it was written: ten minutes (L385, the #345 review). */
export const SUSPENDED_CHATS_MAX_AGE_MS = 10 * 60 * 1000

/** A chat id a record may name: no path separator, no control character, at most 200 characters. */
const CHAT_ID = /^[\w.:-]{1,200}$/u

/**
 * Read a record of suspended chats.
 * @param text - the record file's text.
 * @returns the record.
 * @throws {Error} when it is not a well-formed version 1 record.
 */
export function parseSuspendedChatsRecord(text: string): SuspendedChatsRecord {
  const value: unknown = JSON.parse(text)
  const record = value as Partial<SuspendedChatsRecord> | null
  if (typeof record !== 'object' || record === null || Array.isArray(record)) throw new Error('the record is not an object')
  if (record.v !== 1) throw new Error('the record is not version 1')
  for (const key of ['writer', 'writerVersion', 'successor', 'version', 'writtenAt'] as const) {
    if (typeof record[key] !== 'string' || record[key] === '') throw new Error(`the record has no ${key}`)
  }
  if (Number.isNaN(Date.parse(record.writtenAt as string))) throw new Error('the record\'s time is not a time')
  const chats: unknown = record.chats
  if (!Array.isArray(chats) || chats.length > SUSPENDED_CHATS_LIMIT) throw new Error(`the record does not list at most ${String(SUSPENDED_CHATS_LIMIT)} chats`)
  for (const chat of chats as Array<Partial<SuspendedChat> | null>) {
    if (typeof chat !== 'object' || chat === null || typeof chat.id !== 'string' || !CHAT_ID.test(chat.id)) throw new Error('the record names a chat that is not a chat id')
    for (const key of ['turn', 'step', 'lastSeq'] as const) {
      if (!Number.isSafeInteger(chat[key]) || (chat[key] as number) < 0) throw new Error(`the record's chat ${chat.id} has no ${key}`)
    }
  }
  return record as SuspendedChatsRecord
}

/**
 * Write the profile's record of suspended chats, stamped with the time now, before the Host that ran them stops.
 * @param home - the Delorun home.
 * @param profile - the profile.
 * @param record - the processes and runtimes it binds, and the chats.
 */
export async function writeSuspendedChats(home: string, profile: string, record: Omit<SuspendedChatsRecord, 'v' | 'writtenAt'>): Promise<void> {
  const full: SuspendedChatsRecord = { v: 1, ...record, writtenAt: new Date().toISOString() }
  await writeProtectedFile(suspendedChatsPath(home, profile), JSON.stringify(full))
}

/**
 * Continue in the running Host the chats a restart or an update suspended, after removing their record. A record that
 * cannot be removed is logged and the chats continue anyway: each record entry is bound to where its log ended, which
 * a continued turn moves past, so a later Host that reads the record continues none of them a second time.
 * @param where - the home, profile and logger of the home process.
 * @param gate - the running Host's chats.
 * @param ids - the suspended chats.
 * @param what - `restart` or `update`, for the log.
 */
export async function continueSuspendedHere(where: { readonly home: string, readonly profile: string, readonly logger: DelorunLogger }, gate: ChatGate | undefined, ids: readonly string[], what: string): Promise<void> {
  const { logger } = where
  await rm(suspendedChatsPath(where.home, where.profile), { force: true }).catch((error: unknown) => {
    logger.error(`${what}: the suspended chats' record could not be removed; their logs move past it as they continue`, { err: error })
  })
  await gate?.resumeSuspended?.(ids).catch((error: unknown) => { logger.error(`${what}: the suspended chats did not continue`, { err: error }) })
}

/** How a restart ended. */
export type RestartOutcome =
  /** The successor took over; this process ends. */
  | { readonly outcome: 'restarted' }
  /** This process's Host runs; {@link RestartView}'s `failed` says why. */
  | { readonly outcome: 'kept', readonly reason: RestartFailureReason }
  /** The wait was cancelled; nothing changed. */
  | { readonly outcome: 'cancelled' }

/** The restart as the Host and the update channel drive it. */
export interface RestartControl {
  /**
   * The restart now, or the last one's failure.
   * @returns the view.
   */
  view(): RestartView
  /**
   * The running chats a restart would wait for now.
   * @returns their number; 0 while no Host runs.
   */
  runningChats(): number
  /**
   * Begin a restart. Refusals come before anything changes; once begun, the restart runs on after this returns, so a
   * studio request is answered before its Host stops.
   * @param request - how running chats are treated.
   * @returns the chats it waits for, and the outcome once it has ended.
   * @throws {HomeProcessError} `RESTART_IN_PROGRESS` while a restart runs; `UPDATE_IN_PROGRESS` while an update or a
   *   rollback runs, the update record is in a phase other than `committed`, or the home process is not `running`;
   *   `NO_RUNTIME_STORE` without the runtime store.
   */
  begin(request: RestartRequest): Promise<{ readonly runningChats: number, readonly done: Promise<RestartOutcome> }>
  /**
   * End a restart that still waits for running chats.
   * @returns whether one was waiting; false once it is `starting` or when none runs.
   */
  cancel(): Promise<boolean>
  /**
   * Keep waiting for chats to pause: the view is no longer overdue, and becomes overdue again once another resume bound
   * passes. The wait still ends at its own bound.
   * @returns whether a restart that pauses chats was waiting.
   */
  keepWaiting(): boolean
  /**
   * Stop what a restart that pauses chats still waits for: each top-level turn not at a safe point, each helper and
   * each background job, cancelled as `stopChats` cancels them. Paused chats stay paused and continue after the
   * restart; a stopped turn ends and does not.
   * @returns whether a restart that pauses chats was waiting.
   */
  stopUnpaused(): Promise<boolean>
  /** Forget the last restart's failure, as the next decision about a change to Delorun itself does. */
  clearFailure(): void
}

/** What a restart needs from the home process it runs in. */
export interface RestartSubject {
  /** The version this process runs. */
  readonly running: RuntimeVersion
  /** This process's start id, which the record of suspended chats names. */
  readonly startId: StartId
  /** The resolved Delorun home. */
  readonly home: string
  /** The CLI profile. */
  readonly profile: string
  /** The update record's path. */
  readonly journal: string
  /** The home process's logger. */
  readonly logger: DelorunLogger
  /**
   * The home process's state.
   * @returns it.
   */
  state(): HomeProcessState
  /**
   * Set the home process's state.
   * @param state - the new state.
   */
  setState(state: HomeProcessState): void
  /**
   * Whether an update, a prepare or a rollback runs.
   * @returns true while one runs.
   */
  updating(): boolean
  /**
   * The running Host's chats.
   * @returns the gate, or undefined while no Host runs.
   */
  chats(): ChatGate | undefined
  /** @returns the rows that were disabled or did not load when the running Host booted. */
  failedRows(): readonly BootRow[]
  /** @returns every row the running Host had at boot. */
  rows(): readonly BootRow[]
  /** @returns the sandbox protection the running Host booted with. */
  protection(): HostProtection | undefined
  /**
   * Check the profile the successor would boot, before anything pauses or stops.
   * @returns what the running Host's preflight found, or undefined while it has none.
   */
  preflight(): Promise<RestartPreflight | undefined>
  /**
   * Stop the Host, keeping this process.
   * @param limitS - the longest wait, in seconds.
   * @throws {HomeProcessError} `HOST_STOP_FAILED` when its teardown failed or overran.
   */
  suspend(limitS: number): Promise<void>
  /**
   * Boot this process's Host again; a boot that fails stops this process.
   * @throws the boot's failure, after this process was told to stop.
   */
  resume(): Promise<void>
  /**
   * Start the successor with a handover line.
   * @param handover - the line.
   * @returns the successor.
   * @throws {Error} without the runtime store.
   */
  startSuccessor(handover: HandoverLine): Successor
  /**
   * Hand the lock to the successor.
   * @param successor - the successor.
   * @param startId - its start id.
   * @param to - the version it runs.
   */
  handOver(successor: Successor, startId: StartId, to: RuntimeVersion): void
  /**
   * Hand the channel to a successor that took the lock, and end this process.
   * @param successor - the successor.
   * @returns when this process was told to exit.
   */
  finish(successor: Successor): Promise<void>
}

/** A wait that ended before every chat did. */
class WaitEnded extends Error {
  readonly reason: 'cancelled' | 'timeout'

  /** @param reason - why it ended. */
  constructor(reason: 'cancelled' | 'timeout') {
    super(reason)
    this.reason = reason
  }
}

/** The words of a failed restart, by reason; a successor's health criterion is added to `health`'s. */
const FAILURE_WORDS: Readonly<Record<RestartFailureReason, string>> = {
  health: 'Delorun did not start with the changes, so it kept running as before',
  chats: 'chats were still running when the wait ended, so Delorun did not restart',
  host: 'Delorun could not stop to restart, so it kept running as before',
  profile: 'the profile changed while Delorun waited into one it could not restart with, so it kept running as before',
}

/** One restart at a time for one home process. */
export class Restart implements RestartControl {
  private current: RestartView = { kind: 'idle' }
  private waiting: AbortController | undefined
  private settled: Promise<unknown> = Promise.resolve()
  /** While a restart that pauses chats waits: its resume bound, and the timer that marks it overdue. */
  private bound: { readonly seconds: number, timer: ReturnType<typeof setTimeout> } | undefined
  private overdue = false

  private readonly subject: RestartSubject
  private readonly support: RestartSupport | undefined

  /**
   * @param subject - the home process.
   * @param support - the leave-out after a failed successor, or undefined without the runtime store.
   */
  constructor(subject: RestartSubject, support: RestartSupport | undefined) {
    this.subject = subject
    this.support = support
  }

  /** @inheritdoc */
  view(): RestartView {
    if (this.current.kind !== 'restarting') return this.current
    const view = { ...this.current, runningChats: this.runningChats() }
    const waits = view.phase === 'waiting' ? this.subject.chats()?.waits?.() : undefined
    if (waits === undefined) return view
    const chats = waits.chats.slice(0, RESTART_CHATS_SHOWN)
    const more = waits.chats.length - chats.length
    return { ...view, chats, ...more > 0 ? { moreChats: more } : {}, others: waits.others, ...this.overdue ? { overdue: true } : {} }
  }

  /** @inheritdoc */
  runningChats(): number {
    return this.subject.chats()?.running() ?? 0
  }

  /** Whether a restart runs. */
  get running(): boolean {
    return this.current.kind === 'restarting'
  }

  /** @inheritdoc */
  async begin(request: RestartRequest): Promise<{ readonly runningChats: number, readonly done: Promise<RestartOutcome> }> {
    if (this.running) throw new HomeProcessError('RESTART_IN_PROGRESS', 'Delorun is already restarting')
    if (this.support === undefined) throw new HomeProcessError('NO_RUNTIME_STORE', 'Delorun runs from a source checkout, which it cannot restart itself; stop it and start it again')
    if (this.subject.updating()) throw new HomeProcessError('UPDATE_IN_PROGRESS', 'an update or rollback is running; restart once it has ended')
    if (this.subject.state() !== 'running') throw new HomeProcessError('UPDATE_IN_PROGRESS', `the home process is ${this.subject.state()}`)
    const record = await readJournal(this.subject.journal)
    if (record !== undefined && record.phase !== 'committed') throw new HomeProcessError('UPDATE_IN_PROGRESS', `an update is recorded in its ${record.phase} phase; restart once it has ended`)
    // A profile the successor cannot boot, or whose sandbox is weaker, is refused here, while this Host still runs: after
    // the stop, the same refusal would stop this process too when its own Host cannot boot again (#368).
    const preflight = await this.checkProfile('begin')
    if (preflight?.kind === 'refused') throw new HomeProcessError('RESTART_PROFILE_REFUSED', preflight.detail)
    const namedRows = preflight?.namedRows ?? []
    // Checked again after the reads: another request may have begun meanwhile.
    if (this.running) throw new HomeProcessError('RESTART_IN_PROGRESS', 'Delorun is already restarting')
    if (this.subject.updating() || this.subject.state() !== 'running') throw new HomeProcessError('UPDATE_IN_PROGRESS', 'an update or rollback is running; restart once it has ended')
    const runningChats = this.runningChats()
    this.current = { kind: 'restarting', since: new Date().toISOString(), phase: 'waiting', runningChats }
    const cancellation = new AbortController()
    this.waiting = cancellation
    const done = this.run(request, cancellation.signal, namedRows)
    this.settled = done.then(() => undefined, () => undefined)
    return { runningChats, done }
  }

  /** @inheritdoc */
  async cancel(): Promise<boolean> {
    const waiting = this.waiting
    if (waiting === undefined) return false
    waiting.abort(new WaitEnded('cancelled'))
    await this.settled
    return true
  }

  /** @inheritdoc */
  keepWaiting(): boolean {
    if (this.bound === undefined) return false
    this.arm(this.bound.seconds)
    return true
  }

  /** @inheritdoc */
  async stopUnpaused(): Promise<boolean> {
    const bound = this.bound
    if (bound === undefined) return false
    this.subject.logger.info('restart: stopping what has not paused', { data: { chats: this.runningChats() } })
    await this.subject.chats()?.stopUnpaused?.()
    // A turn that does not end at once is asked about again after another bound.
    if (this.bound === bound) this.arm(bound.seconds)
    return true
  }

  /** @inheritdoc */
  clearFailure(): void {
    if (this.current.kind === 'failed') this.current = { kind: 'idle' }
  }

  /**
   * Start, or start again, the resume bound of a restart that pauses chats: the view is not overdue until it passes.
   * @param seconds - the bound.
   */
  private arm(seconds: number): void {
    if (this.bound !== undefined) clearTimeout(this.bound.timer)
    this.overdue = false
    this.bound = { seconds, timer: setTimeout(() => { this.overdue = true }, seconds * 1000) }
  }

  /** End the resume bound once the wait has ended. */
  private disarm(): void {
    if (this.bound !== undefined) clearTimeout(this.bound.timer)
    this.bound = undefined
    this.overdue = false
  }

  /**
   * Ask the Host to check the profile its successor would boot, and log the outcome and its time. A check that throws
   * refuses: the restart then stops nothing.
   * @param at - `begin` before anything waits, or `switch` once the wait has ended.
   * @returns the outcome, or undefined when the Host has no check.
   */
  private async checkProfile(at: 'begin' | 'switch'): Promise<RestartPreflight | undefined> {
    const from = performance.now()
    const outcome = await this.subject.preflight().catch((error: unknown): RestartPreflight => {
      this.subject.logger.error('restart: the profile could not be checked', { err: error })
      return { kind: 'refused', detail: 'Delorun could not check the profile it would restart with, so it did not restart.' }
    })
    if (outcome !== undefined) this.subject.logger.info('restart: checked the profile its successor boots', { data: { at, outcome: outcome.kind, ms: Math.round(performance.now() - from), ...outcome.kind === 'passes' ? { namedRows: outcome.namedRows } : {} } })
    return outcome
  }

  private async run(request: RestartRequest, cancellation: AbortSignal, initialNamedRows: readonly string[]): Promise<RestartOutcome> {
    let namedRows = initialNamedRows
    const { logger } = this.subject
    const runtime = this.subject.running
    let release: (() => void) | undefined
    let recorded: readonly string[] = []
    // Chosen before the record is written, which names it: only this successor, or this process, continues the chats.
    const startId = brandString<StartId>(randomBytes(16).toString('hex'))
    try {
      logger.info('restart: waiting for running chats', { data: { runtime, chats: this.runningChats(), stopChats: request.stopChats } })
      this.subject.setState('waiting')
      const gate = this.subject.chats()
      release = gate?.hold()
      const { ended, suspended } = gate === undefined ? { ended: undefined, suspended: [] } : await this.drain(gate, request, cancellation)
      // The profile may have changed during the wait: it is checked again before anything is recorded or stopped, and
      // a refusal now continues the paused chats here, as a cancel does (#368).
      const recheck = ended === undefined && !cancellation.aborted ? await this.checkProfile('switch') : undefined
      if (recheck?.kind === 'refused') {
        if (suspended.length > 0) await this.continueHere(gate, suspended.map(chat => chat.id))
        return this.fail('profile', recheck.detail, undefined, release)
      }
      if (recheck !== undefined) namedRows = recheck.namedRows
      if (suspended.length > 0) {
        // A wait that ends without a new Host continues the suspended chats in this one. Otherwise the record carries
        // them to the successor, or, when the successor fails, to this process's Host, which boots again.
        if (ended !== undefined || cancellation.aborted) await this.continueHere(gate, suspended.map(chat => chat.id))
        else {
          recorded = suspended.map(chat => chat.id)
          await writeSuspendedChats(this.subject.home, this.subject.profile, { writer: this.subject.startId, writerVersion: runtime, successor: startId, version: runtime, chats: suspended })
          logger.info('restart: suspended running chats at safe points', { data: { chats: suspended.length } })
        }
      }
      // A cancel that came once the wait had ended still counts: nothing has stopped yet. One that came while the
      // record was written removes the record and continues the chats here.
      if (ended === 'cancelled' || cancellation.aborted) {
        if (recorded.length > 0) await this.continueHere(gate, recorded)
        this.end('running', { kind: 'idle' }, release)
        logger.info('restart: cancelled while it waited')
        return { outcome: 'cancelled' }
      }
      if (ended === 'timeout') return this.fail('chats', FAILURE_WORDS.chats, undefined, release)

      // Read while the Host still runs and the state is `waiting`, so a failure here ends the restart with nothing stopped.
      const health = this.expectations(namedRows)
      this.waiting = undefined
      this.current = { ...this.current as Extract<RestartView, { kind: 'restarting' }>, phase: 'starting' }
      this.subject.setState('switching')
      try {
        await this.subject.suspend(request.drainTimeoutS)
      } catch (error) {
        logger.error('restart: the Host did not stop; nothing was started and it runs again', { err: error })
        return await this.keep('host', FAILURE_WORDS.host, undefined, release)
      }
      let successor: Successor | undefined
      let criterion: string | undefined
      try {
        successor = this.subject.startSuccessor({
          type: 'restart', v: 1, home: this.subject.home, profile: this.subject.profile, from: runtime, to: runtime, startId, health, startedAt: new Date().toISOString(),
        })
        const answer = await successor.result
        if (answer.type === 'ready') {
          this.subject.handOver(successor, startId, runtime)
          logger.info('restart: the successor took over', { data: { successor: successor.pid } })
          await this.subject.finish(successor)
          return { outcome: 'restarted' }
        }
        criterion = answer.criterion
        logger.warn('restart: the successor failed its health check', { data: { criterion: criterion ?? '' } })
      } catch (error) {
        logger.error('restart: the successor could not be started', { err: error })
      }
      await successor?.stop()
      const failure = criterion === undefined ? FAILURE_WORDS.health : `${FAILURE_WORDS.health} (${criterion})`
      const leftOut = await this.support!.leaveOut(failure).catch((error: unknown) => {
        logger.error('restart: the newest change to Delorun itself could not be left out', { err: error })
        return undefined
      })
      return await this.keep('health', failure, leftOut, release)
    } catch (error) {
      // An unexpected failure before the Host stopped: the Host still runs, so the restart ends with nothing changed.
      if (this.subject.state() === 'waiting') {
        logger.error('restart: stopped before the switch', { err: error })
        if (recorded.length > 0) await this.continueHere(this.subject.chats(), recorded)
        return this.fail('host', FAILURE_WORDS.host, undefined, release)
      }
      throw error
    } finally {
      this.waiting = undefined
    }
  }

  /**
   * Wait until no chat runs while new turns are refused.
   * @returns undefined once none runs, or why the wait ended first.
   */
  private async drain(gate: ChatGate, request: RestartRequest, cancellation: AbortSignal): Promise<{ readonly ended: 'cancelled' | 'timeout' | undefined, readonly suspended: readonly SuspendedChat[] }> {
    const timeout = new AbortController()
    const timer = setTimeout(() => { timeout.abort(new WaitEnded('timeout')) }, request.drainTimeoutS * 1000)
    const signal = AbortSignal.any([cancellation, timeout.signal])
    let suspended: readonly SuspendedChat[] = []
    try {
      if (request.stopChats) await gate.cancelAll()
      else if (request.resumeChats === true) {
        this.arm(request.resumeBoundS ?? RESUME_BOUND_S)
        suspended = await gate.suspendAll?.(signal) ?? []
      }
      while (gate.running() > 0) await gate.idle(signal)
      if (signal.aborted) throw signal.reason as Error
      return { ended: undefined, suspended }
    } catch (error) {
      if (error instanceof WaitEnded) return { ended: error.reason, suspended }
      if (suspended.length > 0) await this.continueHere(gate, suspended.map(chat => chat.id))
      throw error
    } finally {
      clearTimeout(timer)
      this.disarm()
    }
  }

  /**
   * Continue in the running Host the chats this restart suspended ({@link continueSuspendedHere}).
   * @param gate - the running Host's chats.
   * @param ids - the suspended chats.
   */
  private async continueHere(gate: ChatGate | undefined, ids: readonly string[]): Promise<void> {
    await continueSuspendedHere(this.subject, gate, ids, 'restart')
  }

  /**
   * What the successor's health check holds it to: no plugin named, the rows the preflight found the person's profile
   * disabled since this Host booted, and this Host's own failed rows, rows and sandbox protection, read while it still
   * runs.
   * @param namedRows - the rows the preflight named.
   * @returns the expectations.
   */
  private expectations(namedRows: readonly string[]): HealthExpectations {
    const protection = this.subject.protection()
    return { disabledPlugins: [], namedRows, previousFailures: this.subject.failedRows(), previousRows: this.subject.rows(), ...protection === undefined ? {} : { previousProtection: protection } }
  }

  /** Boot this Host again after the switch began, then record the failure. */
  private async keep(reason: RestartFailureReason, failure: string, leftOut: LeftOutChange | undefined, release: (() => void) | undefined): Promise<RestartOutcome> {
    try {
      await this.subject.resume()
    } catch (error) {
      this.current = { kind: 'failed', at: new Date().toISOString(), failure, reason, ...leftOut === undefined ? {} : { leftOut } }
      throw error
    }
    return this.fail(reason, failure, leftOut, release)
  }

  private fail(reason: RestartFailureReason, failure: string, leftOut: LeftOutChange | undefined, release: (() => void) | undefined): RestartOutcome {
    this.end('running', { kind: 'failed', at: new Date().toISOString(), failure, reason, ...leftOut === undefined ? {} : { leftOut } }, release)
    this.subject.logger.warn('restart: kept the running Host', { data: { reason, leftOut: leftOut?.id ?? '' } })
    return { outcome: 'kept', reason }
  }

  private end(state: HomeProcessState, view: RestartView, release: (() => void) | undefined): void {
    release?.()
    this.current = view
    this.subject.setState(state)
  }
}
