/**
 * The stand-in model: a loopback server that answers from a script instead of a model, on two wires. The DeepSeek
 * Messages wire the shipped DeepSeek adapter reads (`POST <base>/v1/messages`, server-sent events ending in
 * `message_stop`) is the turn suite's; the installed Host reaches it through `DEEPSEEK_BASE_URL`, so the measured path
 * keeps the shipped provider adapter, its request assembly and its stream parsing, and changes no product file. The
 * OpenAI Chat Completions wire (`POST <base>/v1/chat/completions`, streamed with tool-call deltas and ending in
 * `data: [DONE]`, or one JSON answer) and its models listing (`GET <base>/v1/models`) are what an `openai-compatible`
 * provider and onboarding's search for a local model server speak, so a scenario that binds `127.0.0.1:11434` inside
 * the shake namespace is found the way a local model is.
 *
 * It takes no key unless it is given one; then a request without it is refused with a 401 in the wire's own shape.
 *
 * A request that carries tool definitions belongs to the turn and takes the script's next reply; any other request,
 * such as the title of a new chat, is a side request and gets {@link SIDE_TEXT}. The server records when each request
 * arrived, when its first text delta and its last byte left, and the tool results it carried, so the suite reads the
 * Host's time between a tool call leaving the model and the next request arriving without asking the Host.
 *
 * @module @delorun/shake/standins/model
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { chatRequestDetails, chatToolResultIds, requestDetails, type RequestDetails } from './request-details.ts'

/** The text of a side request's answer: a chat title. */
export const SIDE_TEXT = 'Benchmark chat'

/** One scripted reply of a turn request. */
export type ScriptedReply =
  /** A tool call, after the text chunks of `text` when there are any. */
  | { readonly kind: 'tool', readonly id: string, readonly name: string, readonly input: string, readonly text?: readonly string[] }
  | { readonly kind: 'text', readonly chunks: readonly string[] }

/** One Messages stream event. */
export interface MessageStreamEvent {
  readonly type: string
  readonly [field: string]: unknown
}

/** The wire a request came on: DeepSeek Messages, OpenAI Chat Completions, or the OpenAI models listing. */
export type StubWire = 'messages' | 'chat-completions' | 'models'

/** What the stub saw of one request and sent back. */
export interface StubExchange {
  /** The wire it came on. */
  readonly wire: StubWire
  /** Its path. */
  readonly path: string
  /** Whether it carried an `authorization` or `x-api-key` header; never its value. */
  readonly authorization: boolean
  /** Whether it asked for a streamed answer; a Messages request always streams. */
  readonly stream: boolean
  /** Whether it belonged to the turn. */
  readonly turn: boolean
  /** Whether it was a turn request past the script, answered with an HTTP 500. */
  readonly overrun: boolean
  /** When the request's headers arrived, in epoch milliseconds. */
  readonly arrivedAt: number
  /** When the first text delta was written, for a text reply. */
  firstTextAt: number | undefined
  /** When the response ended. */
  endedAt: number | undefined
  /** The reply it took, for a turn request. */
  readonly reply: ScriptedReply | undefined
  /** The tool results the request carried, by tool call id. */
  readonly toolResults: readonly ToolResult[]
  /** The tools the request offered and its tool results' text (`./request-details.ts`). */
  readonly details: RequestDetails
  /** The key of the chat whose script served the request, when the request was keyed ({@link ModelStub.scriptFor}). */
  readonly key?: string
}

/** One tool result a request carried back to the model. */
export interface ToolResult {
  /** The tool call's id. */
  readonly id: string
  /** Whether the Host reported the call as failed or refused. */
  readonly isError: boolean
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
 * The stream events of one reply, from `message_start` to `message_stop`.
 * @param reply - the reply.
 * @returns the events.
 */
export function replyEvents(reply: ScriptedReply): readonly MessageStreamEvent[] {
  const start: MessageStreamEvent = { type: 'message_start', message: { id: 'msg_benchmark', type: 'message', role: 'assistant', model: 'benchmark-stub', content: [], usage: { input_tokens: 1, output_tokens: 0 } } }
  const end = (index: number, reason: string, tokens: number): readonly MessageStreamEvent[] => [
    { type: 'content_block_stop', index },
    { type: 'message_delta', delta: { stop_reason: reason, stop_sequence: null }, usage: { output_tokens: tokens } },
    { type: 'message_stop' },
  ]
  const text = (index: number, chunks: readonly string[]): readonly MessageStreamEvent[] => [
    { type: 'content_block_start', index, content_block: { type: 'text', text: '' } },
    ...chunks.map((chunk): MessageStreamEvent => ({ type: 'content_block_delta', index, delta: { type: 'text_delta', text: chunk } })),
  ]
  if (reply.kind === 'tool') {
    const lead = reply.text ?? []
    const index = lead.length === 0 ? 0 : 1
    return [
      start,
      ...lead.length === 0 ? [] : [...text(0, lead), { type: 'content_block_stop', index: 0 }],
      { type: 'content_block_start', index, content_block: { type: 'tool_use', id: reply.id, name: reply.name, input: {} } },
      { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: reply.input } },
      ...end(index, 'tool_use', 1 + lead.length),
    ]
  }
  return [start, ...text(0, reply.chunks), ...end(0, 'end_turn', reply.chunks.length)]
}

/**
 * One event as server-sent-event text.
 * @param event - the event.
 * @returns its `event:` and `data:` lines and the blank line after them.
 */
export function sseFrame(event: MessageStreamEvent): string {
  return `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`
}

/** One Chat Completions answer or stream chunk. */
type ChatObject = Readonly<Record<string, unknown>>

/** The id every Chat Completions answer carries. */
const CHAT_ID = 'chatcmpl-shake'

/**
 * The stream chunks of one reply on the Chat Completions wire: the role, the text deltas, the tool call's id and name
 * and then its arguments as deltas, and a last chunk with the finish reason and the usage. The stream's `data: [DONE]`
 * line follows them.
 * @param reply - the reply.
 * @param model - the model the request named.
 * @returns the chunks.
 */
export function chatChunks(reply: ScriptedReply, model: string): readonly ChatObject[] {
  const chunk = (delta: Readonly<Record<string, unknown>>, finish: string | null = null, usage?: Readonly<Record<string, number>>): ChatObject => ({
    id: CHAT_ID, object: 'chat.completion.chunk', created: 0, model, choices: [{ index: 0, delta, finish_reason: finish }], ...usage === undefined ? {} : { usage },
  })
  const texts = reply.kind === 'text' ? reply.chunks : reply.text ?? []
  const tokens = texts.length + (reply.kind === 'tool' ? 1 : 0)
  return [
    chunk({ role: 'assistant', content: '' }),
    ...texts.map(text => chunk({ content: text })),
    ...reply.kind === 'tool'
      ? [
          chunk({ tool_calls: [{ index: 0, id: reply.id, type: 'function', function: { name: reply.name, arguments: '' } }] }),
          chunk({ tool_calls: [{ index: 0, function: { arguments: reply.input } }] }),
        ]
      : [],
    chunk({}, reply.kind === 'tool' ? 'tool_calls' : 'stop', { prompt_tokens: 1, completion_tokens: tokens, total_tokens: 1 + tokens }),
  ]
}

/**
 * One reply as a whole Chat Completions answer, for a request that does not stream.
 * @param reply - the reply.
 * @param model - the model the request named.
 * @returns the answer.
 */
export function chatCompletion(reply: ScriptedReply, model: string): ChatObject {
  const texts = reply.kind === 'text' ? reply.chunks : reply.text ?? []
  const content = texts.length === 0 ? null : texts.join('')
  const message = reply.kind === 'tool'
    ? { role: 'assistant', content, tool_calls: [{ id: reply.id, type: 'function', function: { name: reply.name, arguments: reply.input } }] }
    : { role: 'assistant', content }
  const tokens = texts.length + (reply.kind === 'tool' ? 1 : 0)
  return {
    id: CHAT_ID, object: 'chat.completion', created: 0, model,
    choices: [{ index: 0, message, finish_reason: reply.kind === 'tool' ? 'tool_calls' : 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: tokens, total_tokens: 1 + tokens },
  }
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
 * Whether a Messages request belongs to the turn: the agent's requests carry its tools, a side request carries none.
 * @param body - the parsed request body.
 * @returns whether it has a non-empty `tools` list.
 */
export function isTurnRequest(body: unknown): boolean {
  return isRecord(body) && Array.isArray(body.tools) && body.tools.length > 0
}

/**
 * The tool results a request carries back: the `tool_result` blocks of a Messages request's last message, or the `tool`
 * messages after a Chat Completions request's last assistant message, which carry no error flag.
 * @param body - the parsed request body.
 * @returns each result's call id and error flag.
 */
export function toolResultsOf(body: unknown): readonly ToolResult[] {
  if (!isRecord(body) || !Array.isArray(body.messages)) return []
  const chat = chatToolResultIds(body)
  if (chat.length > 0) return chat.map(id => ({ id, isError: false }))
  const last: unknown = body.messages.at(-1)
  if (!isRecord(last) || !Array.isArray(last.content)) return []
  return last.content.filter(isRecord).filter(block => block.type === 'tool_result' && typeof block.tool_use_id === 'string')
    .map(block => ({ id: block.tool_use_id as string, isError: block.is_error === true }))
}

/** How the stub listens and what it accepts. */
export interface ModelStubOptions {
  /** The loopback port to bind, such as 11434 inside the shake namespace; one the system assigns when left out. */
  readonly port?: number
  /** The only key it accepts, as a bearer token or Messages' `x-api-key`; it takes no key when left out. */
  readonly key?: string
  /** The model ids the models listing names. */
  readonly models?: readonly string[]
}

/** The models listing's ids when none are given. */
export const STUB_MODELS: readonly string[] = ['shake-model']

/** A running stub. */
export interface ModelStub {
  /** The value for `DEEPSEEK_BASE_URL`: the origin, to which the adapter adds `/v1/messages`. */
  readonly baseURL: string
  /** The base URL of an `openai-compatible` provider: the origin and `/v1`. */
  readonly openAIBaseURL: string
  /** The port it listens on. */
  readonly port: number
  /** Every request, in arrival order. */
  readonly exchanges: readonly StubExchange[]
  /**
   * Queue the replies of the next turn; turn requests take them in order, whichever wire they come on.
   * @param replies - the replies.
   */
  script(replies: readonly ScriptedReply[]): void
  /**
   * Queue one chat's replies, taken by the turn requests whose first user message contains `Chat <key>:`, so chats that
   * run at once each get their own script; other turn requests take {@link ModelStub.script}'s queue.
   */
  scriptFor(key: string, replies: readonly ScriptedReply[]): void
  /** The turn requests that found no reply left: each was answered with an HTTP 500. */
  readonly unscripted: number
  /**
   * Stop the server and close open connections.
   * @returns when it stopped.
   */
  close(): Promise<void>
}

/**
 * Read a request's body as JSON.
 * @param request - the request.
 * @returns the parsed body, or `undefined` when it is empty or not JSON.
 */
async function readBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(chunk as Buffer)
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch (_notJson) {
    // The stub answers a body it cannot read as a side request; the Host never sends one.
    return undefined
  }
}

/**
 * The wire a request comes on.
 * @param method - its method.
 * @param path - its path, without the query.
 * @returns the wire, or undefined for a request the stub does not answer.
 */
function wireOf(method: string | undefined, path: string): StubWire | undefined {
  if (method === 'POST' && path.endsWith('/v1/messages')) return 'messages'
  if (method === 'POST' && path.endsWith('/chat/completions')) return 'chat-completions'
  if (method === 'GET' && path.endsWith('/models')) return 'models'
  return undefined
}

/**
 * Whether a request carries the stub's key, as the wire sends it.
 * @param request - the request.
 * @param wire - its wire.
 * @param key - the key.
 * @returns whether it does.
 */
function carriesKey(request: IncomingMessage, wire: StubWire, key: string): boolean {
  if (request.headers.authorization === `Bearer ${key}`) return true
  return wire === 'messages' && request.headers['x-api-key'] === key
}

/**
 * An error answer in the wire's own shape.
 * @param response - the response.
 * @param wire - the wire, or undefined for a path the stub does not answer.
 * @param status - the HTTP status.
 * @param type - the error's type.
 * @param message - its message.
 */
function refuse(response: ServerResponse, wire: StubWire | undefined, status: number, type: string, message: string): void {
  const body = wire === 'messages' ? { type: 'error', error: { type, message } } : { error: { message, type, code: null } }
  response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
}

/**
 * Start the stub on a loopback port.
 * @param options - the port, the key and the models it lists.
 * @returns the running stub.
 */
export async function startModelStub(options: ModelStubOptions = {}): Promise<ModelStub> {
  const queue: ScriptedReply[] = []
  const keyed = new Map<string, ScriptedReply[]>()
  const keyOf = (body: unknown): string | undefined => {
    const messages: readonly unknown[] = isRecord(body) && Array.isArray(body.messages) ? body.messages : []
    const first = JSON.stringify(messages.find(message => isRecord(message) && message.role === 'user') ?? messages[0] ?? '')
    return [...keyed.keys()].find(key => first.includes(`Chat ${key}:`))
  }
  const models = options.models ?? STUB_MODELS
  const exchanges: StubExchange[] = []
  let unscripted = 0
  const answer = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const arrivedAt = Date.now()
    const path = (request.url ?? '').split('?')[0] ?? ''
    const wire = wireOf(request.method, path)
    if (wire === undefined) {
      refuse(response, undefined, 404, 'not_found_error', 'the stand-in model answers POST /v1/messages, POST /v1/chat/completions and GET /v1/models only')
      return
    }
    const authorization = request.headers.authorization !== undefined || request.headers['x-api-key'] !== undefined
    const body = wire === 'models' ? undefined : await readBody(request)
    const chat = wire === 'chat-completions'
    const stream = !chat || (isRecord(body) && body.stream === true)
    const turn = wire !== 'models' && isTurnRequest(body)
    const key = turn ? keyOf(body) : undefined
    const keyRefused = options.key !== undefined && !carriesKey(request, wire, options.key)
    const reply = keyRefused || wire === 'models' ? undefined : turn ? (key === undefined ? queue : keyed.get(key)!).shift() : { kind: 'text', chunks: [SIDE_TEXT] } as const
    const overrun = !keyRefused && turn && reply === undefined
    const exchange: StubExchange = {
      wire, path, authorization, stream, turn, overrun, arrivedAt, firstTextAt: undefined, endedAt: undefined, reply: turn ? reply : undefined,
      toolResults: toolResultsOf(body), details: chat ? chatRequestDetails(body) : requestDetails(body), ...key === undefined ? {} : { key },
    }
    exchanges.push(exchange)
    const end = (): void => { exchange.endedAt = Date.now() }
    if (keyRefused) {
      refuse(response, wire, 401, wire === 'messages' ? 'authentication_error' : 'invalid_request_error', 'the stand-in model takes one key, and this request did not carry it')
      end()
      return
    }
    if (wire === 'models') {
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ object: 'list', data: models.map(id => ({ id, object: 'model', created: 0, owned_by: 'shake' })) }))
      end()
      return
    }
    if (reply === undefined) {
      unscripted++
      refuse(response, wire, 500, 'api_error', 'the stand-in model has no reply left for this turn')
      end()
      return
    }
    const model = exchange.details.model === '' ? models[0] ?? 'shake-model' : exchange.details.model
    if (!stream) {
      if (reply.kind === 'text') exchange.firstTextAt = Date.now()
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(chatCompletion(reply, model)))
      end()
      return
    }
    response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' })
    // A Chat Completions stream's text deltas are its chunks after the role chunk, one per scripted text chunk.
    const frames = chat
      ? [...chatChunks(reply, model).map((chunk, index) => ({ text: `data: ${JSON.stringify(chunk)}\n\n`, delta: index >= 1 && reply.kind === 'text' && index <= reply.chunks.length })), { text: 'data: [DONE]\n\n', delta: false }]
      : replyEvents(reply).map(event => ({ text: sseFrame(event), delta: event.type === 'content_block_delta' }))
    for (const frame of frames) {
      if (response.destroyed) break
      if (frame.delta && exchange.firstTextAt === undefined && reply.kind === 'text') exchange.firstTextAt = Date.now()
      response.write(frame.text)
    }
    response.end()
    end()
  }
  const server = createServer((request, response) => {
    answer(request, response).catch((error: unknown) => { response.destroy(error instanceof Error ? error : new Error(String(error))) })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(options.port ?? 0, '127.0.0.1', () => { resolve() })
  })
  const { port } = server.address() as AddressInfo
  const origin = `http://127.0.0.1:${String(port)}`
  return {
    baseURL: origin,
    openAIBaseURL: `${origin}/v1`,
    port,
    exchanges,
    script(replies) { queue.push(...replies) },
    scriptFor(key, replies) { keyed.set(key, [...keyed.get(key) ?? [], ...replies]) },
    get unscripted() { return unscripted },
    close: () => new Promise<void>((resolve) => {
      server.close(() => { resolve() })
      server.closeAllConnections()
    }),
  }
}
