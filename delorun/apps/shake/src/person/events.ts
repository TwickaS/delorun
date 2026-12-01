/**
 * The person's `events` channel: the studio's `$events` stream on the Gateway's mux, which delivers every pending
 * `approval/request` and `user-questions/request` waterfall to a connected client, and the `$events/result` call that
 * answers one. These two are the only waterfalls the Gateway forwards (`API_REMOTE_FORWARDED_EVENTS`); any other
 * waterfall fails the scenario, since the counter would not know what it asks.
 *
 * The pump ({@link pumpEvents}) takes its frames and its answer call as arguments, so its spec runs without a studio;
 * {@link openPersonEvents} connects it to a real one.
 *
 * @module @delorun/shake/person/events
 */
import { randomUUID } from 'node:crypto'
import { type Ask, type Decision, type Person } from './person.ts'

type JsonRecord = Readonly<Record<string, unknown>>

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** The Gateway's forwarded-event stream and its answer call, as `@deepseek-ai/dsh-api-gateway`'s stream protocol names them. */
export const EVENTS_ENDPOINT = '$events'
export const EVENTS_RESULT_ENDPOINT = '$events/result'

/** The approval service's answers, as `@deepseek-ai/dsh-user-approval` names them. */
export const APPROVAL_ALLOWED = 'allowed-once'
export const APPROVAL_REJECTED = 'rejected'

/** One item of the `$events` stream. */
export type EventsFrame =
  | { readonly type: 'ready'; readonly clientId: string }
  | { readonly type: 'emit'; readonly event: string }
  | { readonly type: 'waterfall'; readonly event: string; readonly eventId: string; readonly request: JsonRecord }
  | { readonly type: 'cancel'; readonly eventId: string }

/**
 * Read one item of the `$events` stream.
 * @param value - the item's value.
 * @returns the frame.
 * @throws {Error} when it is none of the stream's four frames.
 */
export function parseEventsFrame(value: unknown): EventsFrame {
  if (isRecord(value)) {
    if (value.type === 'ready' && typeof value.clientId === 'string') return { type: 'ready', clientId: value.clientId }
    if (value.type === 'emit' && typeof value.event === 'string') return { type: 'emit', event: value.event }
    if (value.type === 'waterfall' && typeof value.event === 'string' && typeof value.eventId === 'string' && isRecord(value.request)) {
      return { type: 'waterfall', event: value.event, eventId: value.eventId, request: value.request }
    }
    if (value.type === 'cancel' && typeof value.eventId === 'string') return { type: 'cancel', eventId: value.eventId }
  }
  throw new Error(`the $events stream sent an item that is not one of its frames: ${JSON.stringify(value).slice(0, 200)}`)
}

/**
 * The ask a waterfall carries.
 * @param event - the waterfall's event.
 * @param request - its request.
 * @returns the ask: an approval's tool and the reason it shows, or a question's text; undefined for any other event.
 */
export function askOfWaterfall(event: string, request: JsonRecord): Ask | undefined {
  if (event === 'approval/request') {
    const reason = typeof request.displayReason === 'string' ? request.displayReason : typeof request.reason === 'string' ? request.reason : ''
    const tool = typeof request.toolName === 'string' ? request.toolName : '?'
    return { kind: 'approval', text: `${tool}: ${reason}`, tool }
  }
  if (event === 'user-questions/request') {
    const questions = Array.isArray(request.questions) ? request.questions : []
    return { kind: 'question', text: questions.map(item => isRecord(item) && typeof item.question === 'string' ? item.question : '?').join('\n') }
  }
  return undefined
}

/** A waterfall's outcome, as `$events/result` carries it. */
export type EventsOutcome =
  | { readonly kind: 'result'; readonly value: unknown }
  | { readonly kind: 'rejected'; readonly error: { readonly name: string; readonly message: string } }

/**
 * The outcome that sends the person's decision.
 * @param event - the waterfall's event.
 * @param decision - the decision.
 * @returns the outcome: an approval's `allowed-once` or `rejected`, a question's answers, or a refusal.
 */
export function outcomeOf(event: string, decision: Decision): EventsOutcome {
  if (decision.kind === 'answer') return { kind: 'result', value: decision.value }
  if (event === 'approval/request') return { kind: 'result', value: decision.kind === 'allow' ? APPROVAL_ALLOWED : APPROVAL_REJECTED }
  if (decision.kind === 'deny') return { kind: 'rejected', error: { name: 'Error', message: 'the person declined to answer' } }
  // A question takes answers, not a yes; the expectation must give them with answer().
  return { kind: 'rejected', error: { name: 'Error', message: `allow() does not answer ${event}; the scenario gives the answers with answer()` } }
}

/** One answer to send through `$events/result`. */
export interface EventsResult {
  readonly clientId: string
  readonly eventId: string
  readonly outcome: EventsOutcome
}

/**
 * Pump the `$events` stream into the person: each waterfall is asked, counted, and answered with the person's decision.
 * A waterfall of another event fails the scenario and is refused.
 * @param frames - the stream's item values, the `ready` frame first.
 * @param send - sends one answer.
 * @param person - the person.
 * @param closing - whether the person is closing the stream; one that ends otherwise fails the person, since nobody
 *   answers once it is gone. Always true by default.
 * @returns when the stream ends; it rejects when the stream does not open with `ready` or sends another item.
 */
export async function pumpEvents(frames: AsyncIterable<unknown>, send: (result: EventsResult) => Promise<void>, person: Person, closing: () => boolean = () => true): Promise<void> {
  let clientId: string | undefined
  const answers: Promise<void>[] = []
  for await (const value of frames) {
    const frame = parseEventsFrame(value)
    if (clientId === undefined) {
      if (frame.type !== 'ready') throw new Error(`the $events stream opened with ${frame.type}, not ready`)
      clientId = frame.clientId
      continue
    }
    if (frame.type !== 'waterfall') continue
    const ask = askOfWaterfall(frame.event, frame.request)
    let outcome: EventsOutcome
    if (ask === undefined) {
      person.fail(`a waterfall the counter does not read: ${frame.event} ${JSON.stringify(frame.request).slice(0, 200)}`)
      outcome = { kind: 'rejected', error: { name: 'Error', message: `the shake test does not answer ${frame.event}` } }
    } else outcome = outcomeOf(frame.event, person.ask(ask))
    answers.push(send({ clientId, eventId: frame.eventId, outcome }).catch((error: unknown) => {
      person.fail(`answering ${frame.event} failed: ${error instanceof Error ? error.message : String(error)}`)
    }))
  }
  await Promise.all(answers)
  if (!closing()) person.fail('the $events stream ended while the scenario ran')
}

/** The longest the stream may take to open, and an answer to be accepted. */
export const EVENTS_TIMEOUT_MS = 30_000

/** The person's connection to one studio's `$events` stream. */
export interface PersonEvents {
  /** Settles when the stream closes; the person is failed if it closed with an error or before {@link PersonEvents.close}. */
  readonly done: Promise<void>
  /** Close the WebSocket. */
  close(): void
}

/**
 * Connect the person to a studio's `$events` stream, on its own mux WebSocket.
 * @param origin - the studio's origin.
 * @param cookie - the signed-in `dsh-auth` cookie.
 * @param person - the person.
 * @returns the connection, once the stream is ready.
 */
export async function openPersonEvents(origin: string, cookie: string, person: Person): Promise<PersonEvents> {
  // Node's WebSocket takes a `headers` init that the DOM typing of this program's library does not declare.
  const socket: WebSocket = Reflect.construct(WebSocket, [`${origin.replace(/^http/u, 'ws')}/api/remote.mux`, { headers: { cookie } }])
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener('open', () => { resolve() }, { once: true })
    socket.addEventListener('error', () => { reject(new Error('the studio refused the mux WebSocket')) }, { once: true })
  })
  const streamId = randomUUID()
  const queue: unknown[] = []
  let wake: (() => void) | undefined
  let ended: Error | null | undefined
  let opened!: () => void
  const ready = new Promise<void>(resolve => { opened = resolve })
  const stop = (error: Error | null): void => {
    ended ??= error
    wake?.()
  }
  socket.addEventListener('message', (message: MessageEvent<string>) => {
    const frame: unknown = JSON.parse(message.data)
    if (!isRecord(frame) || frame.streamId !== streamId) return
    if (frame.type === 'item') {
      if (isRecord(frame.value) && frame.value.type === 'ready') opened()
      queue.push(frame.value)
      wake?.()
    } else if (frame.type === 'end') stop(null)
    else if (frame.type === 'error') stop(new Error(`the $events stream failed: ${JSON.stringify(frame.error)}`))
  })
  socket.addEventListener('close', () => { stop(null) })
  async function* frames(): AsyncGenerator<unknown> {
    for (;;) {
      if (queue.length > 0) {
        yield queue.shift()
        continue
      }
      if (ended !== undefined) {
        if (ended !== null) throw ended
        return
      }
      await new Promise<void>(resolve => { wake = resolve })
      wake = undefined
    }
  }
  const send = async (result: EventsResult): Promise<void> => {
    const rpcId = randomUUID()
    const body = { type: 'client-request', rpcId, method: EVENTS_RESULT_ENDPOINT, payload: { args: result } }
    const response = await fetch(`${origin}/api/${EVENTS_RESULT_ENDPOINT}`, { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify(body), signal: AbortSignal.timeout(EVENTS_TIMEOUT_MS) })
    const answer: unknown = response.ok ? await response.json() : undefined
    if (!isRecord(answer) || answer.rpcId !== rpcId || !isRecord(answer.result) || answer.result.ok !== true) throw new Error(`${EVENTS_RESULT_ENDPOINT} refused the answer: HTTP ${String(response.status)} ${JSON.stringify(answer)}`)
  }
  socket.send(JSON.stringify({ type: 'open', streamId, endpoint: EVENTS_ENDPOINT, payload: { args: {} } }))
  let closing = false
  const done = pumpEvents(frames(), send, person, () => closing).catch((error: unknown) => {
    person.fail(error instanceof Error ? error.message : String(error))
  })
  let timer: NodeJS.Timeout | undefined
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => { reject(new Error(`the $events stream did not open within ${String(EVENTS_TIMEOUT_MS)} ms`)) }, EVENTS_TIMEOUT_MS) })
  try {
    await Promise.race([ready, done, late])
  } catch (error) {
    closing = true
    socket.close()
    throw error
  } finally {
    clearTimeout(timer)
  }
  return { done, close: () => { closing = true; socket.close() } }
}
