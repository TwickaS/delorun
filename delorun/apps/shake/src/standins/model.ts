/**
 * The stand-in model: a loopback server that answers the model requests of an installed Delorun from a script instead
 * of a model. It speaks two wires:
 *
 * - **OpenAI Chat Completions**, the wire of the `openai-compatible` provider and of a local model: `POST /v1/chat/completions`,
 *   streamed (server-sent `data:` chunks with text or tool-call deltas, a chunk carrying `finish_reason` and usage, then
 *   `data: [DONE]`) or not, and `GET /v1/models`, the listing onboarding's local-model probe reads at `127.0.0.1:11434/v1`.
 * - **DeepSeek Messages**, the wire the shipped DeepSeek adapter reads: `POST /v1/messages`, server-sent events ending in
 *   `message_stop`. The turn suite of the benchmarks measures the Host through it.
 *
 * A request that carries tool definitions belongs to the turn and takes the script's next reply; any other request, such
 * as the title of a new chat, is a side request and gets {@link SIDE_TEXT}; the stand-in counts them, so a scenario
 * asserts how many it expects. A turn request past the script is answered 500 in the wire's error shape and recorded as
 * an `overrun`, so a turn that loops fails its scenario instead of hanging; `pending` shows a script left over, and
 * `reset()` clears the script and the record between scenarios. A body that is not JSON or is too large is answered 400
 * or 413 and recorded as `malformed`, never as a side request.
 *
 * Every request is recorded ({@link Exchange}): its wire, path, model, the tools it offered, the tool results it carried,
 * its last message, whether it carried a credential header (never the header's value), and when it arrived, sent its
 * first text and ended. It is keyless by default; given a key, it refuses any other with 401 in the wire's shape.
 *
 * It binds only a loopback address, on the port it is given or one the system assigns: inside the shake test's
 * loopback-only network namespace a scenario takes `127.0.0.1:11434`, Ollama's port, without touching the machine's.
 *
 * @module @delorun/shake/standins/model
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

/** The text of a side request's answer: a chat title. */
export const SIDE_TEXT = 'Benchmark chat'

/** The model a listing names when the caller names none. */
export const STAND_IN_MODEL = 'stand-in'

/** How much of a request's last message an exchange keeps. */
const LAST_MESSAGE_CHARS = 2000

/** The largest request body the stand-in reads by default: far above a long chat's history, far below the machine's memory. */
export const MAX_BODY_BYTES = 32 * 1024 * 1024

/** One scripted reply of a turn request. */
export type ScriptedReply =
  | { readonly kind: 'tool', readonly id: string, readonly name: string, readonly input: string }
  | { readonly kind: 'text', readonly chunks: readonly string[] }

/** A wire the stand-in speaks. */
export type Wire = 'chat-completions' | 'messages' | 'models'

/**
 * What became of a request: answered from the script or as a side request; refused for its key; past the script; a
 * body that is not JSON or is too large (`malformed`, 400 or 413); a model the stand-in does not list; or not a route it
 * serves.
 */
export type Outcome = 'answered' | 'refused' | 'overrun' | 'malformed' | 'unknown-model' | 'not-found'

/** One tool result a request carried back to the model. */
export interface ToolResult {
  /** The tool call's id. */
  readonly id: string
  /** Whether the Host reported the call as failed or refused; Chat Completions carries no such flag, so false there. */
  readonly isError: boolean
  /** The result's text; the stand-in always records it, and a caller building a result may leave it out. */
  readonly content?: string
}

/** What the turn suite reads of one request: whether it belonged to the turn, its reply, its tool results and its times. */
export interface StubExchange {
  /** Whether the request belonged to the turn: it offered tools. */
  readonly turn: boolean
  /** The reply it took, for an answered turn request. */
  readonly reply: ScriptedReply | undefined
  /** The tool results its messages carried. */
  readonly toolResults: readonly ToolResult[]
  /** When the request's headers arrived, in epoch milliseconds. */
  readonly arrivedAt: number
  /** When the first text delta was written, for a text reply. */
  firstTextAt: number | undefined
  /** When the response ended. */
  endedAt: number | undefined
}

/** What the stand-in saw of one request and sent back. */
export interface Exchange extends StubExchange {
  readonly wire: Wire | undefined
  readonly method: string
  readonly path: string
  readonly outcome: Outcome
  /** The model the request named, if any. */
  readonly model: string | undefined
  /** Whether it asked for a stream; false for a listing. */
  readonly streamed: boolean
  /** The names of the tools it offered. */
  readonly tools: readonly string[]
  /** The text of its last message, cut to 2000 characters: what a failing scenario reports. */
  readonly lastMessage: string | undefined
  /** Whether an `authorization` or `x-api-key` header came. Its value is never kept. */
  readonly authorization: boolean
}

/** One Messages stream event. */
export interface MessageStreamEvent {
  readonly type: string
  readonly [field: string]: unknown
}

/** The tool a scripted turn calls. */
export interface ScriptedTool {
  /** The tool's name, as the model calls it. */
  readonly name: string
  /**
   * The arguments of one call.
   * @param call - the call's number, from 1.
   * @returns the arguments as JSON text.
   */
  input(call: number): string
}

/** How to start the stand-in. */
export interface StandInOptions {
  /** The port; 0, the default, takes one the system assigns. */
  readonly port?: number
  /** The loopback address to bind: `127.0.0.1` by default, or `::1`. */
  readonly host?: '127.0.0.1' | '::1'
  /** The only key accepted, as a bearer token or `x-api-key`; without one, every request is accepted, with a key or without. */
  readonly key?: string
  /**
   * The models `GET /v1/models` lists and a request may name; a request naming another is refused 404 in the wire's
   * shape. Without it the listing names {@link STAND_IN_MODEL} and a request may name any model, as the turn suite's
   * DeepSeek adapter does.
   */
  readonly models?: readonly string[]
  /** The largest request body read, {@link MAX_BODY_BYTES} by default; a larger one is answered 413. */
  readonly maxBodyBytes?: number
}

/** A running stand-in. */
export interface StandInModel {
  /** The origin, `http://127.0.0.1:<port>`: the value for `DEEPSEEK_BASE_URL`, to which the adapter adds `/v1/messages`. */
  readonly baseURL: string
  /** The OpenAI-compatible base URL, `<origin>/v1`, to which a client adds `/chat/completions` or `/models`. */
  readonly openAIBaseURL: string
  /** The port it listens on. */
  readonly port: number
  /** Every request, in arrival order. */
  readonly exchanges: readonly Exchange[]
  /**
   * Queue the replies of the next turn; turn requests take them in order, on either wire.
   * @param replies - the replies.
   */
  script(replies: readonly ScriptedReply[]): void
  /** The turn requests that found no reply left: each was answered 500 and recorded as an `overrun`. */
  readonly unscripted: number
  /** The scripted replies no turn request has taken yet: a scenario that ends with any left under-ran its script. */
  readonly pending: number
  /**
   * The requests answered as side requests: well-formed, offering no tools, answered {@link SIDE_TEXT}. A scenario
   * asserts the number it expects, so that a turn which lost its tools is not answered with a plausible title unseen.
   */
  readonly sideRequests: number
  /** Forget the script, the record and the counts, so that nothing of one scenario reaches the next. */
  reset(): void
  /**
   * Stop the server and close open connections.
   * @returns when it stopped.
   */
  close(): Promise<void>
}

/** The turn suite's name for a running stand-in. */
export type ModelStub = StandInModel

/**
 * The replies of a turn with a number of tool calls: one tool call per reply, then a text answer.
 * @param toolCalls - how many tool calls.
 * @param tool - the tool and the arguments of each call.
 * @param answer - the answer's text chunks.
 * @param prefix - makes the tool call ids unique across the turns of one server.
 * @returns the replies, in order.
 */
export function turnScript(toolCalls: number, tool: ScriptedTool, answer: readonly string[], prefix: string): readonly ScriptedReply[] {
  const calls = Array.from({ length: toolCalls }, (_, index): ScriptedReply => ({ kind: 'tool', id: `toolu_${prefix}_${String(index + 1)}`, name: tool.name, input: tool.input(index + 1) }))
  return [...calls, { kind: 'text', chunks: answer }]
}

/**
 * A text reply.
 * @param chunks - the text, in the chunks it streams in.
 * @returns the reply.
 */
export function text(...chunks: readonly string[]): ScriptedReply {
  return { kind: 'text', chunks }
}

/**
 * A tool call reply.
 * @param id - the call's id.
 * @param name - the tool's name.
 * @param input - the arguments, as an object to serialise or as JSON text.
 * @returns the reply.
 */
export function toolCall(id: string, name: string, input: unknown): ScriptedReply {
  return { kind: 'tool', id, name, input: typeof input === 'string' ? input : JSON.stringify(input) }
}

/**
 * The Messages stream events of one reply, from `message_start` to `message_stop`.
 * @param reply - the reply.
 * @param model - the model the response names.
 * @returns the events.
 */
export function replyEvents(reply: ScriptedReply, model = 'benchmark-stub'): readonly MessageStreamEvent[] {
  const start: MessageStreamEvent = { type: 'message_start', message: { id: 'msg_benchmark', type: 'message', role: 'assistant', model, content: [], usage: { input_tokens: 1, output_tokens: 0 } } }
  const end = (reason: string, tokens: number): readonly MessageStreamEvent[] => [
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: reason, stop_sequence: null }, usage: { output_tokens: tokens } },
    { type: 'message_stop' },
  ]
  if (reply.kind === 'tool') {
    return [
      start,
      { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: reply.id, name: reply.name, input: {} } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: reply.input } },
      ...end('tool_use', 1),
    ]
  }
  return [
    start,
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    ...reply.chunks.map((chunk): MessageStreamEvent => ({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: chunk } })),
    ...end('end_turn', reply.chunks.length),
  ]
}

/**
 * One Messages event as server-sent-event text.
 * @param event - the event.
 * @returns its `event:` and `data:` lines and the blank line after them.
 */
export function sseFrame(event: MessageStreamEvent): string {
  return `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`
}

/** A JSON object, as the request body's parts are read. */
type JsonRecord = Readonly<Record<string, unknown>>

/**
 * Whether a value is a JSON object.
 * @param value - the value.
 * @returns whether it is a non-array object.
 */
function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * The Chat Completions stream chunks of one reply, each the JSON of one `data:` line, ending with the finish chunk; the
 * caller writes `data: [DONE]` after them.
 * @param reply - the reply.
 * @param model - the model the chunks name.
 * @returns the chunks.
 */
export function completionChunks(reply: ScriptedReply, model: string): readonly JsonRecord[] {
  const chunk = (delta: JsonRecord, finish: string | null, usage?: JsonRecord): JsonRecord => ({
    id: 'chatcmpl-stand-in', object: 'chat.completion.chunk', created: 0, model,
    choices: [{ index: 0, delta, finish_reason: finish }],
    ...usage === undefined ? {} : { usage },
  })
  if (reply.kind === 'tool') {
    return [
      chunk({ role: 'assistant', content: null, tool_calls: [{ index: 0, id: reply.id, type: 'function', function: { name: reply.name, arguments: '' } }] }, null),
      chunk({ tool_calls: [{ index: 0, function: { arguments: reply.input } }] }, null),
      chunk({}, 'tool_calls', { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }),
    ]
  }
  return [
    chunk({ role: 'assistant', content: '' }, null),
    ...reply.chunks.map(content => chunk({ content }, null)),
    chunk({}, 'stop', { prompt_tokens: 1, completion_tokens: reply.chunks.length, total_tokens: 1 + reply.chunks.length }),
  ]
}

/**
 * The non-streamed Chat Completions response of one reply.
 * @param reply - the reply.
 * @param model - the model it names.
 * @returns the response body.
 */
export function completion(reply: ScriptedReply, model: string): JsonRecord {
  const message = reply.kind === 'tool'
    ? { role: 'assistant', content: null, tool_calls: [{ id: reply.id, type: 'function', function: { name: reply.name, arguments: reply.input } }] }
    : { role: 'assistant', content: reply.chunks.join('') }
  return {
    id: 'chatcmpl-stand-in', object: 'chat.completion', created: 0, model,
    choices: [{ index: 0, message, finish_reason: reply.kind === 'tool' ? 'tool_calls' : 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  }
}

/**
 * Whether a request belongs to the turn: the agent's requests carry its tools, a side request carries none.
 * @param body - the parsed request body.
 * @returns whether it has a non-empty `tools` list.
 */
export function isTurnRequest(body: unknown): boolean {
  return isRecord(body) && Array.isArray(body.tools) && body.tools.length > 0
}

/**
 * The names of the tools a request offers, on either wire: `{ name }` (Messages) or `{ function: { name } }` (Chat
 * Completions).
 * @param body - the parsed request body.
 * @returns the names, in order.
 */
export function toolNamesOf(body: unknown): readonly string[] {
  if (!isRecord(body) || !Array.isArray(body.tools)) return []
  return body.tools.filter(isRecord).flatMap((tool) => {
    const name = isRecord(tool.function) ? tool.function.name : tool.name
    return typeof name === 'string' ? [name] : []
  })
}

/**
 * The text of a message's content: a string, or the text of its text and tool-result blocks.
 * @param content - the content.
 * @returns the text.
 */
function textOf(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.filter(isRecord).map((block) => {
    if (typeof block.text === 'string') return block.text
    if (block.type === 'tool_result') return textOf(block.content)
    return ''
  }).join('')
}

/**
 * The tool results a Messages request's last message carries.
 * @param body - the parsed request body.
 * @returns each `tool_result` block's call id, error flag and text.
 */
export function toolResultsOf(body: unknown): readonly ToolResult[] {
  if (!isRecord(body) || !Array.isArray(body.messages)) return []
  const last: unknown = body.messages.at(-1)
  if (!isRecord(last) || !Array.isArray(last.content)) return []
  return last.content.filter(isRecord).flatMap(block => block.type === 'tool_result' && typeof block.tool_use_id === 'string'
    ? [{ id: block.tool_use_id, isError: block.is_error === true, content: textOf(block.content) }]
    : [])
}

/**
 * The tool results a Chat Completions request carries: its `tool` messages after the last assistant message.
 * @param body - the parsed request body.
 * @returns each result's call id and text.
 */
export function completionToolResultsOf(body: unknown): readonly ToolResult[] {
  if (!isRecord(body) || !Array.isArray(body.messages)) return []
  const messages = body.messages.filter(isRecord)
  const after = messages.slice(messages.findLastIndex(message => message.role === 'assistant') + 1)
  return after.flatMap(message => message.role === 'tool' && typeof message.tool_call_id === 'string'
    ? [{ id: message.tool_call_id, isError: false, content: textOf(message.content) }]
    : [])
}

/**
 * The text of a request's last message, cut to {@link LAST_MESSAGE_CHARS}.
 * @param body - the parsed request body.
 * @returns the text, or undefined where the request has no messages.
 */
function lastMessageOf(body: unknown): string | undefined {
  if (!isRecord(body) || !Array.isArray(body.messages)) return undefined
  const last: unknown = body.messages.at(-1)
  return isRecord(last) ? textOf(last.content).slice(0, LAST_MESSAGE_CHARS) : undefined
}

/**
 * The credential a request carries: a bearer token, or `x-api-key`.
 * @param request - the request.
 * @returns the credential, or undefined.
 */
function credentialOf(request: IncomingMessage): string | undefined {
  const bearer = /^Bearer (.+)$/u.exec(request.headers.authorization ?? '')?.[1]
  const apiKey = request.headers['x-api-key']
  return bearer ?? (typeof apiKey === 'string' ? apiKey : undefined)
}

/**
 * The wire a request uses, from its method and path.
 * @param method - the method.
 * @param path - the path without its query.
 * @returns the wire, or undefined for a route the stand-in does not serve.
 */
function wireOf(method: string, path: string): Wire | undefined {
  if (method === 'POST' && path.endsWith('/v1/chat/completions')) return 'chat-completions'
  if (method === 'POST' && path.endsWith('/v1/messages')) return 'messages'
  if (method === 'GET' && path.endsWith('/v1/models')) return 'models'
  return undefined
}

/**
 * An error body in the wire's shape.
 * @param wire - the wire; the OpenAI shape for a listing or an unknown route.
 * @param status - the HTTP status.
 * @param message - the message.
 * @param code - the OpenAI shape's code, where the status's default does not fit.
 * @returns the JSON text.
 */
function errorBody(wire: Wire | undefined, status: number, message: string, code: string | null = null): string {
  if (wire === 'messages') {
    const type = status === 401 ? 'authentication_error' : status === 404 ? 'not_found_error' : status < 500 ? 'invalid_request_error' : 'api_error'
    return JSON.stringify({ type: 'error', error: { type, message } })
  }
  const [type, fallback] = status === 401 ? ['invalid_request_error', 'invalid_api_key'] : status === 404 ? ['invalid_request_error', 'not_found'] : status < 500 ? ['invalid_request_error', null] : ['server_error', null]
  return JSON.stringify({ error: { message, type, param: code === 'model_not_found' ? 'model' : null, code: code ?? fallback } })
}

/** A request body as read: its JSON, or why it cannot be read and the status that says so. */
type Body = { readonly kind: 'json', readonly value: unknown } | { readonly kind: 'malformed', readonly status: 400 | 413, readonly reason: string }

/**
 * Read a request's body as JSON, keeping at most a limit of bytes.
 * @param request - the request.
 * @param limit - the largest body read; the rest of a larger one is drained and dropped.
 * @returns the parsed body, or why it is malformed: empty, not JSON, or larger than the limit.
 */
async function readBody(request: IncomingMessage, limit: number): Promise<Body> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request) {
    size += (chunk as Buffer).length
    if (size <= limit) chunks.push(chunk as Buffer)
  }
  if (size > limit) return { kind: 'malformed', status: 413, reason: `the request body is larger than ${String(limit)} bytes` }
  try {
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    return { kind: 'json', value }
  } catch (_notJson) {
    return { kind: 'malformed', status: 400, reason: 'the request body is not JSON' }
  }
}

/**
 * Start the stand-in.
 * @param options - the port, address, key and listed models.
 * @returns the running stand-in.
 */
export async function startStandInModel(options: StandInOptions = {}): Promise<StandInModel> {
  const host = options.host ?? '127.0.0.1'
  if (host !== '127.0.0.1' && host !== '::1') throw new Error(`the stand-in model binds only a loopback address, not ${String(host)}`)
  const models = options.models ?? [STAND_IN_MODEL]
  const queue: ScriptedReply[] = []
  const exchanges: Exchange[] = []
  let unscripted = 0
  let sideRequests = 0

  const answer = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const arrivedAt = Date.now()
    const method = request.method ?? ''
    const path = (request.url ?? '').split('?')[0] ?? ''
    const wire = wireOf(method, path)
    const read = wire === 'chat-completions' || wire === 'messages' ? await readBody(request, options.maxBodyBytes ?? MAX_BODY_BYTES) : undefined
    const body = read?.kind === 'json' ? read.value : undefined
    const requestedModel = isRecord(body) && typeof body.model === 'string' ? body.model : undefined
    const turn = wire !== 'models' && isTurnRequest(body)
    const credential = credentialOf(request)
    const record = (outcome: Outcome, reply: ScriptedReply | undefined): Exchange => {
      const exchange: Exchange = {
        wire, method, path, outcome, model: requestedModel, streamed: isRecord(body) && body.stream === true, turn,
        tools: toolNamesOf(body), toolResults: wire === 'chat-completions' ? completionToolResultsOf(body) : toolResultsOf(body),
        lastMessage: lastMessageOf(body), authorization: request.headers.authorization !== undefined || request.headers['x-api-key'] !== undefined,
        reply, arrivedAt, firstTextAt: undefined, endedAt: undefined,
      }
      exchanges.push(exchange)
      return exchange
    }
    const refuse = (outcome: Outcome, status: number, message: string, code?: string): void => {
      const exchange = record(outcome, undefined)
      response.writeHead(status, { 'content-type': 'application/json' }).end(errorBody(wire, status, message, code))
      exchange.endedAt = Date.now()
    }

    if (wire === undefined) {
      refuse('not-found', 404, 'the stand-in model answers POST /v1/chat/completions, POST /v1/messages and GET /v1/models only')
      return
    }
    if (options.key !== undefined && credential !== options.key) {
      refuse('refused', 401, 'the stand-in model was given another key')
      return
    }
    if (wire === 'models') {
      const exchange = record('answered', undefined)
      response.writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ object: 'list', data: models.map(id => ({ id, object: 'model', created: 0, owned_by: 'stand-in' })) }))
      exchange.endedAt = Date.now()
      return
    }
    if (read?.kind === 'malformed') {
      refuse('malformed', read.status, read.reason)
      return
    }
    if (options.models !== undefined && requestedModel !== undefined && !models.includes(requestedModel)) {
      refuse('unknown-model', 404, `the model ${JSON.stringify(requestedModel)} does not exist`, 'model_not_found')
      return
    }
    const reply = turn ? queue.shift() : text(SIDE_TEXT)
    if (!turn) sideRequests++
    if (reply === undefined) {
      unscripted++
      refuse('overrun', 500, 'the stand-in model has no reply left for this turn')
      return
    }
    const exchange = record('answered', turn ? reply : undefined)
    const model = requestedModel ?? models[0] ?? STAND_IN_MODEL
    const textStarts = (): void => {
      if (exchange.firstTextAt === undefined && reply.kind === 'text') exchange.firstTextAt = Date.now()
    }
    if (wire === 'messages') {
      response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' })
      for (const event of replyEvents(reply)) {
        if (event.type === 'content_block_delta') textStarts()
        response.write(sseFrame(event))
      }
    } else if (exchange.streamed) {
      response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' })
      for (const chunk of completionChunks(reply, model)) {
        textStarts()
        response.write(`data: ${JSON.stringify(chunk)}\n\n`)
      }
      response.write('data: [DONE]\n\n')
    } else {
      textStarts()
      response.writeHead(200, { 'content-type': 'application/json' }).write(JSON.stringify(completion(reply, model)))
    }
    response.end()
    exchange.endedAt = Date.now()
  }

  const server = createServer((request, response) => {
    answer(request, response).catch((error: unknown) => { response.destroy(error instanceof Error ? error : new Error(String(error))) })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(options.port ?? 0, host, () => { resolve() })
  })
  const { port } = server.address() as AddressInfo
  const origin = `http://${host === '::1' ? '[::1]' : host}:${String(port)}`
  return {
    baseURL: origin,
    openAIBaseURL: `${origin}/v1`,
    port,
    exchanges,
    script(replies) { queue.push(...replies) },
    get unscripted() { return unscripted },
    get pending() { return queue.length },
    get sideRequests() { return sideRequests },
    reset() {
      queue.length = 0
      exchanges.length = 0
      unscripted = 0
      sideRequests = 0
    },
    // A second close finds the server stopped and resolves as the first did.
    close: () => new Promise<void>((resolve) => {
      server.close(() => { resolve() })
      server.closeAllConnections()
    }),
  }
}

/**
 * Start the stand-in on a loopback port the system assigns, keyless: the turn suite's entry.
 * @returns the running stand-in.
 */
export function startModelStub(): Promise<ModelStub> {
  return startStandInModel()
}
