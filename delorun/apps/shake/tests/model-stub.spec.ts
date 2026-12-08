import { afterEach, describe, expect, it } from 'vitest'
import { isTurnRequest, replyEvents, SIDE_TEXT, sseFrame, startModelStub, toolResultsOf, turnScript, type ModelStub, type ScriptedTool } from '../src/standins/model.ts'

const stubs: ModelStub[] = []
afterEach(async () => {
  for (const stub of stubs.splice(0)) await stub.close()
})

/**
 * Post one Messages request to a stub and read the whole answer.
 * @param stub - the stub.
 * @param body - the request body.
 * @returns the status and the body text.
 */
async function post(stub: ModelStub, body: unknown): Promise<{ status: number, text: string }> {
  const response = await fetch(`${stub.baseURL}/v1/messages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  return { status: response.status, text: await response.text() }
}

/** A read call, as a turn suite scripts one. */
const READ: ScriptedTool = { name: 'read', input: () => JSON.stringify({ file_path: 'notes.md' }) }

/** A turn request: it carries the agent's tools. */
const TURN = { tools: [{ name: 'read' }], messages: [{ role: 'user', content: 'go' }] }

describe('the model stub script', () => {
  it('scripts one tool call per reply and then the answer, with ids unique per prefix', () => {
    const script = turnScript(2, { name: 'write', input: call => `{"n":${String(call)}}` }, ['Do', 'ne'], 't1')
    expect(script).toEqual([
      { kind: 'tool', id: 'toolu_t1_1', name: 'write', input: '{"n":1}' },
      { kind: 'tool', id: 'toolu_t1_2', name: 'write', input: '{"n":2}' },
      { kind: 'text', chunks: ['Do', 'ne'] },
    ])
    expect(turnScript(0, READ, ['x'], 't2')).toEqual([{ kind: 'text', chunks: ['x'] }])
  })

  it('writes a tool reply as one tool_use block that stops for tool use', () => {
    const events = replyEvents({ kind: 'tool', id: 'toolu_1', name: 'read', input: '{"path":"a"}' })
    expect(events.map(event => event.type)).toEqual(['message_start', 'content_block_start', 'content_block_delta', 'content_block_stop', 'message_delta', 'message_stop'])
    expect(events[1]).toMatchObject({ content_block: { type: 'tool_use', id: 'toolu_1', name: 'read' } })
    expect(events[2]).toMatchObject({ delta: { type: 'input_json_delta', partial_json: '{"path":"a"}' } })
    expect(events[4]).toMatchObject({ delta: { stop_reason: 'tool_use' } })
  })

  it('writes a tool reply with lead text as a text block, then the tool_use block, that stops for tool use', () => {
    const events = replyEvents({ kind: 'tool', id: 'toolu_1', name: 'read', input: '{"path":"a"}', text: ['Reading ', 'a.'] })
    expect(events.map(event => `${event.type}${typeof event.index === 'number' ? `:${String(event.index)}` : ''}`)).toEqual([
      'message_start', 'content_block_start:0', 'content_block_delta:0', 'content_block_delta:0', 'content_block_stop:0',
      'content_block_start:1', 'content_block_delta:1', 'content_block_stop:1', 'message_delta', 'message_stop',
    ])
    expect(events.filter(event => event.type === 'content_block_delta').map(event => event.delta)).toEqual([
      { type: 'text_delta', text: 'Reading ' }, { type: 'text_delta', text: 'a.' }, { type: 'input_json_delta', partial_json: '{"path":"a"}' },
    ])
    expect(events[5]).toMatchObject({ content_block: { type: 'tool_use', id: 'toolu_1', name: 'read' } })
    expect(events.at(-2)).toMatchObject({ delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 3 } })
  })

  it('writes a text reply as one delta per chunk that ends the turn', () => {
    const events = replyEvents({ kind: 'text', chunks: ['a', 'b'] })
    expect(events.filter(event => event.type === 'content_block_delta')).toHaveLength(2)
    expect(events.at(-2)).toMatchObject({ delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } })
    expect(sseFrame({ type: 'message_stop' })).toBe('event: message_stop\ndata: {"type":"message_stop"}\n\n')
  })

  it('tells turn requests from side requests by their tools', () => {
    expect(isTurnRequest(TURN)).toBe(true)
    expect(isTurnRequest({ tools: [] })).toBe(false)
    expect(isTurnRequest({ messages: [] })).toBe(false)
    expect(isTurnRequest([])).toBe(false)
    expect(isTurnRequest(null)).toBe(false)
  })

  it('reads the tool results of the last message', () => {
    const body = { messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'x' }, { type: 'tool_result', tool_use_id: 'toolu_2', is_error: true }, { type: 'text', text: 'y' }, 'bare', { type: 'tool_result' }] }] }
    expect(toolResultsOf(body)).toEqual([{ id: 'toolu_1', isError: false }, { id: 'toolu_2', isError: true }])
    expect(toolResultsOf({ messages: [{ role: 'user', content: 'text' }] })).toEqual([])
    expect(toolResultsOf({ messages: [] })).toEqual([])
    expect(toolResultsOf({ messages: 'none' })).toEqual([])
    expect(toolResultsOf(undefined)).toEqual([])
  })
  it('serves each keyed chat from its own script, and other turn requests from the shared one', async () => {
    const stub = await startModelStub()
    stubs.push(stub)
    stub.script([{ kind: 'text', chunks: ['shared'] }])
    stub.scriptFor('a', [{ kind: 'text', chunks: ['for a'] }])
    stub.scriptFor('b', [{ kind: 'text', chunks: ['for b'] }])
    const chat = (key: string) => ({ ...TURN, messages: [{ role: 'user', content: `Chat ${key}: go` }] })
    expect((await post(stub, chat('b'))).text).toContain('"text":"for b"')
    expect((await post(stub, TURN)).text).toContain('"text":"shared"')
    expect((await post(stub, chat('a'))).text).toContain('"text":"for a"')
    expect((await post(stub, chat('a'))).status).toBe(500)
    expect(stub.exchanges.map(exchange => exchange.key)).toEqual(['b', undefined, 'a', 'a'])
    expect(stub.unscripted).toBe(1)
  })
})

describe('the model stub server', () => {
  it('answers turn requests from the script, side requests with a title, and records each exchange', async () => {
    const stub = await startModelStub()
    stubs.push(stub)
    stub.script(turnScript(1, READ, ['Done'], 's'))
    const call = await post(stub, TURN)
    expect(call.status).toBe(200)
    expect(call.text).toContain('"stop_reason":"tool_use"')
    const side = await post(stub, { messages: [] })
    expect(side.text).toContain(SIDE_TEXT)
    const answer = await post(stub, { ...TURN, messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_s_1', content: 'x' }] }] })
    expect(answer.text).toContain('"text":"Done"')
    expect(stub.exchanges.map(exchange => exchange.turn)).toEqual([true, false, true])
    const [first, , last] = stub.exchanges
    expect(first!.firstTextAt).toBeUndefined()
    expect(first!.endedAt).toBeGreaterThanOrEqual(first!.arrivedAt)
    expect(last!.firstTextAt).toBeGreaterThanOrEqual(last!.arrivedAt)
    expect(last!.toolResults).toEqual([{ id: 'toolu_s_1', isError: false }])
    expect(stub.unscripted).toBe(0)
  })

  it('answers a turn request with no reply left with a 500 and counts it', async () => {
    const stub = await startModelStub()
    stubs.push(stub)
    expect((await post(stub, TURN)).status).toBe(500)
    expect(stub.unscripted).toBe(1)
    expect(stub.exchanges[0]!.endedAt).toBeDefined()
  })

  it('answers other paths with a 404 and treats an unreadable body as a side request', async () => {
    const stub = await startModelStub()
    stubs.push(stub)
    expect((await fetch(`${stub.baseURL}/v1/embeddings`, { method: 'POST', body: '{}' })).status).toBe(404)
    const response = await fetch(`${stub.baseURL}/v1/messages`, { method: 'POST', body: 'not json' })
    expect(await response.text()).toContain(SIDE_TEXT)
    expect(stub.exchanges).toHaveLength(1)
  })
})
