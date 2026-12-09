import { afterEach, describe, expect, it } from 'vitest'
import { PROTOCOL_VERSION } from '@agentclientprotocol/sdk'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import ApprovalService, { type ApprovalRequest } from '@deepseek-ai/dsh-user-approval'
import { UNATTENDED_META } from '../src/index.ts'
import { makeBridgeHarness, type BridgeHarness } from './harness.ts'

describe('ACP machine permission policy', () => {
  let harness: BridgeHarness | undefined

  afterEach(async () => {
    await harness?.dispose()
    harness = undefined
  })

  async function ownedRequest(overrides: Partial<ApprovalRequest> = {}, policy?: 'ask' | 'never'): Promise<ApprovalRequest> {
    if (harness === undefined) throw new Error('missing harness')
    await harness.ctx.plugin(ApprovalService, policy === undefined ? undefined : { policy })
    await harness.client.initialize({ protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
    const { sessionId } = await harness.client.newSession({ cwd: process.cwd(), mcpServers: [] })
    const agent = harness.ctx.agents.get(SessionId(sessionId))!
    agent.session.append('turn/start', { turn: 1 })
    agent.session.append('step/start', { turn: 1, step: 1 })
    agent.session.append('tool/call', { turn: 1, step: 1, callId: ToolCallId('call-9'), name: 'bash', arguments: '{}' })
    return { agent, toolName: 'bash', callId: ToolCallId('call-9'), ...overrides }
  }

  it('maps the two advertised one-shot choices', async () => {
    harness = await makeBridgeHarness()
    harness.onPermission = () => {
      expect(harness?.sessionUpdates.at(-1)?.update).toMatchObject({
        sessionUpdate: 'tool_call',
        toolCallId: 'call-9',
      })
      return { outcome: { outcome: 'selected', optionId: 'allow-once' } }
    }
    const request = await ownedRequest()
    await expect(harness.ctx.approval.request(request)).resolves.toBe('allowed-once')
    expect(harness.permissionRequests[0]).toMatchObject({
      sessionId: request.agent.session.id,
      toolCall: { toolCallId: 'call-9' },
      options: [
        { optionId: 'allow-once', kind: 'allow_once' },
        { optionId: 'reject-once', kind: 'reject_once' },
      ],
    })

    harness.onPermission = () => ({ outcome: { outcome: 'selected', optionId: 'reject-once' } })
    await expect(harness.ctx.approval.request(request)).resolves.toBe('rejected')
  })

  it.each(['ask', 'never'] as const)('lasting-ask-person-only: never sends a lasting ask to the client under %s, so an allowing client cannot grant it', async (policy) => {
    harness = await makeBridgeHarness()
    harness.onPermission = () => ({ outcome: { outcome: 'selected', optionId: 'allow-once' } })
    const request = await ownedRequest({ lasting: true }, policy)
    // A lasting ask is a change to Delorun's own settings or instructions: only the person approves it, and an ACP
    // client is a machine channel (dsh-subagent-acp answers by a fixed setting). With no person to ask it fails closed.
    await expect(harness.ctx.approval.request(request)).resolves.toBe('unavailable')
    expect(harness.permissionRequests).toEqual([])
    // The same ask unmarked still reaches the client under ask.
    if (policy === 'ask') {
      const { lasting: _lasting, ...plain } = request
      await expect(harness.ctx.approval.request(plain)).resolves.toBe('allowed-once')
    }
  })

  // #469: dsh-subagent-acp answers by its fixed `permission` setting and marks each refusal; the model is then told
  // nobody was asked. The mark can only refuse.
  it('rule-refusal-acp: a refusal the client marks as unattended is a rule refusal, never the person\'s', async () => {
    harness = await makeBridgeHarness()
    const request = await ownedRequest()
    const approval = harness.ctx.approval
    // Denial: the mark only rewords a refusal, so no marked non-allow answer becomes an allow.
    for (const outcome of [{ outcome: 'cancelled' }, { outcome: 'selected', optionId: 'reject-once' }, { outcome: 'selected', optionId: 'unknown-grant' }] as const) {
      harness.onPermission = () => ({ outcome, _meta: { [UNATTENDED_META]: true } })
      await expect(approval.request(request)).resolves.toBe('rejected')
      expect(approval.refusedBy(request)).toBe('rule')
    }
    // An allow stays an allow; an unmarked rejection may be a person's.
    harness.onPermission = () => ({ outcome: { outcome: 'selected', optionId: 'allow-once' }, _meta: { [UNATTENDED_META]: true } })
    await expect(approval.request(request)).resolves.toBe('allowed-once')
    expect(approval.refusedBy(request)).toBeUndefined()
    harness.onPermission = () => ({ outcome: { outcome: 'selected', optionId: 'reject-once' } })
    await expect(approval.request(request)).resolves.toBe('rejected')
    expect(approval.refusedBy(request)).toBeUndefined()
  })

  it('maps cancellation and unknown choices without granting access', async () => {
    harness = await makeBridgeHarness()
    const request = await ownedRequest()
    await expect(harness.ctx.approval.request(request)).resolves.toBe('cancelled')
    harness.onPermission = () => ({ outcome: { outcome: 'selected', optionId: 'unknown-grant' } })
    await expect(harness.ctx.approval.request(request)).resolves.toBe('rejected')
  })

  it('fails closed when the client errors the permission request', async () => {
    harness = await makeBridgeHarness()
    const request = await ownedRequest()
    harness.onPermission = () => { throw new Error('client gone') }
    await expect(harness.ctx.approval.request(request)).resolves.toBe('unavailable')
  })

  it('delegates a same-id foreign agent', async () => {
    harness = await makeBridgeHarness()
    const request = await ownedRequest()
    const events = [{ type: 'turn/start', seq: 0, time: 0, data: { turn: 1 } }]
    const foreign = {
      session: {
        id: request.agent.session.id,
        seq: events.length,
        eventAt: (seq: number) => events[seq],
        snapshotEvents: () => events,
        append: () => ({}),
      },
    } as unknown as Agent
    await expect(harness.ctx.approval.request({ agent: foreign, toolName: 'bash', callId: ToolCallId('call') }))
      .resolves.toBe('unavailable')
    expect(harness.permissionRequests).toHaveLength(0)
  })

  it('delegates requests that have no protocol tool-call identity', async () => {
    harness = await makeBridgeHarness()
    const request = await ownedRequest()
    await expect(harness.ctx.approval.request({ agent: request.agent, toolName: request.toolName }))
      .resolves.toBe('unavailable')
    expect(harness.permissionRequests).toHaveLength(0)
  })
})
