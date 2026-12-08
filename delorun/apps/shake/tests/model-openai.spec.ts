import { createServer } from 'node:net'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { Type, type AssistantMessage, type AssistantMessageEvent, type Context, type Model } from '@earendil-works/pi-ai'
import { stream as streamCompletions } from '@earendil-works/pi-ai/api/openai-completions'
import { normalizeContext } from '@earendil-works/pi-ai/utils/transcript'
import { chatChunks, chatCompletion, startModelStub, STUB_MODELS, type ModelStub } from '../src/standins/model.ts'
import { chatRequestDetails } from '../src/standins/request-details.ts'

const stubs: ModelStub[] = []

async function stub(options: Parameters<typeof startModelStub>[0] = {}): Promise<ModelStub> {
  const started = await startModelStub(options)
  stubs.push(started)
  return started
}

afterEach(async () => {
  await Promise.all(stubs.splice(0).map(async started => { await started.close() }))
})

/** A model of an `openai-compatible` route at the stub, as pi-ai's OpenAI-compatible adapter takes it. */
function compatibleModel(baseUrl: string): Model<'openai-completions'> {
  return {
    id: 'shake-model', name: 'shake-model', api: 'openai-completions', provider: 'openai-compatible', baseUrl, reasoning: false, input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192, maxTokens: 1024,
  }
}

/** Drain an adapter stream into its final message, failing on an error event. */
async function finalMessage(events: AsyncIterable<AssistantMessageEvent>): Promise<AssistantMessage> {
  let done: AssistantMessage | undefined
  for await (const event of events) {
    if (event.type === 'error') throw new Error(event.error.errorMessage)
    if (event.type === 'done') done = event.message
  }
  if (done === undefined) throw new Error('the stream ended without a done event')
  return done
}

/** The `data:` payloads of a server-sent-event body. */
function dataLines(text: string): string[] {
  return text.split('\n').filter(line => line.startsWith('data: ')).map(line => line.slice('data: '.length))
}

const READ_TOOL = { type: 'function', function: { name: 'read', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } } } } }

describe('the stand-in model on the OpenAI Chat Completions wire', () => {
  it('lists its models with no key, as onboarding\'s search for a local server asks', async () => {
    const model = await stub({ models: ['local-a', 'local-b'] })
    const response = await fetch(`${model.openAIBaseURL}/models`, { headers: { accept: 'application/json' } })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ object: 'list', data: [{ id: 'local-a', object: 'model', created: 0, owned_by: 'shake' }, { id: 'local-b', object: 'model', created: 0, owned_by: 'shake' }] })
    expect(model.exchanges).toMatchObject([{ wire: 'models', path: '/v1/models', authorization: false, turn: false, overrun: false }])
  })

  it('streams a scripted text answer in chat-completion chunks ending in [DONE], and answers a side request with the fixed text', async () => {
    const model = await stub()
    model.script([{ kind: 'text', chunks: ['Hello', ' there.'] }])
    const response = await fetch(`${model.openAIBaseURL}/chat/completions`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'shake-model', stream: true, tools: [READ_TOOL], messages: [{ role: 'system', content: 'You are Delorun.' }, { role: 'user', content: 'Hi' }] }),
    })
    expect(response.headers.get('content-type')).toMatch(/^text\/event-stream/u)
    const data = dataLines(await response.text())
    expect(data.at(-1)).toBe('[DONE]')
    const chunks = data.slice(0, -1).map(line => JSON.parse(line) as { choices: { delta: { content?: string }, finish_reason: string | null }[] })
    expect(chunks.map(chunk => chunk.choices[0]?.delta.content ?? '').join('')).toBe('Hello there.')
    expect(chunks.at(-1)?.choices[0]?.finish_reason).toBe('stop')
    const side = await fetch(`${model.openAIBaseURL}/chat/completions`, { method: 'POST', body: JSON.stringify({ model: 'shake-model', messages: [{ role: 'user', content: 'Title this chat' }] }) })
    expect(await side.json()).toMatchObject({ object: 'chat.completion', choices: [{ message: { role: 'assistant', content: 'Benchmark chat' }, finish_reason: 'stop' }] })
    expect(model.exchanges.map(exchange => [exchange.wire, exchange.turn, exchange.stream, exchange.authorization])).toEqual([['chat-completions', true, true, false], ['chat-completions', false, false, false]])
    expect(model.exchanges[0]?.details).toEqual({ tools: ['read'], results: [], text: 'You are Delorun.\nHi', model: 'shake-model' })
    expect(model.exchanges[0]?.firstTextAt).toBeGreaterThan(0)
  })

  it('takes a tool call and its result round trip through pi-ai\'s OpenAI-compatible adapter, then answers', async () => {
    const model = await stub()
    model.script([
      { kind: 'tool', id: 'call_1', name: 'read', input: '{"path":"notes.md"}', text: ['Reading it.'] },
      { kind: 'text', chunks: ['The notes say ', 'hello.'] },
    ])
    const tools = [{ name: 'read', description: 'Read a file', parameters: Type.Object({ path: Type.String() }) }]
    const context: Context = { systemPrompt: 'You are Delorun.', messages: [{ role: 'user', content: 'What do my notes say?', timestamp: 0 }], tools }
    const first = await finalMessage(streamCompletions(compatibleModel(model.openAIBaseURL), normalizeContext(context), { apiKey: 'any' }))
    expect(first.stopReason).toBe('toolUse')
    const call = first.content.find(block => block.type === 'toolCall')
    expect(call).toMatchObject({ type: 'toolCall', id: 'call_1', name: 'read', arguments: { path: 'notes.md' } })
    expect(first.content.find(block => block.type === 'text')).toMatchObject({ text: 'Reading it.' })
    const second = await finalMessage(streamCompletions(compatibleModel(model.openAIBaseURL), normalizeContext({
      ...context,
      messages: [...context.messages, first, { role: 'toolResult', toolCallId: 'call_1', toolName: 'read', content: [{ type: 'text', text: 'hello' }], isError: false, timestamp: 0 }],
    }), { apiKey: 'any' }))
    expect(second.stopReason).toBe('stop')
    expect(second.content).toMatchObject([{ type: 'text', text: 'The notes say hello.' }])
    expect(model.exchanges.map(exchange => [exchange.wire, exchange.turn, exchange.stream, exchange.authorization])).toEqual([['chat-completions', true, true, true], ['chat-completions', true, true, true]])
    expect(model.exchanges[0]?.details.tools).toEqual(['read'])
    expect(model.exchanges[1]?.toolResults).toEqual([{ id: 'call_1', isError: false }])
    expect(model.exchanges[1]?.details.results).toEqual([{ id: 'call_1', text: 'hello' }])
    expect(model.unscripted).toBe(0)
  })

  it('answers a request that does not stream with one chat completion, a tool call included', () => {
    expect(chatCompletion({ kind: 'tool', id: 'c', name: 'read', input: '{}' }, 'm')).toMatchObject({
      object: 'chat.completion', model: 'm',
      choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'c', type: 'function', function: { name: 'read', arguments: '{}' } }] }, finish_reason: 'tool_calls' }],
    })
    expect(chatChunks({ kind: 'tool', id: 'c', name: 'read', input: '{"a":1}' }, 'm').map(chunk => (chunk.choices as { delta: unknown }[])[0]?.delta)).toEqual([
      { role: 'assistant', content: '' },
      { tool_calls: [{ index: 0, id: 'c', type: 'function', function: { name: 'read', arguments: '' } }] },
      { tool_calls: [{ index: 0, function: { arguments: '{"a":1}' } }] },
      {},
    ])
  })

  it('answers a turn request past its script with a 500 and records the overrun', async () => {
    const model = await stub()
    const response = await fetch(`${model.openAIBaseURL}/chat/completions`, { method: 'POST', body: JSON.stringify({ model: 'shake-model', stream: true, tools: [READ_TOOL], messages: [{ role: 'user', content: 'Hi' }] }) })
    expect(response.status).toBe(500)
    expect(await response.json()).toMatchObject({ error: { type: 'api_error' } })
    expect(model.unscripted).toBe(1)
    expect(model.exchanges).toMatchObject([{ wire: 'chat-completions', turn: true, overrun: true }])
  })

  it('takes no key by default and records whether one came; given a key, refuses every request without it in the wire\'s shape', async () => {
    const keyless = await stub()
    await fetch(`${keyless.openAIBaseURL}/models`, { headers: { authorization: 'Bearer anything' } })
    expect(keyless.exchanges[0]?.authorization).toBe(true)

    const keyed = await stub({ key: 'k-1' })
    const without = await fetch(`${keyed.openAIBaseURL}/models`)
    expect(without.status).toBe(401)
    expect(await without.json()).toMatchObject({ error: { type: 'invalid_request_error' } })
    const wrong = await fetch(`${keyed.openAIBaseURL}/chat/completions`, { method: 'POST', headers: { authorization: 'Bearer k-2' }, body: '{}' })
    expect(wrong.status).toBe(401)
    expect((await fetch(`${keyed.openAIBaseURL}/models`, { headers: { authorization: 'Bearer k-1' } })).status).toBe(200)
    const messages = await fetch(`${keyed.baseURL}/v1/messages`, { method: 'POST', body: '{}' })
    expect(messages.status).toBe(401)
    expect(await messages.json()).toMatchObject({ type: 'error', error: { type: 'authentication_error' } })
    keyed.script([{ kind: 'text', chunks: ['ok'] }])
    const keyedMessages = await fetch(`${keyed.baseURL}/v1/messages`, { method: 'POST', headers: { 'x-api-key': 'k-1' }, body: JSON.stringify({ tools: [{ name: 'read' }], messages: [{ role: 'user', content: 'hi' }] }) })
    expect(keyedMessages.status).toBe(200)
    expect(await keyedMessages.text()).toContain('event: message_stop')
    // A refused request takes no reply from the script.
    expect(keyed.unscripted).toBe(0)
  })

  it('binds the port it is given', async () => {
    const free = await new Promise<number>((resolve, reject) => {
      const probe = createServer()
      probe.once('error', reject)
      probe.listen(0, '127.0.0.1', () => {
        const { port } = probe.address() as AddressInfo
        probe.close(() => { resolve(port) })
      })
    })
    const model = await stub({ port: free })
    expect(model.port).toBe(free)
    expect(model.openAIBaseURL).toBe(`http://127.0.0.1:${String(free)}/v1`)
    expect(STUB_MODELS).toEqual(['shake-model'])
  })

  it('reads a Chat Completions request\'s tools, its trailing tool results and its text', () => {
    expect(chatRequestDetails({
      model: 'm', tools: [READ_TOOL, { type: 'function' }],
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'tool', tool_call_id: 'old', content: 'not trailing' },
        { role: 'assistant', content: null, tool_calls: [] },
        { role: 'tool', tool_call_id: 'a', content: 'one' },
        { role: 'tool', tool_call_id: 'b', content: [{ type: 'text', text: 'two' }, { type: 'text', text: 'three' }] },
      ],
    })).toEqual({ tools: ['read'], results: [{ id: 'a', text: 'one' }, { id: 'b', text: 'two\nthree' }], text: 'sys\nnot trailing\none\ntwo\nthree', model: 'm' })
    expect(chatRequestDetails(undefined)).toEqual({ tools: [], results: [], text: '', model: '' })
  })
})
