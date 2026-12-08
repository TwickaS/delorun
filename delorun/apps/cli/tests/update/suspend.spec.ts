/**
 * The Host's turn suspender and the next Host's record of suspended chats (L385, issue #271, the #345 review), over a
 * bare context and stand-in agents: a turn parks at a later step's pre-step or is safe while every open tool call waits
 * at the pipeline's own ask before dispatch (an ask from a running tool body is not), the suspension cancels with the
 * `suspended` cause once every top-level turn is safe and reports where each log ended, helpers are left alone, a
 * withdrawn request lets parked turns go on, and the record is admitted only for its own restart, holds continued
 * steps until the Host accepts, and is removed then; a record that cannot be removed continues nothing.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent'
import { suspendedChatsPath, type SuspendedChatsRecord } from '@delorun/home-process'
import { CONTINUATIONS_KEY, continueSuspendedChats, SuspendedChats, TITLE_LIMIT, TurnSuspender, type SuspendedChatsBinding } from '../../src/update/suspend.ts'

const PROFILE = 'default'
const homes: string[] = []
afterEach(() => {
  for (const home of homes.splice(0)) {
    chmodSync(dirname(suspendedChatsPath(home, PROFILE)), 0o700)
    rmSync(home, { recursive: true, force: true })
  }
})

/** The parts of an agent the suspender and the continuation use. */
interface StandInAgent {
  readonly id: string
  readonly session: {
    readonly id: string
    readonly seq: number
    readonly header: { readonly id: string, readonly origin?: 'subagent' }
    readonly snapshotEvents?: () => readonly { readonly type: string, readonly data: unknown }[]
  }
  suspendedAt?: { readonly turn: number, readonly step: number }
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
function standIn(id: string, origin?: 'subagent', events?: readonly { readonly type: string, readonly data: unknown }[]): StandIn {
  let abort = new AbortController()
  const cancellations: unknown[] = []
  const spliced: unknown[][] = []
  const standInAgent: StandInAgent = {
    id,
    // Five events logged: the last one's seq is 4.
    session: { id, seq: 5, header: { id, ...origin === undefined ? {} : { origin } }, ...events === undefined ? {} : { snapshotEvents: () => events } },
    cancel: (cause: unknown, options: unknown) => {
      cancellations.push({ cause, options })
      // The loop leaves a suspended turn open at its last closed step.
      if ((cause as { kind?: string }).kind === 'suspended') standInAgent.suspendedAt = { turn: 1, step: 1 }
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

/** Where a stand-in's log ends once it is suspended. */
const at = (id: string) => ({ id, turn: 1, step: 1, lastSeq: 4 })

/** Run a call through the pipeline's pre-execute waterfall, whose own decision is `decision`. */
function preExecute(ctx: Context, session: string, callId: string, decision: 'ask' | 'allow'): Promise<unknown> {
  return ctx.waterfall('tools/pre-execute' as never, { callId, agent: { session: { id: session } } } as never, (() => Promise.resolve({ kind: decision })) as never) as Promise<unknown>
}

/** Dispatch a call: the pipeline's `tools/execute` waterfall, whose body is `body`. */
function dispatch(ctx: Context, session: string, callId: string, body: () => Promise<unknown>): Promise<unknown> {
  return ctx.waterfall('tools/execute' as never, { callId, agent: { session: { id: session } } } as never, body as never) as Promise<unknown>
}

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
    expect(await suspension).toEqual([at('chat-1'), at('chat-2')])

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

  it('counts a step whose open tool calls all wait at the pipeline\'s ask as safe, but not while one runs', async () => {
    const ctx = new Context()
    const suspender = new TurnSuspender(ctx)
    const chat = standIn('chat-1')
    await running(ctx, chat)
    const session = { id: 'chat-1' }
    const event = (type: string, data: object) => ctx.emit('session/event' as never, session as never, { type, data } as never)
    event('tool/call', { callId: 'call-1' })
    event('tool/call', { callId: 'call-2' })
    await preExecute(ctx, 'chat-1', 'call-1', 'ask')
    event('approval/asked', { id: 'approval-1', callId: 'call-1' })

    const suspension = suspender.suspend(new AbortController().signal)
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(chat.cancellations).toEqual([])
    await preExecute(ctx, 'chat-1', 'call-2', 'ask')
    event('approval/asked', { id: 'approval-2', callId: 'call-2' })
    expect(await suspension).toEqual([at('chat-1')])
    expect(chat.cancellations).toEqual([SUSPENDED])
  })

  it('does not count an ask a running tool body makes as safe: it waits for that tool to end', async () => {
    const ctx = new Context()
    const suspender = new TurnSuspender(ctx)
    const chat = standIn('chat-1')
    await running(ctx, chat)
    const session = { id: 'chat-1' }
    const event = (type: string, data: object) => ctx.emit('session/event' as never, session as never, { type, data } as never)
    event('tool/call', { callId: 'call-1' })
    // The pipeline allowed the call and dispatched it; its body asks the person while it runs.
    await preExecute(ctx, 'chat-1', 'call-1', 'allow')
    const body = Promise.withResolvers<unknown>()
    const running1 = dispatch(ctx, 'chat-1', 'call-1', () => body.promise)
    event('approval/asked', { id: 'approval-1', callId: 'call-1' })

    const controller = new AbortController()
    const suspension = suspender.suspend(controller.signal)
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(chat.cancellations).toEqual([])

    // Asked before dispatch, then dispatched: once its body runs, an ask is no longer a safe point either.
    event('tool/call', { callId: 'call-2' })
    await preExecute(ctx, 'chat-1', 'call-2', 'ask')
    void dispatch(ctx, 'chat-1', 'call-2', () => Promise.resolve('ran'))
    event('approval/asked', { id: 'approval-2', callId: 'call-2' })
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(chat.cancellations).toEqual([])

    controller.abort(new Error('the restart\'s bound'))
    await expect(suspension).rejects.toThrow('the restart\'s bound')
    body.resolve('done')
    await running1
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

  it('names each top-level chat with its title and what a restart waits for, and stops only what has not paused', async () => {
    const ctx = new Context()
    const suspender = new TurnSuspender(ctx)
    const first = standIn('chat-1', undefined, [{ type: 'session/title', data: { title: 'Old' } }, { type: 'session/title', data: { title: '  Plan the trip  ' } }])
    const second = standIn('chat-2', undefined, [])
    const helper = standIn('helper-1', 'subagent')
    await running(ctx, first, second, helper)
    // No suspension requested: each is waited for until it ends. A helper is not a chat the person continues.
    expect(suspender.chats()).toEqual([{ id: 'chat-1', title: 'Plan the trip', state: 'running', live: true }, { id: 'chat-2', state: 'running', live: true }])
    // A title written later is the one named, cut to TITLE_LIMIT characters.
    ctx.emit('session/event' as never, { id: 'chat-2' } as never, { type: 'session/title', data: { title: 'B'.repeat(TITLE_LIMIT + 5) } } as never)
    expect(suspender.chats()[1]).toEqual({ id: 'chat-2', title: `${'B'.repeat(TITLE_LIMIT - 1)}…`, state: 'running', live: true })

    const suspension = suspender.suspend(new AbortController().signal)
    const parked = preStep(ctx, first, 2)
    await vi.waitFor(() => { expect(suspender.chats().map(chat => chat.state)).toEqual(['paused', 'finishing-step']) })
    // Stop what has not paused: the turn still in its step and the helper, cancelled as a stop cancels them.
    expect(suspender.stopUnpaused('stopped for the restart')).toBe(2)
    const stopped = { cause: { kind: 'hook', reason: 'stopped for the restart' }, options: undefined }
    expect(second.cancellations).toEqual([stopped])
    expect(helper.cancellations).toEqual([stopped])
    expect(first.cancellations).toEqual([])
    for (const subject of [second, helper]) await ctx.parallel('agent/status', { agent: subject.agent, status: 'idle' })

    expect(await suspension).toEqual([at('chat-1')])
    await expect(parked).rejects.toEqual({ kind: 'suspended' })
    await ctx.parallel('agent/status', { agent: first.agent, status: 'idle' })
    // The suspended chat stays named as paused until it continues.
    expect(suspender.chats()).toEqual([{ id: 'chat-1', title: 'Plan the trip', state: 'paused', live: false }])
    await suspender.resume(['chat-1']).catch(() => undefined)
    expect(suspender.chats()).toEqual([])
  })

  it('stops no turn it is suspending, though the cancel has taken its step off the safe point', async () => {
    const ctx = new Context()
    const suspender = new TurnSuspender(ctx)
    const chat = standIn('chat-1')
    // The turn takes a while to go idle after the suspending cancel, as a turn that settles its step does.
    const idle = Promise.withResolvers<void>()
    Object.assign(chat.agent, { whenIdle: () => idle.promise })
    await running(ctx, chat)
    const suspension = suspender.suspend(new AbortController().signal)
    const parked = preStep(ctx, chat, 2, ['steered'])
    await expect(parked).rejects.toEqual({ kind: 'suspended' })
    expect(chat.cancellations).toEqual([SUSPENDED])

    // A stop now would clear the input the suspension put back for the continued step.
    expect(suspender.chats()).toEqual([{ id: 'chat-1', state: 'paused', live: true }])
    expect(suspender.stopUnpaused('stopped for the restart')).toBe(0)
    expect(chat.cancellations).toEqual([SUSPENDED])
    idle.resolve()
    expect(await suspension).toEqual([at('chat-1')])
    expect(chat.spliced).toEqual([['steered']])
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
  it('names a live agent whose turn did not continue in place', async () => {
    const ctx = new Context()
    const live = standIn('chat-1')
    ctx.provide('agentLoop', { continueSuspendedTurn: () => false })
    ctx.provide('sessionController', { resolveAgent: () => Promise.reject(new Error('not used')) })
    ctx.provide('agents', { get: (id: string) => (id === 'chat-1' ? live.agent : undefined) })
    await expect(continueSuspendedChats(ctx, ['chat-1'])).rejects.toThrow('1 suspended chat(s) did not continue: chat-1')
  })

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

  it('names a chat whose resume closed its turn as interrupted, since its log had moved past the mark', async () => {
    const ctx = new Context()
    const closed = standIn('chat-1').agent
    const open = standIn('chat-2').agent
    Object.assign(closed.session, { snapshotEvents: () => [{ type: 'turn/start', data: { turn: 1 } }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'interrupted' } } }, { type: 'session/end-seed', data: {} }] })
    Object.assign(open.session, { snapshotEvents: () => [{ type: 'turn/start', data: { turn: 1 } }, { type: 'step/end', data: { turn: 1, step: 1 } }, { type: 'session/end-seed', data: {} }] })
    const info = vi.spyOn(ctx.logger, 'info')
    ctx.provide('sessionController', { resolveAgent: (id: string) => Promise.resolve({ agent: id === 'chat-1' ? closed : open }) })
    ctx.provide('agents', { get: () => undefined })

    await expect(continueSuspendedChats(ctx, ['chat-1', 'chat-2'])).rejects.toThrow('1 suspended chat(s) did not continue: chat-1')
    expect(info.mock.calls.map(call => String(call[0]))).toEqual(['turn suspender: continued chat chat-2'])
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

    await expect(continueSuspendedChats(ctx, ['chat-1', 'chat-2'])).rejects.toThrow('1 suspended chat(s) did not continue: chat-1')
    expect(resolved).toEqual(['chat-1', 'chat-2'])
  })
})

describe('SuspendedChats', () => {
  const WRITER = 'a'.repeat(32)
  const SUCCESSOR = 'b'.repeat(32)
  const VERSION = '1.2.3'
  const NOW = Date.parse('2026-12-01T12:00:00.000Z')
  const CHATS = [{ id: 'chat-1', turn: 2, step: 3, lastSeq: 17 }, { id: 'chat-2', turn: 1, step: 1, lastSeq: 4 }]

  function record(fields: Partial<Record<keyof SuspendedChatsRecord, unknown>> = {}): string {
    return JSON.stringify({ v: 1, writer: WRITER, writerVersion: VERSION, successor: SUCCESSOR, version: VERSION, writtenAt: new Date(NOW - 60_000).toISOString(), chats: CHATS, ...fields })
  }

  function home(text?: string): string {
    const dir = mkdtempSync(join(tmpdir(), 'delorun-suspended-'))
    homes.push(dir)
    mkdirSync(dirname(suspendedChatsPath(dir, PROFILE)), { recursive: true })
    if (text !== undefined) writeFileSync(suspendedChatsPath(dir, PROFILE), text)
    return dir
  }

  const as = (startId: string): SuspendedChatsBinding => ({ startId, version: VERSION, now: () => NOW })
  const marksOf = (root: Context) => root.get(CONTINUATIONS_KEY as never) as { take(id: string): unknown } | undefined

  it.each([['the successor the restart named', SUCCESSOR], ['the process that wrote it, booting its Host again', WRITER]])(
    'marks the chats with where each log ended for %s, and keeps the record until the Host accepts',
    (_who, startId) => {
      const dir = home(record())
      const root = new Context()
      const log = vi.fn()
      const suspended = new SuspendedChats(dir, PROFILE, as(startId), log)
      suspended.provide(root)

      expect(suspended.ids).toEqual(['chat-1', 'chat-2'])
      expect(marksOf(root)?.take('chat-1')).toEqual({ turn: 2, step: 3, lastSeq: 17 })
      expect(marksOf(root)?.take('chat-1')).toBeUndefined()
      expect(marksOf(root)?.take('chat-3')).toBeUndefined()
      // Until the Host accepts, a failed successor leaves the record to its predecessor's Host.
      expect(existsSync(suspendedChatsPath(dir, PROFILE))).toBe(true)
      expect(suspended.accept()).toBe(true)
      expect(existsSync(suspendedChatsPath(dir, PROFILE))).toBe(false)
      expect(log).not.toHaveBeenCalled()
    },
  )

  // An update's record: the writer runs the version it updates from, the successor the target.
  const FROM = '1.2.2'
  const update = record({ writerVersion: FROM })
  const on = (startId: string, version: string): SuspendedChatsBinding => ({ startId, version, now: () => NOW })

  it.each([['the update\'s successor, on the target', on(SUCCESSOR, VERSION)], ['the process that wrote it, booting its Host again on the version it updated from (an automatic rollback)', on(WRITER, FROM)]])(
    'marks an update\'s chats for %s',
    (_who, binding) => {
      const dir = home(update)
      const root = new Context()
      const log = vi.fn()
      const suspended = new SuspendedChats(dir, PROFILE, binding, log)
      suspended.provide(root)
      expect(suspended.ids).toEqual(['chat-1', 'chat-2'])
      expect(marksOf(root)?.take('chat-2')).toEqual({ turn: 1, step: 1, lastSeq: 4 })
      expect(log).not.toHaveBeenCalled()
    },
  )

  it.each([
    ['the successor on the version the update left', on(SUCCESSOR, FROM)],
    ['the writer on the target', on(WRITER, VERSION)],
    ['another start on either version', on('c'.repeat(32), FROM)],
  ])('marks nothing of an update\'s record for %s, and removes it', (_case, binding) => {
    const dir = home(update)
    const root = new Context()
    const log = vi.fn()
    const suspended = new SuspendedChats(dir, PROFILE, binding, log)
    suspended.provide(root)
    expect(marksOf(root)).toBeUndefined()
    expect(log).toHaveBeenCalledOnce()
    expect(existsSync(suspendedChatsPath(dir, PROFILE))).toBe(false)
  })

  it('names the agent loop\'s slot', () => {
    expect(CONTINUATIONS_KEY).toBe('suspendedTurnContinuations')
  })

  it('marks nothing without a record', () => {
    const dir = home()
    const root = new Context()
    const log = vi.fn()
    const suspended = new SuspendedChats(dir, PROFILE, as(SUCCESSOR), log)
    suspended.provide(root)
    expect(marksOf(root)).toBeUndefined()
    expect(suspended.ids).toEqual([])
    expect(suspended.accept()).toBe(true)
    expect(log).not.toHaveBeenCalled()
  })

  it.each([
    ['another start\'s record (a foreign or left-over one)', record(), as('c'.repeat(32))],
    ['a record written on another runtime', record({ version: '1.2.4' }), as(SUCCESSOR)],
    ['a record that names no writer\'s runtime', record({ writerVersion: undefined }), as(WRITER)],
    ['a record over ten minutes old', record({ writtenAt: new Date(NOW - 10 * 60_000 - 1).toISOString() }), as(SUCCESSOR)],
    ['a record written in the future', record({ writtenAt: new Date(NOW + 60_000).toISOString() }), as(SUCCESSOR)],
    ['a record from a source checkout start', record(), { startId: SUCCESSOR, version: undefined, now: () => NOW }],
    ['text that is not JSON', 'not json', as(SUCCESSOR)],
    ['the first version\'s bare list of ids', JSON.stringify(['chat-1']), as(SUCCESSOR)],
    ['a chat without where its log ended', record({ chats: [{ id: 'chat-1', turn: 1, step: 1 }] }), as(SUCCESSOR)],
    ['a chat id with a path in it', record({ chats: [{ id: '../chat-1', turn: 1, step: 1, lastSeq: 4 }] }), as(SUCCESSOR)],
    ['more chats than a record holds', record({ chats: Array.from({ length: 1001 }, (_, index) => ({ id: `chat-${String(index)}`, turn: 1, step: 1, lastSeq: 4 })) }), as(SUCCESSOR)],
  ])('marks nothing for %s, logs it and removes it', (_case, text, binding) => {
    const dir = home(text)
    const root = new Context()
    const log = vi.fn()
    const suspended = new SuspendedChats(dir, PROFILE, binding, log)
    suspended.provide(root)
    expect(marksOf(root)).toBeUndefined()
    expect(suspended.ids).toEqual([])
    expect(log).toHaveBeenCalledOnce()
    expect(existsSync(suspendedChatsPath(dir, PROFILE))).toBe(false)
  })

  it('does not refuse the boot when the record cannot be read or removed', () => {
    const dir = home()
    mkdirSync(suspendedChatsPath(dir, PROFILE))
    const root = new Context()
    const log = vi.fn()
    const suspended = new SuspendedChats(dir, PROFILE, as(SUCCESSOR), log)
    expect(() => { suspended.provide(root) }).not.toThrow()
    expect(marksOf(root)).toBeUndefined()
    expect(log).toHaveBeenCalledTimes(2)
  })

  it('holds a named chat\'s steps until the Host accepts, and lets other chats\' steps through', async () => {
    const dir = home(record())
    const root = new Context()
    const suspended = new SuspendedChats(dir, PROFILE, as(SUCCESSOR), vi.fn())
    suspended.provide(root)
    const named = standIn('chat-1')
    const other = standIn('chat-9')

    await expect(preStep(root, other, 2)).resolves.toMatchObject({ kind: 'enter' })
    let entered = false
    const held = preStep(root, named, 4).then((decision) => { entered = true; return decision })
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(entered).toBe(false)
    expect(suspended.accept()).toBe(true)
    await expect(held).resolves.toMatchObject({ kind: 'enter' })
  })

  it('continues nothing when the record cannot be removed: the marks are dropped and a held step fails', async () => {
    const dir = home(record())
    const root = new Context()
    const log = vi.fn()
    const suspended = new SuspendedChats(dir, PROFILE, as(SUCCESSOR), log)
    suspended.provide(root)
    const held = preStep(root, standIn('chat-1'), 4)
    chmodSync(dirname(suspendedChatsPath(dir, PROFILE)), 0o500)

    expect(suspended.accept()).toBe(false)
    await expect(held).rejects.toThrow('could not be removed')
    expect(marksOf(root)?.take('chat-2')).toBeUndefined()
    expect(log).toHaveBeenCalledOnce()
    expect(suspended.accept()).toBe(false)
    // The chat is not stuck: its next turn's steps run.
    await expect(preStep(root, standIn('chat-1'), 1)).resolves.toMatchObject({ kind: 'enter' })
  })
})
