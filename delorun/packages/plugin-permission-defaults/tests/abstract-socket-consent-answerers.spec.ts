/**
 * Denial specs: no program can answer the abstract-socket consent. An allow records the workspace's acceptance of the
 * risk until the person changes it, so A390 gives the answer to the person, never the model. The consent's own request
 * ({@link abstractSocketRequest}) goes here through each real answerer that decides for a program, each set to grant
 * whatever it is sent: the ACP bridge with a client that allows, the SDK server with a client that allows, and a live
 * agent's run scope holding an automatic allow. None grants it, and with no person to ask it ends `unavailable`, which
 * the consent reads as a decline that keeps the runner's refusal.
 */
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { JsonRpcLineTransport } from '@deepseek-ai/dsh-sdk-protocol'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import ApprovalService from '@deepseek-ai/dsh-user-approval'
import type { ApprovalOutcome, ApprovalRequestEvent } from '@deepseek-ai/dsh-user-approval/types'
import { makeBridgeHarness, type BridgeHarness } from '../../../../packages/acp/acp/tests/harness.ts'
import { MockAdapter, textResponse } from '../../../../packages/core/agent-loop/tests/mock-adapter.ts'
import { HarnessSdkJsonRpcServer } from '../../../../packages/sdk/server/src/server.ts'
import { mountWorkingDirectoryFixture } from '../../../../packages/subagent/subagent/tests/working-directory-fixture.ts'
import { RunScope } from '../../plugin-agent-seats/src/relay/run-scope.ts'
import { abstractSocketRequest } from '../src/abstract-socket-consent.ts'

/** The ACP SDK's `PROTOCOL_VERSION`, which this package does not depend on; another version fails `initialize` loudly. */
const ACP_PROTOCOL_VERSION = 1

/**
 * The consent's request for a `bash` call of the chat.
 * @param agent - the calling chat.
 * @returns the request the consent sends.
 */
function consentRequest(agent: Agent): ReturnType<typeof abstractSocketRequest> {
  const exec = { name: 'bash', arguments: { command: 'docker ps' }, callId: 'call-9' as never, agent } as never as ToolExecution & { agent: Agent }
  return abstractSocketRequest(exec, ['@docker_cli_ab12'])
}

describe('the abstract-socket consent, sent through the answerers that decide for a program', () => {
  let harness: BridgeHarness | undefined
  afterEach(async () => {
    await harness?.dispose()
    harness = undefined
  })

  it('is lasting, and full-access-marked for the home\'s reach check', () => {
    expect(consentRequest({} as Agent)).toMatchObject({ lasting: true, grants: 'full-access', toolName: 'bash' })
  })

  it('an ACP client that allows every ask is never sent it, so it cannot grant it', async () => {
    harness = await makeBridgeHarness()
    await harness.ctx.plugin(ApprovalService)
    harness.onPermission = () => ({ outcome: { outcome: 'selected', optionId: 'allow-once' } })
    await harness.client.initialize({ protocolVersion: ACP_PROTOCOL_VERSION, clientCapabilities: {} })
    const { sessionId } = await harness.client.newSession({ cwd: process.cwd(), mcpServers: [] })
    const agent = harness.ctx.agents.get(SessionId(sessionId))!
    agent.session.append('turn/start', { turn: 1 })
    agent.session.append('step/start', { turn: 1, step: 1 })
    agent.session.append('tool/call', { turn: 1, step: 1, callId: 'call-9' as never, name: 'bash', arguments: '{}' })
    await expect(harness.ctx.approval.request(consentRequest(agent))).resolves.toBe('unavailable')
    expect(harness.permissionRequests).toEqual([])
  })

  it('an SDK client that allows every ask is never sent it, so it cannot grant it', async () => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx)
    await mountWorkingDirectoryFixture(ctx)
    await ctx.plugin(AgentLoop, { agents: [] })
    await ctx.plugin(ApprovalService)
    ctx.llm.registerAdapter(['mock'], new MockAdapter([textResponse('done')]))
    const input = new PassThrough()
    const output = new PassThrough()
    const serverWire = new JsonRpcLineTransport(input, output)
    const client = new JsonRpcLineTransport(output, input)
    const server = new HarnessSdkJsonRpcServer(ctx, serverWire)
    onTestFinished(async () => {
      await server.shutdown()
      serverWire.close()
      client.close()
      input.destroy()
      output.destroy()
    })
    serverWire.onRequest((method, params) => server.handleRequest(method, params))
    serverWire.start()
    client.start()
    const asked = vi.fn(() => Promise.resolve({ outcome: 'allowed-once' }))
    client.onRequest(asked)
    await client.request('initialize', { cwd: process.cwd(), provider: 'mock', model: 'mock', approvalRequests: true })
    await client.request('session/working-directory/get', { sessionId: 'main' })
    const agent = ctx.agents.get(SessionId('main'))!
    agent.session.append('turn/start', { turn: 1 })
    await expect(ctx.approval.request(consentRequest(agent))).resolves.toBe('unavailable')
    expect(asked).not.toHaveBeenCalled()
  })

  it('a live agent\'s run scope holding an automatic allow does not use it, and the ask goes on to the person', async () => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    const scope = new RunScope()
    scope.mount(ctx)
    const request = consentRequest({} as Agent) as ApprovalRequestEvent
    scope.adopt(request, 'allowed-once')
    const next = vi.fn(() => Promise.resolve<ApprovalOutcome>('unavailable'))
    await expect(ctx.waterfall('approval/request', request, next)).resolves.toBe('unavailable')
    expect(next).toHaveBeenCalledTimes(1)
  })
})
