/**
 * Prototype (proto/resume, stage 1 package `resume`): the Host's turn suspender for a restart that pauses and resumes
 * running chats (contract C19's restart with `resumeChats`).
 *
 * While a suspension is requested, a running top-level turn parks at its next safe point:
 *
 * - the `agent/pre-step` of a later step, where the previous step's model reply and tool results are in the log and
 *   nothing is in flight; the input that step had claimed goes back to its queue;
 * - or a step whose open tool calls all wait for the person's approval: cancelling settles them as not run.
 *
 * Once every running top-level turn is parked, each is cancelled with the `suspended` cause, which leaves its turn open
 * and keeps its queue, and the restart records the chats. Helpers (`origin: 'subagent'`) are never suspended: their
 * parent link lives in memory, so the restart waits for them as today. The successor continues each recorded chat
 * through the session controller after the start check releases the turn gate.
 *
 * @module @delorun/cli/update/suspend
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'

/** What a suspended agent's concrete driver offers for a continuation in the same Host. */
interface Continuable {
  readonly suspendedAt?: { readonly turn: number, readonly step: number }
  continueTurn?(at: { readonly turn: number, readonly step: number }): void
}

/** The two services a resume in the successor uses, read loosely: the CLI does not depend on their packages. */
interface ResumeServices {
  readonly agentLoop: { continueOnResume(id: SessionId): void } | undefined
  readonly sessionController: { resolveAgent(id: SessionId): Promise<{ readonly agent: Agent } | { readonly error: unknown }> } | undefined
}

/** How often the suspender looks at the running turns while it waits for safe points. */
const POLL_MS = 10

/** The Host's turn suspender. */
export class TurnSuspender {
  private requested = false
  /** Settles when a request is withdrawn without a suspension, so parked turns go on. */
  private withdrawn = Promise.withResolvers<void>()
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
        if (messages.length > 0) agent.inbox.splice('next-step', 0, 0, messages)
        this.parked.add(agent)
        const aborted = new Promise<never>((_resolve, reject) => {
          if (signal.aborted) reject(signal.reason as Error)
          signal.addEventListener('abort', () => { reject(signal.reason as Error) }, { once: true })
        })
        await Promise.race([aborted, this.withdrawn.promise])
        this.parked.delete(agent)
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
   * Pause every running top-level turn at its next safe point and stop it there.
   * @param signal - ends the wait; the request is withdrawn and parked turns go on.
   * @returns the suspended chats.
   */
  async suspend(signal: AbortSignal): Promise<readonly string[]> {
    this.requested = true
    this.withdrawn = Promise.withResolvers<void>()
    try {
      for (;;) {
        signal.throwIfAborted()
        const turns = [...this.running].filter(agent => !isHelper(agent))
        if (turns.every(agent => this.safe(agent))) break
        await new Promise((resolve) => { setTimeout(resolve, POLL_MS) })
      }
      const turns = [...this.running].filter(agent => !isHelper(agent))
      for (const agent of turns) agent.cancel({ kind: 'suspended' }, { keepInbox: true })
      await Promise.all(turns.map(agent => agent.whenIdle()))
      this.ctx.logger.info(`turn suspender: suspended ${String(turns.length)} chat(s) at safe points`)
      return turns.map(agent => agent.id)
    } finally {
      // A wait that ended early lets every parked turn run its next step.
      this.requested = false
      this.withdrawn.resolve()
    }
  }

  /**
   * Continue suspended chats in this Host ({@link resumeSuspendedChats}).
   * @param ids - the chats.
   */
  resume(ids: readonly string[]): Promise<void> {
    return resumeSuspendedChats(this.ctx, ids)
  }
}

/**
 * Continue suspended chats: in this Host when the agent is still live (a restart that ended without a new Host), else
 * through the session controller's resume, which the agent loop continues instead of closing the turn.
 * @param ctx - the booted profile's root context.
 * @param ids - the chats.
 */
export async function resumeSuspendedChats(ctx: Context, ids: readonly string[]): Promise<void> {
  for (const id of ids) {
    const live = ctx.agents.get(id as SessionId) as (Agent & Continuable) | undefined
    if (live !== undefined) {
      if (live.suspendedAt !== undefined) live.continueTurn?.(live.suspendedAt)
      continue
    }
    const services: ResumeServices = { agentLoop: ctx.get('agentLoop' as never), sessionController: ctx.get('sessionController' as never) }
    services.agentLoop?.continueOnResume(id as SessionId)
    if (services.sessionController === undefined) throw new Error('turn suspender: no session controller to resume the suspended chats')
    const result = await services.sessionController.resolveAgent(id as SessionId)
    if ('error' in result) throw new Error(`turn suspender: chat ${id} did not resume`)
    ctx.logger.info(`turn suspender: continued chat ${id}`)
  }
}

/**
 * @param agent - an agent.
 * @returns whether it is a helper agent, whose parent link lives in memory.
 */
function isHelper(agent: Agent): boolean {
  return agent.session.header.origin === 'subagent'
}
