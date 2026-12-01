/**
 * A turn a restart suspends while its `bash` call waits at the tool pipeline's own ask (L385, PR #345), with the real
 * approval service, pipeline, agent loop and session store: the call settles as aborted before dispatch, the turn stays
 * open, and the marked resume on the next Host asks the person again before anything runs. The command runs once,
 * after the person allows it there.
 */
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionId, suspendedTurnTail, type SessionEvent } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop, { SUSPENDED_TURN_CONTINUATIONS_KEY, type SuspendedTurnMark } from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import LocalJobRegistry from '@deepseek-ai/dsh-jobs-local'
import * as ToolJobs from '@deepseek-ai/dsh-tool-jobs'
import { LocalBashExecutor } from '@deepseek-ai/dsh-bash-local'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import * as ToolBash from '@deepseek-ai/dsh-tool-bash'
import * as BashEnvPlugin from '@deepseek-ai/dsh-shell-env'
import ApprovalService, { type ApprovalOutcome, type ApprovalRequest } from '@deepseek-ai/dsh-user-approval'
import { MockAdapter, textResponse, toolCallResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

/** An approval the stand-in person has not answered yet. */
interface Pending {
  readonly request: ApprovalRequest
  readonly answer: (outcome: ApprovalOutcome) => void
}

/**
 * One Host: the real bash tool behind a pipeline ask on every `bash` call, the real approval service, and a person who
 * answers only when the test does. The launcher's marks are provided before the loop mounts.
 */
async function host(sessions: string, adapter: MockAdapter, marks?: Map<string, SuspendedTurnMark>) {
  const ctx = new Context()
  if (marks !== undefined) {
    ctx.provide(SUSPENDED_TURN_CONTINUATIONS_KEY, {
      take: (id: string) => {
        const mark = marks.get(id)
        marks.delete(id)
        return mark
      },
    })
  }
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  await ctx.plugin(JsonlSessionPersistence, { root: sessions, compression: 'none' })
  await ctx.plugin(ApprovalService)
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(LocalJobRegistry)
  await ctx.plugin(ToolJobs)
  await ctx.plugin(LocalSubprocessRuntime)
  await ctx.plugin(BashEnvPlugin, {})
  await ctx.plugin(LocalBashExecutor, { timeoutMs: 10_000 })
  await ctx.plugin(ToolBash)
  ctx.llm.registerAdapter(['mock'], adapter)
  // The pipeline's own ask, before dispatch, as a consent plugin's `tools/pre-execute` listener makes it.
  ctx.on('tools/pre-execute', (exec, next) => exec.name === 'bash' ? Promise.resolve({ kind: 'ask' as const, reason: 'the test asks' }) : next(), { prepend: true })
  const pending: Pending[] = []
  ctx.on('approval/request', request => new Promise<ApprovalOutcome>((resolve) => {
    pending.push({ request, answer: resolve })
    request.signal?.addEventListener('abort', () => { resolve('cancelled') }, { once: true })
  }))
  return { ctx, pending }
}

async function idle(agent: Agent): Promise<void> {
  await vi.waitFor(() => { expect(agent.status).toBe('idle') })
  await agent.whenIdle()
}

const types = (log: readonly SessionEvent[]): string[] =>
  log.map(event => event.type).filter(type => /^(turn|step|tool|approval)\//u.test(type))
const options = { provider: 'mock', model: 'mock' } as const

describe('a turn suspended while its call waits at the pipeline\'s ask', () => {
  it('settles the call as not run, and the continued turn asks the person again before the command runs once', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-suspended-approval-'))
    dirs.push(root)
    const sessions = join(root, 'sessions')
    const marker = join(root, 'marker.log')
    const call = (id: string) => toolCallResponse(id, 'bash', { command: `echo ran >> '${marker}'`, description: 'record one run' })
    const id = SessionId('suspended-at-ask')

    // The old Host: the call asks, and the restart's suspender stops the turn while the ask is open.
    const first = new MockAdapter([call('call-1')])
    const before = await host(sessions, first)
    const { agent } = await before.ctx.agents.create({ sessionId: id, meta: { cwd: root }, agentOptions: options })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'record one run' }], source: { kind: 'user' } }))
    await vi.waitFor(() => { expect(before.pending).toHaveLength(1) })
    agent.cancel({ kind: 'suspended' }, { keepInbox: true })
    await idle(agent)

    const suspended = agent.session.snapshotEvents()
    const result = suspended.find(event => event.type === 'tool/result')
    expect(JSON.stringify(result?.data)).toContain('ABORTED_BEFORE_DISPATCH')
    expect(suspended.filter(event => event.type === 'approval/decided').map(event => event.data.outcome)).toEqual(['cancelled'])
    expect(suspended.some(event => event.type === 'turn/end')).toBe(false)
    expect(existsSync(marker)).toBe(false)
    const mark = suspendedTurnTail(suspended)
    expect(mark).toEqual({ turn: 1, step: 1, lastSeq: suspended.at(-1)?.seq })
    await before.ctx.fiber.dispose()

    // The next Host continues the marked turn: the model sends the call again and the person is asked again.
    const second = new MockAdapter([call('call-2'), textResponse('Recorded once.')])
    const after = await host(sessions, second, new Map([[id, mark!]]))
    const resumed = await after.ctx.agents.resume({ resumeSessionId: id, agentOptions: options })
    await vi.waitFor(() => { expect(after.pending).toHaveLength(1) })
    // Unanswered: nothing has run, and the turn waits for the person.
    await new Promise((resolve) => { setTimeout(resolve, 100) })
    expect(existsSync(marker)).toBe(false)
    expect(second.requests).toHaveLength(1)
    expect(after.pending[0]?.request.callId).toBe('call-2')

    after.pending[0]?.answer('allowed-once')
    await vi.waitFor(() => { expect(second.requests).toHaveLength(2) })
    await idle(resumed.agent)
    expect(readFileSync(marker, 'utf8')).toBe('ran\n')
    const log = resumed.agent.session.snapshotEvents()
    expect(log.filter(event => event.type === 'turn/start')).toHaveLength(1)
    expect(log.filter(event => event.type === 'turn/end').map(event => event.data.reason.kind)).toEqual(['completed'])
    expect(log.filter(event => event.type === 'approval/decided').map(event => event.data.outcome)).toEqual(['cancelled', 'allowed-once'])
    expect(types(log)).toContain('approval/asked')
    await after.ctx.fiber.dispose()
  })
})
