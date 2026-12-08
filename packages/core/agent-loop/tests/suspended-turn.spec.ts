import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId, suspendedTurnTail } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { defineContentToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import AgentLoop, { SUSPENDED_TURN_CONTINUATIONS_KEY, type SuspendedTurnContinuations, type SuspendedTurnMark } from '@deepseek-ai/dsh-agent-loop'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { MockAdapter, textResponse, toolCallResponse } from './mock-adapter.ts'

const dirs: string[] = []
afterEach(async () => { for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true }) })

/** Marks a launcher sets: each is taken once. */
function marks(
  entries: Readonly<Record<string, SuspendedTurnMark>>,
): SuspendedTurnContinuations & { readonly left: Map<string, SuspendedTurnMark> } {
  const left = new Map(Object.entries(entries))
  return {
    left,
    take: (id) => {
      const mark = left.get(id)
      left.delete(id)
      return mark
    },
  }
}

/**
 * Mount one Host over a session store, with the launcher's continuation marks provided before the loop mounts.
 * @returns the context and how often the `probe` tool ran.
 */
async function mountHost(
  root: string, adapter: MockAdapter, continuations?: SuspendedTurnContinuations,
): Promise<{ ctx: Context; runs: string[] }> {
  const ctx = new Context()
  if (continuations !== undefined) ctx.provide(SUSPENDED_TURN_CONTINUATIONS_KEY, continuations)
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolExecutor)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(JsonlSessionPersistence, { root })
  await ctx.plugin(AgentLoop, { agents: [] })
  ctx.llm.registerAdapter(['mock'], adapter)
  const runs: string[] = []
  ctx.tools.register(defineContentToolFixture({
    name: 'probe', description: 'probe', parameters: {},
    async execute() { runs.push('probe'); return [{ type: 'text', text: 'probed' }] },
  }))
  return { ctx, runs }
}

/** Suspend every turn at the `agent/pre-step` of its step 2, as the Host's suspender does at a step boundary. */
function suspendAtStepTwo(ctx: Context): void {
  ctx.on('agent/pre-step', async ({ agent, step }, next) => {
    if (step === 2) agent.cancel({ kind: 'suspended' }, { keepInbox: true })
    return next()
  }, { prepend: true })
}

const user = (text: string) => createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })

/** @returns each turn and step event's type with its turn and step, in log order. */
function shape(events: readonly SessionEvent[]): string[] {
  return events.flatMap((event) => {
    switch (event.type) {
      case 'turn/start': return [`turn/start ${String(event.data.turn)}`]
      case 'turn/end': return [`turn/end ${String(event.data.turn)} ${event.data.reason.kind}`]
      case 'step/start': return [`step/start ${String(event.data.turn)}.${String(event.data.step)}`]
      default: return []
    }
  })
}

async function root(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-suspended-'))
  dirs.push(dir)
  return dir
}

const options = { provider: 'mock', model: 'mock' } as const

/**
 * Run one turn that calls `probe` in step 1 and is suspended before step 2, then stop the Host.
 * @returns the mark a restart writes for it: where the log ends.
 */
async function suspendedSession(dir: string, id: SessionId, queued?: string): Promise<SuspendedTurnMark> {
  const first = new MockAdapter([toolCallResponse('call-1', 'probe', {})])
  const { ctx, runs } = await mountHost(dir, first)
  suspendAtStepTwo(ctx)
  const { agent } = await ctx.agents.create({ sessionId: id, meta: { cwd: '/w' }, agentOptions: options })
  agent.followup(user('do it'))
  await vi.waitFor(() => { expect(runs).toEqual(['probe']) })
  await waitIdle(agent)
  if (queued !== undefined) {
    // A prompt sent while the turn is suspended waits in the queue: it opens no turn inside the open one.
    agent.followup(user(queued))
    await waitIdle(agent)
    expect(agent.inbox.nextTurn).toHaveLength(1)
  }
  expect(first.requests).toHaveLength(1)
  expect(shape(agent.session.snapshotEvents())).toEqual(['turn/start 1', 'step/start 1.1'])
  const mark = suspendedTurnTail(agent.session.snapshotEvents())
  await ctx.fiber.dispose()
  if (mark === undefined) throw new Error('the suspended log has no suspended tail')
  return mark
}

describe('a turn suspended at a step boundary', () => {
  it('leaves its turn open with no turn end, at a tail suspendedTurnTail reads', async () => {
    const dir = await root()
    const id = SessionId('suspended-open')
    await suspendedSession(dir, id)
    const { ctx } = await mountHost(dir, new MockAdapter([]))
    const handle = await ctx.sessionPersistence.open(id, 'read')
    const events = (await handle.read()).events
    await handle.close()
    expect(suspendedTurnTail(events)).toEqual({ turn: 1, step: 1, lastSeq: events.at(-1)?.seq })
    await ctx.fiber.dispose()
  })

  it('reads no suspended tail from a log that ends inside a step or with a tool call that has no result', async () => {
    const dir = await root()
    const id = SessionId('suspended-tails')
    await suspendedSession(dir, id)
    const { ctx } = await mountHost(dir, new MockAdapter([]))
    const handle = await ctx.sessionPersistence.open(id, 'read')
    const events = (await handle.read()).events
    await handle.close()
    const stepEnd = events.findLastIndex(event => event.type === 'step/end')
    expect(stepEnd).toBeGreaterThan(0)
    // The log stops before its last step closed: a crash mid-step.
    expect(suspendedTurnTail(events.slice(0, stepEnd))).toBeUndefined()
    // The log stops after the tool call, before its result: the call may have run.
    const result = events.findIndex(event => event.type === 'tool/result')
    expect(result).toBeGreaterThan(0)
    expect(suspendedTurnTail(events.slice(0, result))).toBeUndefined()
    await ctx.fiber.dispose()
  })

  it('continues on a resume of a marked session: the same turn takes its next step, and the tool ran once', async () => {
    const dir = await root()
    const id = SessionId('suspended-continued')
    const mark = await suspendedSession(dir, id)
    const second = new MockAdapter([textResponse('finished')])
    const continuations = marks({ [id]: mark })
    const { ctx, runs } = await mountHost(dir, second, continuations)

    const { agent } = await ctx.agents.resume({ resumeSessionId: id, agentOptions: options })
    await vi.waitFor(() => { expect(second.requests).toHaveLength(1) })
    await agent.whenIdle()

    expect(shape(agent.session.snapshotEvents())).toEqual(['turn/start 1', 'step/start 1.1', 'step/start 1.2', 'turn/end 1 completed'])
    expect(runs).toEqual([])
    expect(continuations.left.size).toBe(0)
    await ctx.fiber.dispose()
  })

  it('keeps a prompt sent while the turn is suspended queued, and answers it after the turn continues', async () => {
    const dir = await root()
    const id = SessionId('suspended-queued')
    const mark = await suspendedSession(dir, id, 'sent while suspended')
    const second = new MockAdapter([textResponse('finished'), textResponse('answered the queue')])
    const { ctx } = await mountHost(dir, second, marks({ [id]: mark }))

    const { agent } = await ctx.agents.resume({ resumeSessionId: id, agentOptions: options })
    await vi.waitFor(() => { expect(second.requests).toHaveLength(2) })
    await agent.whenIdle()

    expect(shape(agent.session.snapshotEvents())).toEqual([
      'turn/start 1', 'step/start 1.1', 'step/start 1.2', 'turn/end 1 completed',
      'turn/start 2', 'step/start 2.1', 'turn/end 2 completed',
    ])
    expect(agent.inbox.nextTurn).toHaveLength(0)
    await ctx.fiber.dispose()
  })

  it('is closed as interrupted, as after a crash, on a resume of a session that is not marked', async () => {
    const dir = await root()
    const id = SessionId('suspended-unmarked')
    const mark = await suspendedSession(dir, id)
    const second = new MockAdapter([])
    const continuations = marks({ 'another-session': mark })
    const { ctx } = await mountHost(dir, second, continuations)

    const { agent } = await ctx.agents.resume({ resumeSessionId: id, agentOptions: options })
    await agent.whenIdle()

    expect(shape(agent.session.snapshotEvents())).toEqual(['turn/start 1', 'step/start 1.1', 'turn/end 1 interrupted'])
    expect(second.requests).toHaveLength(0)
    expect([...continuations.left.keys()]).toEqual(['another-session'])
    await ctx.fiber.dispose()
  })

  it.each([
    ['the log has moved on since the mark', (mark: SuspendedTurnMark) => ({ ...mark, lastSeq: mark.lastSeq - 1 })],
    ['the mark names another step', (mark: SuspendedTurnMark) => ({ ...mark, step: mark.step + 1 })],
    ['the mark names another turn', (mark: SuspendedTurnMark) => ({ ...mark, turn: mark.turn + 1 })],
  ])('is closed as interrupted, with nothing run, on a resume whose mark does not match the log: %s', async (_case, wrong) => {
    const dir = await root()
    const id = SessionId('suspended-mismatch')
    const mark = await suspendedSession(dir, id)
    const second = new MockAdapter([textResponse('must not be asked')])
    const continuations = marks({ [id]: wrong(mark) })
    const { ctx, runs } = await mountHost(dir, second, continuations)

    const { agent } = await ctx.agents.resume({ resumeSessionId: id, agentOptions: options })
    await agent.whenIdle()

    expect(shape(agent.session.snapshotEvents())).toEqual(['turn/start 1', 'step/start 1.1', 'turn/end 1 interrupted'])
    expect(second.requests).toHaveLength(0)
    expect(runs).toEqual([])
    expect(continuations.left.size).toBe(0)
    await ctx.fiber.dispose()
  })

  it('keeps a send made while the continued session publishes queued until the turn has continued', async () => {
    const dir = await root()
    const id = SessionId('suspended-latched')
    const mark = await suspendedSession(dir, id)
    const second = new MockAdapter([textResponse('finished'), textResponse('answered the latched send')])
    const { ctx } = await mountHost(dir, second, marks({ [id]: mark }))

    // The setup runs inside the publication's maintenance, so this send is latched until it ends.
    const { agent } = await ctx.agents.resume({
      resumeSessionId: id,
      agentOptions: options,
      setup: (_agentCtx, published) => { published.followup(user('sent during publication')) },
    })
    await vi.waitFor(() => { expect(second.requests).toHaveLength(2) })
    await waitIdle(agent)

    expect(shape(agent.session.snapshotEvents())).toEqual([
      'turn/start 1', 'step/start 1.1', 'step/start 1.2', 'turn/end 1 completed',
      'turn/start 2', 'step/start 2.1', 'turn/end 2 completed',
    ])
    await ctx.fiber.dispose()
  })

  it('continues once: the mark is taken by the first resume, and a later resume finds a closed turn', async () => {
    const dir = await root()
    const id = SessionId('suspended-once')
    const mark = await suspendedSession(dir, id)
    const continuations = marks({ [id]: mark })
    const second = new MockAdapter([textResponse('finished')])
    const host = await mountHost(dir, second, continuations)
    const resumed = await host.ctx.agents.resume({ resumeSessionId: id, agentOptions: options })
    await vi.waitFor(() => { expect(second.requests).toHaveLength(1) })
    await resumed.agent.whenIdle()
    await host.ctx.fiber.dispose()

    const third = new MockAdapter([])
    const again = await mountHost(dir, third, continuations)
    const { agent } = await again.ctx.agents.resume({ resumeSessionId: id, agentOptions: options })
    await agent.whenIdle()
    expect(shape(agent.session.snapshotEvents()).filter(line => line.startsWith('turn/'))).toEqual(['turn/start 1', 'turn/end 1 completed'])
    expect(third.requests).toHaveLength(0)
    await again.ctx.fiber.dispose()
  })

  it('takes the mark of a session whose log ends in a closed turn, and resumes it as usual', async () => {
    const dir = await root()
    const id = SessionId('closed-marked')
    const first = new MockAdapter([textResponse('done')])
    const host = await mountHost(dir, first)
    const created = await host.ctx.agents.create({ sessionId: id, meta: { cwd: '/w' }, agentOptions: options })
    created.agent.followup(user('hello'))
    await vi.waitFor(() => { expect(first.requests).toHaveLength(1) })
    await created.agent.whenIdle()
    await host.ctx.fiber.dispose()

    const continuations = marks({ [id]: { turn: 1, step: 1, lastSeq: 0 } })
    const second = new MockAdapter([])
    const again = await mountHost(dir, second, continuations)
    const { agent } = await again.ctx.agents.resume({ resumeSessionId: id, agentOptions: options })
    await agent.whenIdle()
    expect(shape(agent.session.snapshotEvents())).toEqual(['turn/start 1', 'step/start 1.1', 'turn/end 1 completed'])
    expect(second.requests).toHaveLength(0)
    expect(continuations.left.size).toBe(0)
    await again.ctx.fiber.dispose()
  })

  it('continues in the same Host through continueSuspendedTurn, once, and not for an agent without a suspended turn', async () => {
    const dir = await root()
    const adapter = new MockAdapter([toolCallResponse('call-1', 'probe', {}), textResponse('finished')])
    const { ctx, runs } = await mountHost(dir, adapter)
    let suspend = true
    ctx.on('agent/pre-step', async ({ agent, step }, next) => {
      if (step === 2 && suspend) agent.cancel({ kind: 'suspended' }, { keepInbox: true })
      return next()
    }, { prepend: true })
    const { agent } = await ctx.agents.create({ sessionId: SessionId('suspended-live'), meta: { cwd: '/w' }, agentOptions: options })
    agent.followup(user('do it'))
    await vi.waitFor(() => { expect(runs).toEqual(['probe']) })
    await waitIdle(agent)
    expect(adapter.requests).toHaveLength(1)

    suspend = false
    expect(ctx.agentLoop.continueSuspendedTurn(agent)).toBe(true)
    await vi.waitFor(() => { expect(adapter.requests).toHaveLength(2) })
    await waitIdle(agent)
    expect(shape(agent.session.snapshotEvents())).toEqual(['turn/start 1', 'step/start 1.1', 'step/start 1.2', 'turn/end 1 completed'])
    expect(ctx.agentLoop.continueSuspendedTurn(agent)).toBe(false)
    await ctx.fiber.dispose()
  })
})

async function waitIdle(agent: Agent): Promise<void> {
  await vi.waitFor(() => { expect(agent.status).toBe('idle') })
  await agent.whenIdle()
}
