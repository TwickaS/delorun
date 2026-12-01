/**
 * The person's `card` channel: the two cards the studio polls for rather than receiving as a waterfall. A device's
 * pairing request (`GET /auth/devices/pending`, answered with `/auth/devices/approve` and the code the device shows,
 * or `/auth/devices/cancel`) and a stdio MCP server's start held for consent (`GET /api/delorunMcpConsent.pending`,
 * answered with `.accept` and `confirmed: true`, or `.decline`). Each request or review id is asked once.
 *
 * @module @delorun/shake/person/cards
 */
import { type Ask, type Decision, type Person } from './person.ts'

type JsonRecord = Readonly<Record<string, unknown>>

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** The routes, as `@delorun/bundle-local`'s device client and `@delorun/plugin-mcp-consent`'s wire name them. */
export const CARD_ROUTES = {
  devicesPending: '/auth/devices/pending',
  devicesApprove: '/auth/devices/approve',
  devicesCancel: '/auth/devices/cancel',
  mcpPending: '/api/delorunMcpConsent.pending',
  mcpAccept: '/api/delorunMcpConsent.accept',
  mcpDecline: '/api/delorunMcpConsent.decline',
} as const

/** One card waiting for the person, and the call that answers it. */
export interface Card {
  /** The request or review id, which the card is asked under once. */
  readonly id: string
  readonly ask: Ask
  /**
   * The call that sends a decision.
   * @param decision - the person's decision.
   * @returns the route and its body.
   */
  answer(decision: Decision): { readonly route: string; readonly body: JsonRecord }
}

/**
 * The device cards of a `GET /auth/devices/pending` answer.
 * @param value - the answer.
 * @returns one card for each pending request.
 */
export function deviceCards(value: unknown): Card[] {
  const pending = isRecord(value) && Array.isArray(value.pending) ? value.pending : []
  return pending.filter(isRecord).filter(item => typeof item.requestId === 'string').map(item => {
    const requestId = String(item.requestId)
    return {
      id: `device:${requestId}`,
      ask: { kind: 'device', text: `${String(item.label)} (${String(item.platform)}) from ${String(item.address)}` },
      answer: decision => {
        if (decision.kind === 'answer') return { route: CARD_ROUTES.devicesApprove, body: { requestId, typedCode: String(decision.value) } }
        // A device is approved only with the code it shows, which the scenario gives with answer().
        return { route: CARD_ROUTES.devicesCancel, body: { requestId } }
      },
    }
  })
}

/**
 * The MCP consent cards of a `GET /api/delorunMcpConsent.pending` answer.
 * @param value - the answer.
 * @returns one card for each pending review.
 */
export function mcpCards(value: unknown): Card[] {
  const servers = isRecord(value) && Array.isArray(value.servers) ? value.servers : []
  return servers.filter(isRecord).filter(item => typeof item.serverName === 'string' && typeof item.reviewId === 'string').map(item => {
    const serverName = String(item.serverName)
    const reviewId = String(item.reviewId)
    return {
      id: `mcp:${reviewId}`,
      ask: { kind: 'mcp-consent', text: `${serverName}: ${String(item.command)}` },
      answer: decision => decision.kind === 'deny'
        ? { route: CARD_ROUTES.mcpDecline, body: { serverName, reviewId } }
        : { route: CARD_ROUTES.mcpAccept, body: { serverName, reviewId, confirmed: true } },
    }
  })
}

/** Reads one route of the studio and posts to another. */
export interface CardTransport {
  get(route: string): Promise<unknown>
  post(route: string, body: JsonRecord): Promise<void>
}

/**
 * Read both card lists once and answer every card not asked before.
 * @param transport - the studio's routes.
 * @param person - the person.
 * @param asked - the ids already asked, which this adds to.
 */
export async function pollCards(transport: CardTransport, person: Person, asked: Set<string>): Promise<void> {
  const cards = [...deviceCards(await transport.get(CARD_ROUTES.devicesPending)), ...mcpCards(await transport.get(CARD_ROUTES.mcpPending))]
  for (const card of cards) {
    if (asked.has(card.id)) continue
    asked.add(card.id)
    const call = card.answer(person.ask(card.ask))
    await transport.post(call.route, call.body)
  }
}

/**
 * Poll a studio's cards until stopped, as the studio does while its approval window is open.
 * @param transport - the studio's routes.
 * @param person - the person.
 * @param intervalMs - the time between two reads; the studio's own is 2 s.
 * @returns a stop function, which resolves after the read under way.
 */
export function watchCards(transport: CardTransport, person: Person, intervalMs: number): () => Promise<void> {
  const asked = new Set<string>()
  let stopped = false
  const loop = (async () => {
    while (!stopped && !person.signal.aborted) {
      try {
        await pollCards(transport, person, asked)
      } catch (error) {
        person.fail(`reading the studio's cards failed: ${error instanceof Error ? error.message : String(error)}`)
      }
      await new Promise(resolve => setTimeout(resolve, intervalMs))
    }
  })()
  return async () => {
    stopped = true
    await loop
  }
}

/**
 * A transport over a signed-in studio.
 * @param origin - the studio's origin.
 * @param cookie - the `dsh-auth` cookie.
 * @returns the transport.
 */
export function studioCardTransport(origin: string, cookie: string): CardTransport {
  return {
    async get(route) {
      const response = await fetch(`${origin}${route}`, { headers: { cookie } })
      if (!response.ok) throw new Error(`GET ${route} answered HTTP ${String(response.status)}`)
      return response.json()
    },
    async post(route, body) {
      const response = await fetch(`${origin}${route}`, { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify(body) })
      if (!response.ok) throw new Error(`POST ${route} answered HTTP ${String(response.status)}: ${await response.text()}`)
    },
  }
}
