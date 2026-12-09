/**
 * The Conversation Definition of a live agent's notices: one Chat node for each `external-agent/notice` event in the
 * seat child's log, so the notice shows in the agent's transcript and again after a reload (#39).
 *
 * @module @delorun/plugin-agent-seats/client/seat-notice
 */
import type { ConversationMatchHandler, ConversationNodeDefinition } from '@deepseek-ai/dsh-client-ui-conversation/client'

/** The Chat node kind and slot key of a notice row. */
export const SEAT_NOTICE_KIND = 'agent-seat-notice'

/** The log event a notice is. */
const NOTICE_EVENT = 'external-agent/notice'

/** The notice kinds the row words, the Host's `SeatNoticeKind` (a spec holds them equal); any other kind shows its English text. */
export const SEAT_NOTICE_KINDS = ['unrecorded-work', 'unresumable', 'model-chosen', 'question-refused', 'program-failed'] as const

/** A notice kind the row words. */
export type SeatNoticeKind = typeof SEAT_NOTICE_KINDS[number]

/**
 * @param value - a kind read from the log.
 * @returns whether the row words it.
 */
function isKnownKind(value: unknown): value is SeatNoticeKind {
  return SEAT_NOTICE_KINDS.some(kind => kind === value)
}

/** What a notice row shows. */
export interface SeatNoticeData {
  /** What happened; `undefined` for a kind this studio does not know. */
  readonly kind: SeatNoticeKind | undefined
  /** The English sentence the notice was written with. */
  readonly text: string
  /** The values the row words it with; empty when the notice recorded none. */
  readonly params: Readonly<Record<string, string>>
}

declare module '@deepseek-ai/dsh-client-ui-chat/client' {
  interface ChatNodeDataMap {
    /** A notice in a live agent's chat. */
    'agent-seat-notice': SeatNoticeData
  }
}

/** The state one notice holds. */
interface NoticeState extends SeatNoticeData {
  readonly seq: number
}

/** One event a Conversation Definition matches: a session event or a live assistant chunk. */
type MatchedEvent = Parameters<ConversationMatchHandler>[0]

/**
 * A field of a value read from the log.
 * @param value - the value.
 * @param key - the field.
 * @returns the field, or undefined when the value is not an object.
 */
function field(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined
}

/**
 * A notice event's data as the row reads it: the log is read again after a reload, and a notice written by another
 * version may lack a field, so only what reads as the record's own types is kept.
 * @param event - one event the Conversation matches; the notice event is the Host's own, which this client's event
 *   types do not name.
 * @returns the data, or undefined for any other event or one without its text.
 */
export function noticeOf(event: MatchedEvent): SeatNoticeData | undefined {
  const type: string = event.type
  if (type !== NOTICE_EVENT) return undefined
  const data = field(event, 'data')
  const text = field(data, 'text')
  if (typeof text !== 'string') return undefined
  const kind = field(data, 'kind')
  const given = field(data, 'params')
  const params = typeof given === 'object' && given !== null
    ? Object.fromEntries(Object.entries(given).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
    : {}
  return { kind: isKnownKind(kind) ? kind : undefined, text, params }
}

/** A notice row at the notice's position in the agent's transcript. */
export const seatNoticeDefinition: ConversationNodeDefinition<NoticeState> = {
  kind: 'agent-seat-notice',
  target: 'chat',
  match: event => noticeOf(event) === undefined || typeof field(event, 'seq') !== 'number' ? null : { id: String(field(event, 'seq')), role: 'start' },
  start: (_context, match) => {
    const notice = noticeOf(match.event)
    const seq = field(match.event, 'seq')
    if (notice === undefined || typeof seq !== 'number') throw new Error('agent-seat-notice start requires an external-agent/notice event')
    return { ...notice, seq }
  },
  update: context => context.state,
  buildViewNode: (context) => {
    if (context.state === undefined) return null
    const { kind, text, params } = context.state
    return {
      key: context.key,
      kind: SEAT_NOTICE_KIND,
      id: context.id,
      target: 'chat',
      anchorSeq: context.state.seq,
      location: context.start?.location ?? { kind: 'unresolved' },
      visibility: 'visible',
      groupTree: 'turn',
      data: { kind, text, params },
    }
  },
}
