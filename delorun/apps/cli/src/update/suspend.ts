/**
 * The Host's turn suspender, for a restart or an update that pauses running chats and continues them on the new Host
 * (contract C19's restart with `resumeChats` and the update's `pause`, lead decision L385), and the next Host's side:
 * the record it reads at boot.
 *
 * While a suspension is requested, a running top-level turn parks at its next safe point:
 *
 * - the `agent/pre-step` of a later step, where the previous step's model reply and tool results are in the log and
 *   nothing is in flight; the input that step had claimed goes back to its queue;
 * - or a step whose open tool calls all wait at the tool pipeline's own ask, before they are dispatched: cancelling
 *   settles them as not run, and the continued turn asks again. An ask a tool body makes while it runs is not a safe
 *   point: the suspender waits for that tool to end, since a tool in flight is never aborted.
 *
 * Once every running top-level turn is parked, each is cancelled with the `suspended` cause, which leaves its turn open
 * and its queue waiting, and the restart records the chats, each with where its log ended, in the profile's run
 * folder's `suspended-chats.json`. Helpers (`origin: 'subagent'`) are never suspended: their parent link lives in
 * memory, so the restart waits for them.
 *
 * While a restart waits, the suspender names each running top-level chat with its title and what the restart waits for
 * ({@link TurnSuspender.chats}), and can stop what has not reached a safe point ({@link TurnSuspender.stopUnpaused}).
 *
 * The next Host reads the record before its first row mounts ({@link SuspendedChats.provide}). It marks the chats for
 * the agent loop's resume only when the record names this process (as the successor of the restart or update that
 * wrote it, or as the process that wrote it and boots its Host again), names the runtime the record gives that process
 * (an update's successor runs the target, its writer the version it updated from), and is under ten minutes old;
 * anything else is removed and continues nothing. A continued turn's steps are held until {@link SuspendedChats.accept}: a successor
 * accepts once it has passed its health check and taken over, any other boot once its turns are released. Accepting
 * removes the record first; a record that cannot be removed continues nothing.
 *
 * @module @delorun/cli/update/suspend
 */
import { readFileSync, rmSync } from 'node:fs'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import { parseSuspendedChatsRecord, SUSPENDED_CHATS_MAX_AGE_MS, suspendedChatsPath, type SuspendedChat, type SuspenderChat } from '@delorun/home-process'

/**
 * The agent loop's launcher slot for continuation marks (`SUSPENDED_TURN_CONTINUATIONS_KEY` of
 * `@deepseek-ai/dsh-agent-loop`, which this package does not depend on).
 */
export const CONTINUATIONS_KEY = 'suspendedTurnContinuations'

/** The services a continuation uses, read loosely: the CLI does not depend on their packages. */
interface ContinuationServices {
  readonly agentLoop: { continueSuspendedTurn(agent: Agent): boolean } | undefined
  readonly sessionController: { resolveAgent(id: SessionId): Promise<{ readonly agent: Agent } | { readonly error: unknown }> } | undefined
}

/** The parts of a tool call the suspender reads from the tool pipeline's events. */
interface ToolCallView {
  readonly callId: string
  readonly agent?: { readonly session: { readonly id: string } }
}

/** The agent loop's record of where a `suspended` cancel stopped a turn (its `ReactLoopAgent`). */
type SuspendableAgent = Agent & { readonly suspendedAt?: { readonly turn: number, readonly step: number } }

/** How often the suspender looks at the running turns while it waits for safe points. */
const POLL_MS = 10

/** The longest chat title a restart's view carries, in characters. */
export const TITLE_LIMIT = 80

/** The Host's turn suspender. */
export class TurnSuspender {
  private requested = false
  /** Settles when a request ends, so parked turns that were not suspended go on with their claimed input. */
  private released = Promise.withResolvers<void>()
  private readonly parked = new Set<Agent>()
  private readonly running = new Set<Agent>()
  /** Per session: tool calls recorded without a result in the current step. */
  private readonly openCalls = new Map<string, Set<string>>()
  /** Per session: tool calls whose approval is asked and not yet decided, by approval id. */
  private readonly asking = new Map<string, Map<string, string>>()
  /** Per session: tool calls the pipeline decided to ask about and has not dispatched. */
  private readonly beforeDispatch = new Map<string, Set<string>>()
  /** Per session: its latest title, or null for none; read from its log once, then from its `session/title` events. */
  private readonly titles = new Map<string, string | null>()
  /** The chats the last suspension stopped, until they continue in this Host. */
  private readonly held = new Map<string, Agent>()
  /** The turns a suspension is cancelling at their safe points, until each is idle: a stop leaves them alone. */
  private readonly suspending = new Set<Agent>()

  private readonly ctx: Context

  /**
   * The listeners are the context's effects. The tool pipeline's are prepended once the Host has booted, so they see a
   * call before the plugins' own listeners; a plugin reloaded later decides first and its asks then count as running,
   * which only makes the suspender wait longer.
   * @param ctx - the booted profile's root context.
   */
  constructor(ctx: Context) {
    this.ctx = ctx
    ctx.on('agent/pre-step', async ({ agent, messages, step, signal }, next) => {
      if (step > 1 && this.requested && !isHelper(agent)) {
        this.parked.add(agent)
        const aborted = new Promise<never>((_resolve, reject) => {
          if (signal.aborted) reject(signal.reason as Error)
          signal.addEventListener('abort', () => { reject(signal.reason as Error) }, { once: true })
        })
        try {
          await Promise.race([aborted, this.released.promise])
        } catch (error: unknown) {
          // A suspended step's claimed input goes back to the front of its queue, for the continued step to claim.
          if (isSuspension(signal.reason) && messages.length > 0) agent.inbox.splice('next-step', 0, 0, messages)
          throw error
        } finally {
          this.parked.delete(agent)
        }
      }
      return next()
    }, { prepend: true })
    ctx.on('agent/status', ({ agent, status }) => {
      if (status === 'running') this.running.add(agent)
      else { this.running.delete(agent); this.parked.delete(agent) }
    })
    ctx.on('session/event', (session, event: SessionEvent) => { this.observe(session.id, event) })
    // The pipeline's final pre-execute decision: an `ask` here is answered before the call is dispatched.
    const preExecute = async (exec: ToolCallView, next: () => Promise<{ readonly kind: string }>): Promise<{ readonly kind: string }> => {
      const decision = await next()
      const session = exec.agent?.session.id
      if (decision.kind === 'ask' && session !== undefined) this.callsOf(this.beforeDispatch, session).add(exec.callId)
      return decision
    }
    // Dispatch: from here the call's body runs, and an ask it makes is not a safe point.
    const dispatch = (exec: ToolCallView, next: () => Promise<unknown>): Promise<unknown> => {
      const session = exec.agent?.session.id
      if (session !== undefined) this.beforeDispatch.get(session)?.delete(exec.callId)
      return next()
    }
    ctx.on('tools/pre-execute' as never, preExecute as never, { prepend: true })
    ctx.on('tools/execute' as never, dispatch as never, { prepend: true })
  }

  private callsOf(map: Map<string, Set<string>>, session: string): Set<string> {
    const calls = map.get(session) ?? new Set<string>()
    map.set(session, calls)
    return calls
  }

  private observe(session: string, event: SessionEvent): void {
    const open = this.callsOf(this.openCalls, session)
    const asking = this.asking.get(session) ?? new Map<string, string>()
    this.asking.set(session, asking)
    const data = event.data as { callId?: string, id?: string, message?: { source?: { callId?: string } } }
    switch (event.type as string) {
      case 'tool/call': if (data.callId !== undefined) open.add(data.callId); break
      case 'tool/result': {
        const callId = data.message?.source?.callId
        if (callId !== undefined) { open.delete(callId); this.beforeDispatch.get(session)?.delete(callId) }
        break
      }
      case 'step/end': open.clear(); asking.clear(); this.beforeDispatch.get(session)?.clear(); break
      case 'approval/asked': if (data.id !== undefined && data.callId !== undefined) asking.set(data.id, data.callId); break
      case 'approval/decided': if (data.id !== undefined) asking.delete(data.id); break
      // Kept only for a chat a restart has named; another is read from its log when one is first named.
      case 'session/title': if (this.titles.has(session)) this.titles.set(session, titleText((event.data as { title?: unknown }).title)); break
      default: break
    }
  }

  /**
   * Whether a running top-level turn is at a safe point now.
   * @param agent - the agent.
   * @returns true when it is parked, or every open tool call of its step waits at the pipeline's ask, undispatched.
   */
  private safe(agent: Agent): boolean {
    if (this.parked.has(agent)) return true
    const open = this.openCalls.get(agent.id)
    if (open === undefined || open.size === 0) return false
    const waiting = new Set(this.asking.get(agent.id)?.values() ?? [])
    const undispatched = this.beforeDispatch.get(agent.id) ?? new Set<string>()
    return [...open].every(call => waiting.has(call) && undispatched.has(call))
  }

  /**
   * Pause every running top-level turn at its next safe point and stop it there with its turn left open.
   * @param signal - ends the wait; the request is withdrawn and the parked turns go on.
   * @returns the suspended chats, each with where its log ended.
   * @throws the signal's reason when it ends the wait first.
   */
  async suspend(signal: AbortSignal): Promise<readonly SuspendedChat[]> {
    this.held.clear()
    this.requested = true
    this.released = Promise.withResolvers<void>()
    try {
      for (;;) {
        signal.throwIfAborted()
        if (this.topLevel().every(agent => this.safe(agent))) break
        await new Promise((resolve) => { setTimeout(resolve, POLL_MS) })
      }
      const turns = this.topLevel()
      for (const agent of turns) this.suspending.add(agent)
      for (const agent of turns) agent.cancel({ kind: 'suspended' }, { keepInbox: true })
      await Promise.all(turns.map(agent => agent.whenIdle()))
      const chats: SuspendedChat[] = []
      for (const agent of turns as SuspendableAgent[]) {
        const at = agent.suspendedAt
        // A turn the cancel did not leave open (it ended meanwhile) has nothing to continue.
        if (at === undefined) continue
        chats.push({ id: agent.id, turn: at.turn, step: at.step, lastSeq: Number(agent.session.seq) - 1 })
        this.held.set(agent.id, agent)
      }
      this.ctx.logger.info(`turn suspender: suspended ${String(chats.length)} chat(s) at safe points`)
      return chats
    } finally {
      this.suspending.clear()
      this.requested = false
      this.released.resolve()
    }
  }

  /**
   * Continue suspended chats in this Host ({@link continueSuspendedChats}).
   * @param ids - the chats.
   * @returns when each has continued.
   */
  resume(ids: readonly string[]): Promise<void> {
    this.held.clear()
    return continueSuspendedChats(this.ctx, ids)
  }

  /**
   * Every running top-level chat, and each one the last suspension stopped until it continues, with what a restart
   * waits for: `running` while no suspension is requested; else `paused` at a safe point or once stopped there, and
   * `finishing-step` until its step reaches one.
   * @returns the chats, each with its title when it has one.
   */
  chats(): readonly SuspenderChat[] {
    const live = this.topLevel()
    const running = new Set(live.map(agent => agent.id))
    const state = (agent: Agent): SuspenderChat['state'] => !this.requested ? 'running' : this.suspending.has(agent) || this.safe(agent) ? 'paused' : 'finishing-step'
    return [
      ...live.map(agent => this.named(agent, state(agent), true)),
      ...[...this.held.values()].filter(agent => !running.has(agent.id)).map(agent => this.named(agent, 'paused', false)),
    ]
  }

  /**
   * Cancel what a restart that pauses chats still waits for, as a stop cancels it: each running top-level turn not at a
   * safe point, and each helper's turn. Turns at a safe point, and those the suspension is already cancelling there, are
   * left to the suspension, so a stop never clears the input a suspended turn keeps for its continuation.
   * @param reason - the cancellation's reason.
   * @returns how many turns were asked to stop.
   */
  stopUnpaused(reason: string): number {
    const stopping = [...this.running].filter(agent => !this.suspending.has(agent) && (isHelper(agent) || !this.safe(agent)))
    for (const agent of stopping) agent.cancel({ kind: 'hook', reason })
    if (stopping.length > 0) this.ctx.logger.info(`turn suspender: stopped ${String(stopping.length)} turn(s) not at a safe point`)
    return stopping.length
  }

  private named(agent: Agent, state: SuspenderChat['state'], live: boolean): SuspenderChat {
    const title = this.titleOf(agent)
    return { id: agent.id, ...title === null ? {} : { title }, state, live }
  }

  /**
   * @param agent - a top-level agent.
   * @returns its chat's latest title, read from its log the first time and from its `session/title` events after.
   */
  private titleOf(agent: Agent): string | null {
    const known = this.titles.get(agent.id)
    if (known !== undefined) return known
    const session = agent.session as { snapshotEvents?: () => readonly { readonly type: string, readonly data?: unknown }[] }
    let title: string | null = null
    try {
      const event = session.snapshotEvents?.().findLast(entry => entry.type === 'session/title')
      title = titleText((event?.data as { title?: unknown } | undefined)?.title)
    } catch (error) {
      // A log that cannot be read names no title; the chat is still listed, and a later title event names it.
      this.ctx.logger.warn(`turn suspender: the title of chat ${agent.id} could not be read: ${String(error)}`)
    }
    this.titles.set(agent.id, title)
    return title
  }

  private topLevel(): Agent[] {
    return [...this.running].filter(agent => !isHelper(agent))
  }
}

/**
 * Whether a resume closed the chat's open turn as interrupted instead of continuing it, because the log no longer ended
 * where the turn was suspended: the log's last turn or step event is then that turn's `interrupted` end, though other
 * events, such as the resume's own, may follow it.
 * @param agent - the resumed agent.
 * @returns whether the turn was closed.
 */
function closedOnResume(agent: Agent): boolean {
  const session = agent.session as { snapshotEvents?: () => readonly { readonly type: string, readonly data?: unknown }[] }
  const last = session.snapshotEvents?.().findLast(event => /^(turn|step)\/(start|end)$/u.test(event.type))
  return last?.type === 'turn/end' && (last.data as { reason?: { kind?: string } } | undefined)?.reason?.kind === 'interrupted'
}

/**
 * Continue suspended chats: a live agent in this Host (a restart that ended without a new Host) through the agent
 * loop, else through the session controller's resume, which continues the turn of a chat the boot marked.
 * @param ctx - the booted profile's root context.
 * @param ids - the chats.
 * @throws when a chat cannot be continued or resumed, or its resume closed the turn, after trying every chat.
 */
export async function continueSuspendedChats(ctx: Context, ids: readonly string[]): Promise<void> {
  const services: ContinuationServices = { agentLoop: ctx.get('agentLoop' as never), sessionController: ctx.get('sessionController' as never) }
  const failed: string[] = []
  for (const id of ids) {
    const live = ctx.agents.get(id as SessionId)
    if (live !== undefined) {
      if (services.agentLoop?.continueSuspendedTurn(live) === true) ctx.logger.info(`turn suspender: continued chat ${id} in place`)
      else failed.push(id)
      continue
    }
    const result = await services.sessionController?.resolveAgent(id as SessionId)
    if (result === undefined || 'error' in result || closedOnResume(result.agent)) failed.push(id)
    else ctx.logger.info(`turn suspender: continued chat ${id}`)
  }
  if (failed.length > 0) throw new Error(`turn suspender: ${String(failed.length)} suspended chat(s) did not continue: ${failed.join(', ')}`)
}

/** Which process a Host runs in, which a record of suspended chats must name. */
export interface SuspendedChatsBinding {
  /** This process's start id: a restart's successor's is the one its predecessor chose and the record names. */
  readonly startId: string
  /** The runtime version this Host runs; undefined from a source checkout, which no restart leaves a record for. */
  readonly version: string | undefined
  /**
   * The time now.
   * @returns epoch milliseconds.
   */
  readonly now?: () => number
}

/** The chats a restart suspended, as the next Host reads them from the profile's record. */
export class SuspendedChats {
  private chats: readonly SuspendedChat[] = []
  private marks = new Map<string, SuspendedChat>()
  /** Settles once the held continued steps may run, or rejects when the record is not removed. */
  private readonly accepted = Promise.withResolvers<void>()
  private state: 'held' | 'accepted' | 'refused' = 'held'
  private readonly home: string
  private readonly profile: string
  private readonly binding: SuspendedChatsBinding
  private readonly log: (text: string) => void

  /**
   * @param home - the Delorun home.
   * @param profile - the profile.
   * @param binding - this process, which the record must name.
   * @param log - reports a record that is discarded, not read or not removed.
   */
  constructor(home: string, profile: string, binding: SuspendedChatsBinding, log: (text: string) => void) {
    this.home = home
    this.profile = profile
    this.binding = binding
    this.log = log
    // A held step's rejection is its turn's error; nothing else awaits it.
    this.accepted.promise.catch(() => undefined)
  }

  /** The chats the record named, once {@link provide} has read and admitted it. */
  get ids(): readonly string[] {
    return this.chats.map(chat => chat.id)
  }

  /**
   * Before the Host's first row mounts: read the profile's record and, when it is this process's, mark its chats for
   * the agent loop's resume and hold a continued turn's steps until {@link accept}. A missing record marks nothing; an
   * unreadable record, or one that is not this process's, is removed and marks nothing.
   * @param root - the Host's root context.
   */
  provide(root: Context): void {
    const path = suspendedChatsPath(this.home, this.profile)
    let text: string
    try {
      text = readFileSync(path, 'utf8')
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.discard(`the suspended chats' record is not read and no chat continues: ${String(error)}`)
      return
    }
    let chats: readonly SuspendedChat[]
    try {
      const record = parseSuspendedChatsRecord(text)
      const { startId, version, now = Date.now } = this.binding
      // The successor runs the version the restart or update started; the writer, booting its Host again, its own.
      const expected = record.successor === startId ? record.version : record.writer === startId ? record.writerVersion : undefined
      if (expected === undefined) throw new Error('it was written for another start')
      if (expected !== version) throw new Error(`it was written for ${expected}, and this Host runs ${version ?? 'a source checkout'}`)
      const age = now() - Date.parse(record.writtenAt)
      if (age < -5000 || age > SUSPENDED_CHATS_MAX_AGE_MS) throw new Error(`it was written at ${record.writtenAt}, more than ten minutes ago or in the future`)
      chats = record.chats
    } catch (error: unknown) {
      this.discard(`the suspended chats' record is discarded and no chat continues: ${error instanceof Error ? error.message : String(error)}`)
      return
    }
    this.chats = chats
    this.marks = new Map(chats.map(chat => [chat.id, chat]))
    root.provide(CONTINUATIONS_KEY, {
      take: (id: string) => {
        const mark = this.state === 'refused' ? undefined : this.marks.get(id)
        this.marks.delete(id)
        return mark === undefined ? undefined : { turn: mark.turn, step: mark.step, lastSeq: mark.lastSeq }
      },
    })
    const named = new Set(this.ids)
    // A continued turn's first step waits here, before it writes anything, until the Host may continue chats; when the
    // record cannot be removed, the steps waiting then fail their turns, and later turns of those chats run as usual.
    root.on('agent/pre-step', async ({ agent, signal }, next) => {
      if (this.state === 'held' && named.has(agent.id)) {
        await Promise.race([this.accepted.promise, new Promise<never>((_resolve, reject) => {
          if (signal.aborted) reject(signal.reason as Error)
          signal.addEventListener('abort', () => { reject(signal.reason as Error) }, { once: true })
        })])
      }
      return next()
    }, { prepend: true })
  }

  /**
   * The Host may continue the chats now: remove the record, then let the held steps run. A record that cannot be
   * removed continues nothing: the marks are dropped and a held step fails its turn, so no later start continues a
   * turn this Host has run.
   * @returns whether the chats may continue.
   */
  accept(): boolean {
    if (this.state !== 'held') return this.state === 'accepted'
    if (this.chats.length === 0) {
      this.state = 'accepted'
      this.accepted.resolve()
      return true
    }
    try {
      rmSync(suspendedChatsPath(this.home, this.profile), { force: true })
    } catch (error: unknown) {
      this.state = 'refused'
      this.marks.clear()
      this.chats = []
      this.accepted.reject(new Error('the suspended chats\' record could not be removed, so no chat continues'))
      this.log(`the suspended chats' record is not removed, so no chat continues: ${String(error)}`)
      return false
    }
    this.state = 'accepted'
    this.accepted.resolve()
    return true
  }

  private discard(text: string): void {
    this.log(text)
    try {
      rmSync(suspendedChatsPath(this.home, this.profile), { force: true })
    } catch (error: unknown) {
      this.log(`the suspended chats' record is not removed: ${String(error)}`)
    }
  }
}

/**
 * @param value - a title as a `session/title` event holds it.
 * @returns it trimmed and cut to {@link TITLE_LIMIT} characters, or null for none.
 */
function titleText(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const title = value.trim()
  if (title === '') return null
  const characters = [...title]
  return characters.length <= TITLE_LIMIT ? title : `${characters.slice(0, TITLE_LIMIT - 1).join('')}…`
}

/**
 * @param reason - an abort reason.
 * @returns whether it is the `suspended` cancel cause.
 */
function isSuspension(reason: unknown): boolean {
  return typeof reason === 'object' && reason !== null && (reason as { kind?: unknown }).kind === 'suspended'
}

/**
 * @param agent - an agent.
 * @returns whether it is a helper agent, whose parent link lives in memory.
 */
function isHelper(agent: Agent): boolean {
  return agent.session.header.origin === 'subagent'
}
