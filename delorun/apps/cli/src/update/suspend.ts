/**
 * The Host's turn suspender, for a restart that pauses running chats and continues them on the new Host (contract
 * C19's restart with `resumeChats`, lead decision L385), and the successor's side: the record it reads at boot.
 *
 * While a suspension is requested, a running top-level turn parks at its next safe point:
 *
 * - the `agent/pre-step` of a later step, where the previous step's model reply and tool results are in the log and
 *   nothing is in flight; the input that step had claimed goes back to its queue;
 * - or a step whose open tool calls all wait for the person's approval: cancelling settles them as not run, and the
 *   continued turn asks again.
 *
 * Once every running top-level turn is parked, each is cancelled with the `suspended` cause, which leaves its turn open
 * and its queue waiting, and the restart records the chats in the profile's run folder's `suspended-chats.json`. Helpers
 * (`origin: 'subagent'`) are never suspended: their parent link lives in memory, so the restart waits for them.
 *
 * The next Host reads the record before its first row mounts ({@link SuspendedChats.provide}): it marks the chats for
 * the agent loop's resume, then removes the record, so a resume any route starts already continues the turn, and a
 * crash after that never continues a turn twice. Once the start's check releases the turn gate, it resumes each chat.
 *
 * @module @delorun/cli/update/suspend
 */
import { readFileSync, rmSync } from 'node:fs'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import { suspendedChatsPath } from '@delorun/home-process'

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

/** How often the suspender looks at the running turns while it waits for safe points. */
const POLL_MS = 10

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

  private readonly ctx: Context

  /** @param ctx - the booted profile's root context; the listeners are its effects. */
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
  }

  private observe(session: string, event: SessionEvent): void {
    const open = this.openCalls.get(session) ?? new Set<string>()
    this.openCalls.set(session, open)
    const asking = this.asking.get(session) ?? new Map<string, string>()
    this.asking.set(session, asking)
    const data = event.data as { callId?: string, id?: string, message?: { source?: { callId?: string } } }
    switch (event.type as string) {
      case 'tool/call': if (data.callId !== undefined) open.add(data.callId); break
      case 'tool/result': if (data.message?.source?.callId !== undefined) open.delete(data.message.source.callId); break
      case 'step/end': open.clear(); asking.clear(); break
      case 'approval/asked': if (data.id !== undefined && data.callId !== undefined) asking.set(data.id, data.callId); break
      case 'approval/decided': if (data.id !== undefined) asking.delete(data.id); break
      default: break
    }
  }

  /**
   * Whether a running top-level turn is at a safe point now.
   * @param agent - the agent.
   * @returns true when it is parked, or every open tool call of its step waits for the person.
   */
  private safe(agent: Agent): boolean {
    if (this.parked.has(agent)) return true
    const open = this.openCalls.get(agent.id)
    if (open === undefined || open.size === 0) return false
    const waiting = new Set(this.asking.get(agent.id)?.values() ?? [])
    return [...open].every(call => waiting.has(call))
  }

  /**
   * Pause every running top-level turn at its next safe point and stop it there with its turn left open.
   * @param signal - ends the wait; the request is withdrawn and the parked turns go on.
   * @returns the suspended chats.
   * @throws the signal's reason when it ends the wait first.
   */
  async suspend(signal: AbortSignal): Promise<readonly string[]> {
    this.requested = true
    this.released = Promise.withResolvers<void>()
    try {
      for (;;) {
        signal.throwIfAborted()
        if (this.topLevel().every(agent => this.safe(agent))) break
        await new Promise((resolve) => { setTimeout(resolve, POLL_MS) })
      }
      const turns = this.topLevel()
      for (const agent of turns) agent.cancel({ kind: 'suspended' }, { keepInbox: true })
      await Promise.all(turns.map(agent => agent.whenIdle()))
      this.ctx.logger.info(`turn suspender: suspended ${String(turns.length)} chat(s) at safe points`)
      return turns.map(agent => agent.id)
    } finally {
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
    return continueSuspendedChats(this.ctx, ids)
  }

  private topLevel(): Agent[] {
    return [...this.running].filter(agent => !isHelper(agent))
  }
}

/**
 * Continue suspended chats: a live agent in this Host (a restart that ended without a new Host) through the agent
 * loop, else through the session controller's resume, which continues the turn of a chat the boot marked.
 * @param ctx - the booted profile's root context.
 * @param ids - the chats.
 * @throws when a chat cannot be resumed, after trying every chat.
 */
export async function continueSuspendedChats(ctx: Context, ids: readonly string[]): Promise<void> {
  const services: ContinuationServices = { agentLoop: ctx.get('agentLoop' as never), sessionController: ctx.get('sessionController' as never) }
  const failed: string[] = []
  for (const id of ids) {
    const live = ctx.agents.get(id as SessionId)
    if (live !== undefined) {
      services.agentLoop?.continueSuspendedTurn(live)
      continue
    }
    const result = await services.sessionController?.resolveAgent(id as SessionId)
    if (result === undefined || 'error' in result) failed.push(id)
    else ctx.logger.info(`turn suspender: continued chat ${id}`)
  }
  if (failed.length > 0) throw new Error(`turn suspender: ${String(failed.length)} suspended chat(s) did not resume: ${failed.join(', ')}`)
}

/** The chats a restart suspended, as the next Host reads them from the profile's record. */
export class SuspendedChats {
  private taken: readonly string[] = []
  private readonly home: string
  private readonly profile: string
  private readonly log: (text: string) => void

  /**
   * @param home - the Delorun home.
   * @param profile - the profile.
   * @param log - reports a record that is not read or not removed.
   */
  constructor(home: string, profile: string, log: (text: string) => void) {
    this.home = home
    this.profile = profile
    this.log = log
  }

  /** The chats the record named, once {@link provide} has read it. */
  get ids(): readonly string[] {
    return this.taken
  }

  /**
   * Before the Host's first row mounts: read the profile's record, mark its chats for the agent loop's resume, then
   * remove the record. A missing or unreadable record marks nothing; a record that cannot be removed marks nothing
   * either, so no later boot continues a turn a second time.
   * @param root - the Host's root context.
   */
  provide(root: Context): void {
    const { log } = this
    const path = suspendedChatsPath(this.home, this.profile)
    let ids: string[]
    try {
      ids = parseRecord(readFileSync(path, 'utf8'))
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') log(`the suspended chats' record is not read and no chat continues: ${String(error)}`)
      rmSync(path, { force: true })
      return
    }
    const marks = new Set(ids)
    root.provide(CONTINUATIONS_KEY, { take: (id: string) => marks.delete(id) })
    try {
      rmSync(path, { force: true })
    } catch (error: unknown) {
      marks.clear()
      log(`the suspended chats' record is not removed, so no chat continues: ${String(error)}`)
      return
    }
    this.taken = ids
  }
}

/**
 * @param text - the record's text.
 * @returns its chat ids.
 * @throws when it is not a JSON array of strings.
 */
function parseRecord(text: string): string[] {
  const value: unknown = JSON.parse(text)
  if (!Array.isArray(value) || !value.every(id => typeof id === 'string')) throw new Error('the record is not a list of chat ids')
  return value as string[]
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
