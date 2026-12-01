/**
 * The stand-in model against the real pi-ai OpenAI-compatible adapter (#307): the adapter the `openai-compatible`
 * provider uses calls a tool, the tool's result goes back, and the scripted answer streams in, with no key.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { Type, type AssistantMessage, type AssistantMessageEvent, type Model } from '@earendil-works/pi-ai'
import { stream } from '@earendil-works/pi-ai/api/openai-completions'
import { normalizeContext } from '@earendil-works/pi-ai/utils/transcript'
import { startStandInModel, text, toolCall, type StandInModel } from '../src/standins/model.ts'

let model: StandInModel | undefined

afterEach(async () => {
  await model?.close()
  model = undefined
})

/**
 * The finished message of one streamed call.
 * @param events - the call's events.
 * @returns the assistant message the `done` event carries.
 */
async function finished(events: AsyncIterable<AssistantMessageEvent>): Promise<AssistantMessage> {
  for await (const event of events) {
    if (event.type === 'error') throw new Error(event.error.errorMessage)
    if (event.type === 'done') return event.message
  }
  throw new Error('the stream ended without a done event')
}

describe('the stand-in model through pi-ai\'s OpenAI-compatible adapter', () => {
  it('takes a tool call, the tool\'s result and the streamed answer, keyless', async () => {
    model = await startStandInModel({ models: ['local-model'] })
    model.script([toolCall('call_read_1', 'read', { path: 'notes.md' }), text('The notes ', 'say hello.')])
    const target: Model<'openai-completions'> = {
      id: 'local-model', name: 'local-model', api: 'openai-completions', provider: 'openai-compatible', baseUrl: model.openAIBaseURL,
      reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192, maxTokens: 1024,
    }
    const tools = [{ name: 'read', description: 'Read a workspace file', parameters: Type.Object({ path: Type.String() }) }]
    // The patched pi-ai carries the tools in the transcript's leading system message.
    const context = normalizeContext({ systemPrompt: 'You are a test.', messages: [{ role: 'user', content: 'What do my notes say?', timestamp: 0 }], tools })

    const first = await finished(stream(target, context, { apiKey: 'unused' }))
    expect(first.stopReason).toBe('toolUse')
    const call = first.content.find(block => block.type === 'toolCall')
    expect(call).toMatchObject({ type: 'toolCall', id: 'call_read_1', name: 'read', arguments: { path: 'notes.md' } })

    context.messages.push(first, {
      role: 'toolResult', toolCallId: 'call_read_1', toolName: 'read', content: [{ type: 'text', text: 'hello' }], isError: false, timestamp: 1,
    })
    const second = await finished(stream(target, context, { apiKey: 'unused' }))
    expect(second.stopReason).toBe('stop')
    expect(second.content.filter(block => block.type === 'text').map(block => block.text).join('')).toBe('The notes say hello.')

    expect(model.exchanges).toMatchObject([
      { wire: 'chat-completions', path: '/v1/chat/completions', model: 'local-model', streamed: true, turn: true, tools: ['read'], outcome: 'answered' },
      { wire: 'chat-completions', turn: true, tools: ['read'], toolResults: [{ id: 'call_read_1', isError: false, content: 'hello' }], outcome: 'answered' },
    ])
    expect(model.unscripted).toBe(0)
  })
})
