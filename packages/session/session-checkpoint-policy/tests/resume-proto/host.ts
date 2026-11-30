/**
 * Prototype (proto/resume, stage 1 package `resume`): one Host process for the pause, persist, restart, resume loop.
 *
 * `run` mode starts a chat, runs its turn under a scripted model and, on the driver's `suspend` message, pauses the turn
 * at its next safe point, records it as suspended and stops the Host (disposes the context) like a restart's stop.
 * `resume` mode is the successor: a fresh process on the same session store resumes the recorded chats and continues
 * each turn where it stopped. No real model and no key: the model is {@link ScriptedAdapter}.
 *
 * The side-effect tool `effect` appends one line per execution to `effects.log` before it waits, so a repeated
 * execution is visible as a second line for a plan step.
 *
 * Usage (from the repository root, through the driver `run.ts`):
 *   node --import tsx host.ts <run|resume> <root> <scenario-json>
 * @module
 */
import { appendFile, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage, LlmAdapter, ToolCallId, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId, type SessionEvent } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import * as Spawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import * as ToolSubagent from '@deepseek-ai/dsh-tool-subagent'
import * as checkpointPolicy from '../../src/index.ts'

/** What a scenario sets; every field is optional. Plan index i is the i-th model step of the turn (0-based). */
export interface Scenario {
  /** Milliseconds before the first chunk, by plan index: "waiting on the model". */
  readonly modelDelayMs?: Readonly<Record<string, number>>
  /** Text chunks streamed before the step's tool call, by plan index, and the gap between them: "mid-stream". */
  readonly streamChunks?: Readonly<Record<string, number>>
  readonly chunkGapMs?: number
  /** Milliseconds the `effect` tool runs after its side effect, by plan index: "mid-tool". */
  readonly toolMs?: Readonly<Record<string, number>>
  /** Plan indexes whose tool call needs the person's approval: "waiting for an approval". */
  readonly approval?: readonly number[]
  /** Number of `effect` calls before the final text (default 2). */
  readonly calls?: number
  /** How the Host suspends: `safe-point` waits for the next step boundary; `now` cancels at once (the unsafe variant). */
  readonly policy?: 'safe-point' | 'now'
  /** Upper bound of the wait for safe points, in milliseconds (default 60 000). */
  readonly drainBoundMs?: number
  /** The parent delegates to a helper agent (in-process spawn) whose one `effect` runs for `toolMs.c0`. */
  readonly helper?: boolean
  /** Today's crash path: the driver's `suspend` kills the Host at once, and the successor repairs and resumes as today. */
  readonly crash?: boolean
}

const SESSION = SessionId('resume-proto-chat')
const [mode, root, scenarioJson] = process.argv.slice(2)
if ((mode !== 'run' && mode !== 'resume') || root === undefined || scenarioJson === undefined) {
  throw new Error('usage: host.ts <run|resume> <root> <scenario-json>')
}
const scenario = JSON.parse(scenarioJson) as Scenario
const calls = scenario.calls ?? 2
const effectsLog = join(root, 'effects.log')
const suspendedFile = join(root, 'suspended.json')
const requestsLog = join(root, 'requests.log')
/**
 * Which build of the code this Host runs: the driver gives the successor v2, which loads a changed module
 * (`effect-v2.ts`: the tool's schema and description, and the model's call to it).
 */
const CODE_VERSION = process.env.PROTO_CODE_VERSION ?? 'v1'
const build = CODE_VERSION === 'v2' ? await import('./effect-v2.ts') : await import('./effect-v1.ts')

/** Send one line to the driver over IPC. */
function report(message: Record<string, unknown>): void {
  process.send?.({ ...message, t: Date.now(), pid: process.pid, mode })
}

/**
 * A deterministic model: the reply depends only on the request's history, so a successor process continues the same
 * script. Plan: `calls` tool calls of `effect`, then a final text. A tool result that is an error makes it issue the
 * same plan step again, as a model that retries a failed call would.
 */
class ScriptedAdapter extends LlmAdapter {
  declare helper: (options: GenerateOptions) => AsyncIterable<StreamChunk>
  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    if (scenario.helper === true) {
      yield * this.helper(options)
      return
    }
    const results = options.messages.filter(message => message.role === 'tool')
    const succeeded = results.filter(message => !('isError' in message && message.isError)).length
    const index = succeeded
    await appendFile(requestsLog, `${process.pid} ${mode} plan=${index} results=${results.length}\n`)
    report({ type: 'model-request', index })
    const delay = scenario.modelDelayMs?.[String(index)] ?? 0
    if (delay > 0) await sleep(delay, undefined, { signal: options.signal })
    const chunks = scenario.streamChunks?.[String(index)] ?? 0
    if (chunks > 0) {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      let text = ''
      for (let i = 0; i < chunks; i++) {
        const piece = `w${i} `
        text += piece
        yield { type: 'text-delta', index: 0, text: piece }
        report({ type: 'chunk', index, i })
        await sleep(scenario.chunkGapMs ?? 100, undefined, { signal: options.signal })
      }
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    }
    if (index >= calls) {
      const at = chunks > 0 ? 1 : 0
      yield { type: 'block-start', index: at, blockType: 'text' }
      yield { type: 'text-delta', index: at, text: 'done' }
      yield { type: 'block-end', index: at, block: { type: 'text', text: 'done' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    const at = chunks > 0 ? 1 : 0
    const id = ToolCallId(`call-${index}-${results.length}`)
    const name = scenario.approval?.includes(index) === true ? 'guarded_effect' : 'effect'
    yield { type: 'block-start', index: at, blockType: 'tool-call' }
    yield { type: 'block-end', index: at, block: { type: 'tool-call', id, name, arguments: build.callArguments(index) } }
    yield { type: 'finish', reason: { kind: 'tool-calls' } }
  }
}

/** A helper scenario's chunks: a tool call, or a final text. */
function reply(content: { call?: { id: string; name: string; args: object }; text?: string }): StreamChunk[] {
  if (content.call !== undefined) {
    const id = ToolCallId(content.call.id)
    const block = { type: 'tool-call' as const, id, name: content.call.name, arguments: JSON.stringify(content.call.args) }
    return [{ type: 'block-start', index: 0, blockType: 'tool-call' }, { type: 'block-end', index: 0, block }, { type: 'finish', reason: { kind: 'tool-calls' } }]
  }
  const text = content.text ?? ''
  return [{ type: 'block-start', index: 0, blockType: 'text' }, { type: 'text-delta', index: 0, text }, { type: 'block-end', index: 0, block: { type: 'text', text } }, { type: 'finish', reason: { kind: 'stop' } }]
}

/** Prototype of the helper case: who asks (parent or child) is read from the request's history. */
ScriptedAdapter.prototype.helper = async function * (options: GenerateOptions): AsyncIterable<StreamChunk> {
  const all = JSON.stringify(options.messages)
  // A spawned helper starts fresh: only the parent's history holds the person's first prompt.
  const child = !all.includes('do the two effects')
  const results = options.messages.filter(message => message.role === 'tool').length
  await appendFile(requestsLog, `${process.pid} ${mode} plan=${child ? 'c' : 'p'}${results} results=${results}\n`)
  report({ type: 'model-request', index: `${child ? 'c' : 'p'}${results}` })
  if (child) {
    yield * reply(results === 0 ? { call: { id: `child-0-${results}`, name: 'effect', args: {} } } : { text: 'child done' })
    return
  }
  if (results === 0) yield * reply({ call: { id: 'parent-delegate', name: 'subagent', args: { description: 'helper', prompt: 'child task: run one effect' } } })
  else if (all.includes('child done')) yield * reply({ text: 'done' })
  else yield * reply({ text: 'waiting for the helper' })
}

/** The approval channel as the tool pipeline sees it: waits for the driver's `approve`, or the call's cancellation. */
class ApprovalStandIn {
  readonly pending = new Map<string, { agent: Agent; resolve: (outcome: string) => void }>()

  request(request: { agent: Agent; callId: string; signal: AbortSignal }): Promise<string> {
    return new Promise((resolve) => {
      if (request.signal.aborted) { resolve('cancelled'); return }
      const done = (outcome: string): void => { this.pending.delete(request.callId); resolve(outcome) }
      this.pending.set(request.callId, { agent: request.agent, resolve: done })
      request.signal.addEventListener('abort', () => { done('cancelled') }, { once: true })
      report({ type: 'approval-asked', callId: request.callId })
    })
  }

  approveAll(): void {
    for (const { resolve } of [...this.pending.values()]) resolve('allowed-once')
  }

  waitingFor(agent: Agent): number {
    return [...this.pending.values()].filter(entry => entry.agent === agent).length
  }
}

/**
 * The safe-point coordinator (the Delorun side of the prototype). While a suspension is requested, a running turn
 * parks at its next step boundary: the `agent/pre-step` of a later step, where the previous step's model reply and
 * tool results are durable and nothing is in flight. It puts back the input the step had claimed, so nothing is lost.
 * A turn whose only open tool calls wait for the person's approval also counts as safe: cancelling it settles those
 * calls as not run.
 */
class Suspender {
  requested = false
  /** Settles when a request is withdrawn, so parked turns go on. */
  withdrawn = Promise.withResolvers<undefined>()
  readonly parked = new Set<Agent>()
  /** Open tool calls per session: recorded `tool/call` without its `tool/result`. */
  private readonly openCalls = new Map<string, Set<string>>()

  constructor(ctx: Context, private readonly approvals: ApprovalStandIn) {
    ctx.on('agent/pre-step', async ({ agent, messages, step, signal }, next) => {
      if (step > 1 && this.requested) {
        if (messages.length > 0) agent.inbox.splice('next-step', 0, 0, messages)
        this.parked.add(agent)
        report({ type: 'parked', step })
        const aborted = new Promise<never>((_resolve, reject) => {
          if (signal.aborted) reject(signal.reason as Error)
          signal.addEventListener('abort', () => { reject(signal.reason as Error) }, { once: true })
        })
        await Promise.race([aborted, this.withdrawn.promise])
        this.parked.delete(agent)
      }
      return next()
    }, { prepend: true })
    ctx.on('session/event', (session, event: SessionEvent) => {
      const open = this.openCalls.get(session.id) ?? new Set<string>()
      this.openCalls.set(session.id, open)
      if (event.type === 'tool/call') open.add(event.data.callId)
      if (event.type === 'tool/result') open.delete(event.data.message.source.callId)
      if (event.type === 'step/end') open.clear()
    })
  }

  /** Whether the agent is at a safe point now. */
  safe(agent: Agent): boolean {
    if (agent.status === 'idle' || this.parked.has(agent)) return true
    const open = this.openCalls.get(agent.id)?.size ?? 0
    return open > 0 && this.approvals.waitingFor(agent) === open
  }
}

const ctx = new Context()
await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
await ctx.plugin(AgentLoop, { agents: [] })
await ctx.plugin(JsonlSessionPersistence, { root: join(root, 'sessions'), compression: 'none' })
// The base bundle's durability checkpoints: the log is flushed before each model request and tool side effect.
await ctx.plugin(checkpointPolicy)
ctx.llm.registerAdapter(['scripted'], new ScriptedAdapter())
const approvals = new ApprovalStandIn()
ctx.provide('approval', approvals as never)
const suspender = new Suspender(ctx, approvals)
if (scenario.helper === true) {
  await ctx.plugin(SubagentRuntime)
  await ctx.plugin(Spawn, { providerName: 'spawn' })
  await ctx.plugin(ToolSubagent, { provider: 'spawn' })
}
/** Every agent this Host has run, parents and helpers. */
const known = new Set<Agent>()
ctx.on('agent/status', ({ agent }) => { known.add(agent) })

for (const name of ['effect', 'guarded_effect']) {
  ctx.tools.register(build.effectTool(name, { effectsLog, mode, toolMs: scenario.toolMs ?? {}, report }))
}
ctx.on('tools/pre-execute', async (exec, next) => exec.name === 'guarded_effect' ? { kind: 'ask', reason: 'a guarded effect' } : next())

ctx.on('session/event', (_session, event: SessionEvent) => {
  const data = event.data as { turn?: number; step?: number }
  report({ type: 'event', event: event.type, turn: data.turn, step: data.step })
})

const agentOptions = { provider: 'scripted', model: 'scripted' }

/** Wait until every running agent is at a safe point, then cancel each with `suspended` and stop the Host. */
async function suspend(agents: readonly Agent[]): Promise<void> {
  report({ type: 'suspend-requested' })
  suspender.requested = true
  if (scenario.policy !== 'now') {
    const bound = Date.now() + (scenario.drainBoundMs ?? 60_000)
    while (!agents.every(agent => suspender.safe(agent))) {
      if (Date.now() > bound) {
        // Past the bound: today's "keep waiting" choice. The restart is withdrawn, parked turns go on, and the turn
        // ends on this Host; nothing is cancelled.
        report({ type: 'drain-timeout' })
        suspender.requested = false
        suspender.withdrawn.resolve(undefined)
        return
      }
      await sleep(5)
    }
  }
  report({ type: 'safe-point' })
  const suspended: string[] = []
  for (const agent of agents) {
    if (agent.status === 'idle' && !suspender.parked.has(agent)) continue
    agent.cancel({ kind: 'suspended' }, { keepInbox: true })
    suspended.push(agent.id)
  }
  await Promise.all(agents.map(async (agent) => { while (agent.status !== 'idle') await sleep(2) }))
  await writeFile(suspendedFile, JSON.stringify(suspended))
  report({ type: 'suspended', sessions: suspended })
  await ctx.fiber.dispose()
  report({ type: 'host-stopped' })
  process.exit(0)
}

if (mode === 'run') {
  const handle = await ctx.agents.create({ sessionId: SESSION, agentOptions })
  process.on('message', (message: { type: string }) => {
    // Today's crash path: no safe point, no record; the successor's repair closes the open call as unknown.
    if (message.type === 'suspend' && scenario.crash === true) process.kill(process.pid, 'SIGKILL')
    if (message.type === 'suspend') void suspend([...known])
    if (message.type === 'approve') approvals.approveAll()
    // A graceful stop, so the store writes the log's tail.
    if (message.type === 'stop') void ctx.fiber.dispose().then(() => process.exit(0))
    if (message.type === 'followup') {
      handle.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'and then say done' }], source: { kind: 'user' } }))
    }
  })
  report({ type: 'ready' })
  handle.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'do the two effects' }], source: { kind: 'user' } }))
} else {
  report({ type: 'booted' })
  const ids = scenario.crash === true ? [SESSION] : JSON.parse(await readFile(suspendedFile, 'utf8')) as string[]
  process.on('message', (message: { type: string }) => {
    if (message.type === 'approve') approvals.approveAll()
  })
  const handles = await Promise.all(ids.map(id => ctx.agents.resume({
    resumeSessionId: SessionId(id), agentOptions, ...scenario.crash === true ? {} : { continueSuspendedTurn: true },
  })))
  report({ type: 'resumed', sessions: ids })
  // After today's crash repair the turn is closed; the person asks the chat to go on, and the model sees the unknown
  // outcome of the call that was running.
  if (scenario.crash === true) {
    for (const handle of handles) handle.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'please continue' }], source: { kind: 'user' } }))
  }
  // Wait until every agent, resumed or woken, has been idle for a while.
  let quietSince = Date.now()
  while (Date.now() - quietSince < (scenario.helper === true ? 1500 : 20)) {
    if ([...known, ...handles.map(handle => handle.agent)].some(agent => agent.status !== 'idle')) quietSince = Date.now()
    await sleep(5)
  }
  report({ type: 'turn-finished' })
  await ctx.fiber.dispose()
  process.exit(0)
}
