/**
 * The Host's turn suspender and the next Host's record of suspended chats (L385, issue #271), over a bare context and
 * stand-in agents: a turn parks at a later step's pre-step or is safe while every open tool call waits for approval,
 * the suspension cancels with the `suspended` cause once every top-level turn is safe, helpers are left alone, a
 * withdrawn request lets parked turns go on, and the record is read, marked and removed before the Host's rows mount.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent'
import { suspendedChatsPath } from '@delorun/home-process'
import { CONTINUATIONS_KEY, continueSuspendedChats, SuspendedChats, TurnSuspender } from '../../src/update/suspend.ts'

const PROFILE = 'default'
const homes: string[] = []
afterEach(() => { for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true }) })

/** The parts of an agent the suspender and the continuation use. */
interface StandInAgent {
  readonly id: string
  readonly session: { readonly id: string, readonly header: { readonly id: string, readonly origin?: 'subagent' } }
  cancel(cause: unknown, options: unknown): void
  whenIdle(): Promise<void>
  readonly inbox: { splice(target: string, start: number, removed: number, inserted: unknown[]): void }
}

interface StandIn {
  readonly agent: Agent
  readonly cancellations: unknown[]
  readonly spliced: unknown[][]
  /** The current turn's abort signal, which a cancel aborts with its cause. */
  signal: AbortSignal
}

/** @returns a stand-in agent whose cancel aborts its turn's signal with the cause, as the loop's driver does. */
function standIn(id: string, origin?: 'subagent'): StandIn {
  let abort = new AbortController()
  const cancellations: unknown[] = []
  const spliced: unknown[][] = []
  const standInAgent: StandInAgent = {
    id,
    session: { id, header: { id, ...origin === undefined ? {} : { origin } } },
    cancel: (cause: unknown, options: unknown) => {
      cancellations.push({ cause, options })
      abort.abort(cause)
      abort = new AbortController()
      state.signal = abort.signal
    },
    whenIdle: () => Promise.resolve(),
    inbox: { splice: (_target: string, _start: number, _removed: number, inserted: unknown[]) => { spliced.push(inserted) } },
  }
  const fake = standInAgent as StandInAgent & Agent
  const state: StandIn = {
    cancellations,
    spliced,
    signal: abort.signal,
    agent: fake,
  }
  return state
}

/** Run a step's `agent/pre-step` through the context's listeners. */
function preStep(ctx: Context, subject: StandIn, step: number, messages: unknown[] = []): Promise<PreStepDecision> {
  const payload = { agent: subject.agent, messages, turn: 1, step, signal: subject.signal, modelSelection: {} } as never
  return ctx.waterfall('agent/pre-step', payload, (() => Promise.resolve({ kind: 'enter', messages })) as never) as Promise<PreStepDecision>
}

async function running(ctx: Context, ...subjects: StandIn[]): Promise<void> {
  for (const subject of subjects) await ctx.parallel('agent/status', { agent: subject.agent, status: 'running' })
}

const SUSPENDED = { cause: { kind: 'suspended' }, options: { keepInbox: true } }

describe('TurnSuspender', () => {
  it('waits for every top-level turn to park at a later step, then suspends each and returns its chat; a helper is left running', async () => {
    const ctx = new Context()
    const suspender = new TurnSuspender(ctx)
    const first = standIn('chat-1')
    const second = standIn('chat-2')
    const helper = standIn('helper-1', 'subagent')
    await running(ctx, first, second, helper)

    const suspension = suspender.suspend(new AbortController().signal)
    const parked = preStep(ctx, first, 2, ['steered'])
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(first.cancellations).toEqual([])
    const parkedToo = preStep(ctx, second, 3)
    expect(await suspension).toEqual(['chat-1', 'chat-2'])

    expect(first.cancellations).toEqual([SUSPENDED])
    expect(second.cancellations).toEqual([SUSPENDED])
    expect(helper.cancellations).toEqual([])
    await expect(parked).rejects.toEqual({ kind: 'suspended' })
    await expect(parkedToo).rejects.toEqual({ kind: 'suspended' })
    // The parked step's claimed input goes back to its queue for the continued step.
    expect(first.spliced).toEqual([['steered']])
    expect(second.spliced).toEqual([])
  })

  it('lets a first step through, and a helper\'s later step', async () => {
    const ctx = new Context()
    const suspender = new TurnSuspender(ctx)
    const chat = standIn('chat-1')
    const helper = standIn('helper-1', 'subagent')
    await running(ctx, chat, helper)
    const controller = new AbortController()
    const suspension = suspender.suspend(controller.signal)

    await expect(preStep(ctx, chat, 1)).resolves.toMatchObject({ kind: 'enter' })
    await expect(preStep(ctx, helper, 2)).resolves.toMatchObject({ kind: 'enter' })
    controller.abort(new Error('withdrawn'))
    await expect(suspension).rejects.toThrow('withdrawn')
  })

  it('counts a step whose open tool calls all wait for approval as safe, but not while one runs', async () => {
    const ctx = new Context()
    const suspender = new TurnSuspender(ctx)
    const chat = standIn('chat-1')
    await running(ctx, chat)
    const session = { id: 'chat-1' }
    const event = (type: string, data: object) => ctx.emit('session/event' as never, session as never, { type, data } as never)
    event('tool/call', { callId: 'call-1' })
    event('tool/call', { callId: 'call-2' })
    event('approval/asked', { id: 'approval-1', callId: 'call-1' })

    const suspension = suspender.suspend(new AbortController().signal)
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(chat.cancellations).toEqual([])
    event('approval/asked', { id: 'approval-2', callId: 'call-2' })
    expect(await suspension).toEqual(['chat-1'])
    expect(chat.cancellations).toEqual([SUSPENDED])
  })

  it('withdraws when its signal ends first: a parked turn goes on with its input, and nothing is cancelled', async () => {
    const ctx = new Context()
    const suspender = new TurnSuspender(ctx)
    const parkedChat = standIn('chat-1')
    const busy = standIn('chat-2')
    await running(ctx, parkedChat, busy)
    const controller = new AbortController()
    const suspension = suspender.suspend(controller.signal)
    const parked = preStep(ctx, parkedChat, 2, ['steered'])
    await new Promise(resolve => setTimeout(resolve, 30))

    controller.abort(new Error('the restart\'s bound'))
    await expect(suspension).rejects.toThrow('the restart\'s bound')
    await expect(parked).resolves.toEqual({ kind: 'enter', messages: ['steered'] })
    expect(parkedChat.cancellations).toEqual([])
    expect(busy.cancellations).toEqual([])
    expect(parkedChat.spliced).toEqual([])
    // No request is pending, so a later step is not parked.
    await expect(preStep(ctx, parkedChat, 3)).resolves.toMatchObject({ kind: 'enter' })
  })

  it('suspends nothing when no top-level turn runs', async () => {
    const ctx = new Context()
    const suspender = new TurnSuspender(ctx)
    const helper = standIn('helper-1', 'subagent')
    await running(ctx, helper)
    expect(await suspender.suspend(new AbortController().signal)).toEqual([])
  })
})

describe('continueSuspendedChats', () => {
  it('continues a live agent in this Host and resumes one that is not live through the session controller', async () => {
    const ctx = new Context()
    const live = standIn('chat-1')
    const continued: string[] = []
    const resolved: string[] = []
    ctx.provide('agentLoop', { continueSuspendedTurn: (agent: Agent) => { continued.push(agent.id); return true } })
    ctx.provide('sessionController', { resolveAgent: (id: string) => { resolved.push(id); return Promise.resolve({ agent: standIn(id).agent }) } })
    ctx.provide('agents', { get: (id: string) => (id === 'chat-1' ? live.agent : undefined) })

    await continueSuspendedChats(ctx, ['chat-1', 'chat-2'])
    expect(continued).toEqual(['chat-1'])
    expect(resolved).toEqual(['chat-2'])
  })

  it('tries every chat, then names the ones that did not resume', async () => {
    const ctx = new Context()
    const resolved: string[] = []
    ctx.provide('sessionController', {
      resolveAgent: (id: string) => {
        resolved.push(id)
        return Promise.resolve(id === 'chat-1' ? { error: new Error('gone') } : { agent: standIn(id).agent })
      },
    })
    ctx.provide('agents', { get: () => undefined })

    await expect(continueSuspendedChats(ctx, ['chat-1', 'chat-2'])).rejects.toThrow('1 suspended chat(s) did not resume: chat-1')
    expect(resolved).toEqual(['chat-1', 'chat-2'])
  })
})

describe('SuspendedChats', () => {
  function home(record?: string): string {
    const dir = mkdtempSync(join(tmpdir(), 'delorun-suspended-'))
    homes.push(dir)
    mkdirSync(dirname(suspendedChatsPath(dir, PROFILE)), { recursive: true })
    if (record !== undefined) writeFileSync(suspendedChatsPath(dir, PROFILE), record)
    return dir
  }

  it('reads the record, marks its chats for the agent loop and removes the record, all before it returns', () => {
    const dir = home(JSON.stringify(['chat-1', 'chat-2']))
    const root = new Context()
    const log = vi.fn()
    const suspended = new SuspendedChats(dir, PROFILE, log)
    suspended.provide(root)

    expect(existsSync(suspendedChatsPath(dir, PROFILE))).toBe(false)
    expect(suspended.ids).toEqual(['chat-1', 'chat-2'])
    const marks = root.get(CONTINUATIONS_KEY as never) as { take(id: string): boolean } | undefined
    expect(marks?.take('chat-1')).toBe(true)
    expect(marks?.take('chat-1')).toBe(false)
    expect(marks?.take('chat-3')).toBe(false)
    expect(log).not.toHaveBeenCalled()
  })

  it('names the agent loop\'s slot', () => {
    expect(CONTINUATIONS_KEY).toBe('suspendedTurnContinuations')
  })

  it('marks nothing without a record', () => {
    const dir = home()
    const root = new Context()
    const log = vi.fn()
    const suspended = new SuspendedChats(dir, PROFILE, log)
    suspended.provide(root)
    expect(root.get(CONTINUATIONS_KEY as never)).toBeUndefined()
    expect(suspended.ids).toEqual([])
    expect(log).not.toHaveBeenCalled()
  })

  it('marks nothing for a record that is not a list of chat ids, logs it and removes it', () => {
    for (const record of ['not json', JSON.stringify({ chats: ['chat-1'] }), JSON.stringify(['chat-1', 2])]) {
      const dir = home(record)
      const root = new Context()
      const log = vi.fn()
      const suspended = new SuspendedChats(dir, PROFILE, log)
      suspended.provide(root)
      expect(root.get(CONTINUATIONS_KEY as never)).toBeUndefined()
      expect(suspended.ids).toEqual([])
      expect(log).toHaveBeenCalledOnce()
      expect(existsSync(suspendedChatsPath(dir, PROFILE))).toBe(false)
    }
  })
})
