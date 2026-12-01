/**
 * The stand-in model (#307): both wires, the models listing, the script and its overrun, the record, keyless and keyed.
 * Every request goes over loopback HTTP to the running stand-in.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { SIDE_TEXT, startStandInModel, text, toolCall, type StandInModel, type StandInOptions } from '../src/standins/model.ts'

const running: StandInModel[] = []

afterEach(async () => {
  await Promise.all(running.splice(0).map(model => model.close()))
})

async function start(options?: StandInOptions): Promise<StandInModel> {
  const model = await startStandInModel(options)
  running.push(model)
  return model
}

const TOOLS = [{ type: 'function', function: { name: 'read', description: 'read a file', parameters: { type: 'object', properties: {} } } }]

/**
 * A Chat Completions request.
 * @param model - the stand-in.
 * @param body - the body's fields beside the model and the messages.
 * @param headers - extra headers.
 * @returns the response.
 */
function complete(model: StandInModel, body: Record<string, unknown>, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(`${model.openAIBaseURL}/chat/completions`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ model: 'stand-in', messages: [{ role: 'user', content: 'hello' }], ...body }),
  })
}

/**
 * The JSON of each `data:` line of a server-sent stream, `[DONE]` kept as text.
 * @param response - the response.
 * @returns the lines' data, in order.
 */
async function dataLines(response: Response): Promise<unknown[]> {
  const body = await response.text()
  return body.split('\n\n').filter(frame => frame.startsWith('data: ')).map(frame => frame.slice(6)).map((data): unknown => {
    if (data === '[DONE]') return data
    const parsed: unknown = JSON.parse(data)
    return parsed
  })
}

describe('the stand-in model on the OpenAI-compatible wire', () => {
  it('lists its models at /v1/models without a key, as onboarding\'s local-model probe reads them', async () => {
    const model = await start({ models: ['stand-in', 'second'] })
    const response = await fetch(`${model.openAIBaseURL}/models`, { headers: { accept: 'application/json' } })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ object: 'list', data: [
      { id: 'stand-in', object: 'model', created: 0, owned_by: 'stand-in' },
      { id: 'second', object: 'model', created: 0, owned_by: 'stand-in' },
    ] })
    expect(model.exchanges).toMatchObject([{ wire: 'models', method: 'GET', path: '/v1/models', outcome: 'answered', authorization: false }])
  })

  it('streams a scripted text answer as chunks, a finish chunk with usage and [DONE]', async () => {
    const model = await start()
    model.script([text('first ', 'answer')])
    const response = await complete(model, { stream: true, tools: TOOLS })
    expect(response.headers.get('content-type')).toMatch(/^text\/event-stream/u)
    const lines = await dataLines(response)
    expect(lines.at(-1)).toBe('[DONE]')
    const chunks = lines.slice(0, -1) as { choices: { delta: { content?: string }, finish_reason: string | null }[], usage?: unknown }[]
    expect(chunks.map(chunk => chunk.choices[0]?.delta.content ?? '').join('')).toBe('first answer')
    expect(chunks.at(-1)?.choices[0]?.finish_reason).toBe('stop')
    expect(chunks.at(-1)?.usage).toBeDefined()
    expect(chunks.slice(0, -1).every(chunk => chunk.choices[0]?.finish_reason === null)).toBe(true)
    const [exchange] = model.exchanges
    expect(exchange).toMatchObject({ wire: 'chat-completions', outcome: 'answered', streamed: true, turn: true, model: 'stand-in', tools: ['read'], lastMessage: 'hello' })
    expect(exchange?.firstTextAt).toBeGreaterThanOrEqual(exchange?.arrivedAt ?? Infinity)
    expect(exchange?.endedAt).toBeGreaterThanOrEqual(exchange?.firstTextAt ?? Infinity)
  })

  it('streams a tool call as an id and name, then its arguments, then finish_reason tool_calls', async () => {
    const model = await start()
    model.script([toolCall('call_1', 'read', { path: 'notes.md' })])
    const lines = await dataLines(await complete(model, { stream: true, tools: TOOLS }))
    expect(lines.slice(0, 3)).toMatchObject([
      { choices: [{ delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'read', arguments: '' } }] }, finish_reason: null }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"path":"notes.md"}' } }] }, finish_reason: null }] },
      { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
    ])
    expect(lines[3]).toBe('[DONE]')
  })

  it('answers a request that does not stream with one completion', async () => {
    const model = await start()
    model.script([toolCall('call_1', 'read', '{}'), text('done')])
    const call = await (await complete(model, { tools: TOOLS })).json() as { choices: unknown[] }
    expect(call.choices).toEqual([{ index: 0, message: { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'read', arguments: '{}' } }] }, finish_reason: 'tool_calls' }])
    const answer = await (await complete(model, { tools: TOOLS })).json() as { choices: unknown[] }
    expect(answer.choices).toEqual([{ index: 0, message: { role: 'assistant', content: 'done' }, finish_reason: 'stop' }])
    expect(model.exchanges.map(exchange => exchange.streamed)).toEqual([false, false])
  })

  it('records the tool results after the last assistant message, and answers a side request without taking the script', async () => {
    const model = await start()
    model.script([text('the answer')])
    const title = await (await complete(model, { messages: [{ role: 'user', content: 'name this chat' }] })).json() as { choices: { message: { content: string } }[] }
    expect(title.choices[0]?.message.content).toBe(SIDE_TEXT)
    await complete(model, { tools: TOOLS, messages: [
      { role: 'user', content: 'read it' },
      { role: 'tool', tool_call_id: 'call_0', content: 'an older result' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'read', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'call_1', content: [{ type: 'text', text: 'file text' }] },
    ] })
    expect(model.exchanges.map(exchange => exchange.turn)).toEqual([false, true])
    expect(model.sideRequests).toBe(1)
    expect(model.exchanges[1]).toMatchObject({ reply: text('the answer'), toolResults: [{ id: 'call_1', isError: false, content: 'file text' }], lastMessage: 'file text' })
  })

  it('answers a turn past the script 500 in the OpenAI shape and records an overrun with the request\'s last message', async () => {
    const model = await start()
    const response = await complete(model, { stream: true, tools: TOOLS, messages: [{ role: 'user', content: 'loop again' }] })
    expect(response.status).toBe(500)
    expect(await response.json()).toEqual({ error: { message: 'the stand-in model has no reply left for this turn', type: 'server_error', param: null, code: null } })
    expect(model.unscripted).toBe(1)
    expect(model.exchanges).toMatchObject([{ outcome: 'overrun', turn: true, lastMessage: 'loop again', reply: undefined }])
  })
})

describe('the stand-in model\'s script and record', () => {
  it('answers a body that is not JSON 400, records it as malformed, and takes neither the script nor a side answer', async () => {
    const model = await start()
    model.script([text('kept')])
    const response = await fetch(`${model.openAIBaseURL}/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"model": "stand-in", "tools": [' })
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: { message: 'the request body is not JSON', type: 'invalid_request_error', param: null, code: null } })
    const empty = await fetch(`${model.openAIBaseURL}/chat/completions`, { method: 'POST' })
    expect(empty.status).toBe(400)
    expect(model.exchanges.map(exchange => exchange.outcome)).toEqual(['malformed', 'malformed'])
    expect([model.sideRequests, model.pending, model.unscripted]).toEqual([0, 1, 0])
  })

  it('answers a body over the limit 413 as malformed', async () => {
    const model = await start({ maxBodyBytes: 64 })
    const response = await complete(model, { tools: TOOLS, messages: [{ role: 'user', content: 'x'.repeat(200) }] })
    expect(response.status).toBe(413)
    expect(await response.json()).toMatchObject({ error: { message: 'the request body is larger than 64 bytes', type: 'invalid_request_error' } })
    expect(model.exchanges).toMatchObject([{ outcome: 'malformed', turn: false }])
  })

  it('counts side requests, streamed or not, so a turn that lost its tools does not pass unseen', async () => {
    const model = await start()
    model.script([text('the turn\'s answer')])
    const plain = await (await complete(model, {})).json() as { choices: { message: { content: string } }[] }
    expect(plain.choices[0]?.message.content).toBe(SIDE_TEXT)
    const streamed = await dataLines(await complete(model, { stream: true, tools: [] }))
    expect(streamed.at(-1)).toBe('[DONE]')
    expect(model.sideRequests).toBe(2)
    // The script is untouched: a scenario that expected a turn sees one reply pending.
    expect(model.pending).toBe(1)
  })

  it('shows a script left over in pending, and reset() clears the script, the record and the counts', async () => {
    const model = await start()
    model.script([text('one'), text('two'), text('three')])
    await complete(model, { tools: TOOLS })
    await complete(model, {})
    expect([model.pending, model.sideRequests, model.exchanges.length]).toEqual([2, 1, 2])
    const record = model.exchanges
    model.reset()
    expect([model.pending, model.sideRequests, model.unscripted, model.exchanges.length]).toEqual([0, 0, 0, 0])
    expect(record).toHaveLength(0)
    expect((await complete(model, { tools: TOOLS })).status).toBe(500)
    expect(model.unscripted).toBe(1)
  })

  it('given models, refuses a request naming another 404 in the wire\'s shape; without them, any model is answered', async () => {
    const model = await start({ models: ['local-model'] })
    model.script([text('kept')])
    const other = await complete(model, { model: 'gpt-typo', tools: TOOLS })
    expect(other.status).toBe(404)
    expect(await other.json()).toEqual({ error: { message: 'the model "gpt-typo" does not exist', type: 'invalid_request_error', param: 'model', code: 'model_not_found' } })
    const messages = await fetch(`${model.baseURL}/v1/messages`, { method: 'POST', body: JSON.stringify({ model: 'deepseek-chat', tools: [{ name: 'read' }] }) })
    expect(messages.status).toBe(404)
    expect(await messages.json()).toMatchObject({ type: 'error', error: { type: 'not_found_error' } })
    expect((await complete(model, { model: 'local-model', tools: TOOLS })).status).toBe(200)
    expect(model.exchanges.map(exchange => exchange.outcome)).toEqual(['unknown-model', 'unknown-model', 'answered'])
    const open = await start()
    open.script([text('any')])
    expect((await complete(open, { model: 'deepseek-chat', tools: TOOLS })).status).toBe(200)
  })
})

describe('the stand-in model on the Messages wire', () => {
  it('streams a scripted reply as events ending in message_stop and records tool results with their error flag', async () => {
    const model = await start()
    model.script([text('ok')])
    const response = await fetch(`${model.baseURL}/v1/messages`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'deepseek-chat', stream: true, tools: [{ name: 'read', input_schema: {} }], messages: [
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', is_error: true, content: 'refused' }] },
      ] }),
    })
    const events = (await response.text()).split('\n\n').filter(frame => frame !== '').map(frame => frame.split('\n')[0])
    expect(events.at(0)).toBe('event: message_start')
    expect(events.at(-1)).toBe('event: message_stop')
    expect(model.exchanges).toMatchObject([{ wire: 'messages', model: 'deepseek-chat', tools: ['read'], toolResults: [{ id: 'toolu_1', isError: true, content: 'refused' }] }])
  })

  it('answers a turn past the script 500 in the Messages shape', async () => {
    const model = await start()
    const response = await fetch(`${model.baseURL}/v1/messages`, { method: 'POST', body: JSON.stringify({ tools: [{ name: 'read' }], messages: [] }) })
    expect(response.status).toBe(500)
    expect(await response.json()).toEqual({ type: 'error', error: { type: 'api_error', message: 'the stand-in model has no reply left for this turn' } })
  })
})

describe('the stand-in model\'s key', () => {
  it('accepts every request without a key, and records that a credential header came, never its value', async () => {
    const model = await start()
    model.script([text('a'), text('b')])
    expect((await complete(model, { tools: TOOLS })).status).toBe(200)
    expect((await complete(model, { tools: TOOLS }, { authorization: 'Bearer sk-secret-value' })).status).toBe(200)
    expect(model.exchanges.map(exchange => exchange.authorization)).toEqual([false, true])
    expect(JSON.stringify(model.exchanges)).not.toContain('sk-secret-value')
  })

  it('given a key, refuses a missing or other key with 401 in the wire\'s shape and takes no reply', async () => {
    const model = await start({ key: 'right-key' })
    model.script([text('kept'), text('second')])
    const missing = await complete(model, { tools: TOOLS })
    expect(missing.status).toBe(401)
    expect(await missing.json()).toMatchObject({ error: { type: 'invalid_request_error', code: 'invalid_api_key' } })
    expect((await fetch(`${model.openAIBaseURL}/models`, { headers: { authorization: 'Bearer wrong-key' } })).status).toBe(401)
    const messages = await fetch(`${model.baseURL}/v1/messages`, { method: 'POST', headers: { 'x-api-key': 'wrong-key' }, body: JSON.stringify({ tools: [{ name: 'read' }] }) })
    expect(messages.status).toBe(401)
    expect(await messages.json()).toMatchObject({ type: 'error', error: { type: 'authentication_error' } })
    const right = await (await complete(model, { tools: TOOLS }, { authorization: 'Bearer right-key' })).json() as { choices: { message: { content: string } }[] }
    expect(right.choices[0]?.message.content).toBe('kept')
    expect((await fetch(`${model.baseURL}/v1/messages`, { method: 'POST', headers: { 'x-api-key': 'right-key' }, body: JSON.stringify({ tools: [{ name: 'read' }] }) })).status).toBe(200)
    expect(model.exchanges.map(exchange => exchange.outcome)).toEqual(['refused', 'refused', 'refused', 'answered', 'answered'])
    expect(JSON.stringify(model.exchanges)).not.toContain('right-key')
  })
})

describe('the stand-in model\'s address', () => {
  it('binds the port it is given', async () => {
    const probe = await startStandInModel()
    const port = probe.port
    await probe.close()
    const model = await start({ port })
    expect(model.port).toBe(port)
    expect(model.baseURL).toBe(`http://127.0.0.1:${String(port)}`)
    expect(model.openAIBaseURL).toBe(`http://127.0.0.1:${String(port)}/v1`)
  })

  it('binds the IPv6 loopback address when asked, and a second close resolves as the first', async () => {
    const model = await startStandInModel({ host: '::1' })
    expect(model.baseURL).toBe(`http://[::1]:${String(model.port)}`)
    const listing = await fetch(`${model.openAIBaseURL}/models`)
    expect(listing.status).toBe(200)
    await model.close()
    await model.close()
    await expect(fetch(`${model.openAIBaseURL}/models`)).rejects.toThrow()
  })

  it('binds only a loopback address', async () => {
    await expect(startStandInModel({ host: '0.0.0.0' as '127.0.0.1' })).rejects.toThrow('the stand-in model binds only a loopback address, not 0.0.0.0')
  })

  it('answers a route it does not serve 404', async () => {
    const model = await start()
    const response = await fetch(`${model.baseURL}/v1/embeddings`, { method: 'POST', body: '{}' })
    expect(response.status).toBe(404)
    expect(model.exchanges).toMatchObject([{ wire: undefined, outcome: 'not-found', path: '/v1/embeddings' }])
  })
})
