import { memo } from 'react'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { AgentSeatsLocaleKey } from './locales.ts'
import type { SeatNoticeData } from './seat-notice.ts'
import css from './Seat.module.css'

/** The row's props: the Chat node and the plugin's copy. */
export type SeatNoticeProps = PropsRuntime<'conversation.chat.node', 'agent-seat-notice'> & PropsLocale<'delorunAgentSeats'>

/** The copy and the values one notice is worded with. */
interface Worded {
  readonly key: AgentSeatsLocaleKey
  readonly needs: readonly string[]
}

/** The reasons a refused question gives, by the value the Host recorded. */
const REFUSALS: Readonly<Record<string, AgentSeatsLocaleKey>> = {
  'no-relay': 'notice.question-refused.no-relay',
  'not-a-seat': 'notice.question-refused.not-a-seat',
  'no-approval': 'notice.question-refused.no-approval',
}

/**
 * The copy a notice is worded with in the person's language.
 * @param data - the notice.
 * @returns the key and the values it needs, or undefined when only the English text can show it.
 */
function wordingOf(data: SeatNoticeData): Worded | undefined {
  const { params } = data
  switch (data.kind) {
    case 'unresumable': return { key: 'notice.unresumable', needs: ['agent'] }
    case 'unrecorded-work': return { key: 'notice.unrecorded-work', needs: ['agent'] }
    case 'model-chosen': return { key: 'notice.model-chosen', needs: ['model'] }
    case 'question-refused': {
      const key = params.why === undefined ? undefined : REFUSALS[params.why]
      return key === undefined ? undefined : { key, needs: ['tool'] }
    }
    case 'program-failed': {
      if (params.stage !== 'start' && params.stage !== 'turn') return undefined
      const ended = params.signal !== undefined ? 'signal' : params.code === undefined ? undefined : 'code'
      const key: AgentSeatsLocaleKey = ended === undefined ? `notice.program-failed.${params.stage}` : `notice.program-failed.${params.stage}.${ended}`
      return { key, needs: ended === undefined ? ['agent'] : ['agent', ended] }
    }
    case undefined: return undefined
  }
}

/**
 * The sentence a notice row shows: its copy in the person's language when every value it needs was recorded, otherwise
 * the English sentence the notice was written with.
 * @param data - the notice.
 * @param t - the plugin's copy.
 * @returns the sentence.
 */
export function noticeLine(data: SeatNoticeData, t: SeatNoticeProps['t']): string {
  const worded = wordingOf(data)
  if (worded === undefined || worded.needs.some(name => data.params[name] === undefined)) return data.text
  return t(worded.key, data.params)
}

/**
 * One notice in a live agent's chat. Its values may come from the program (a tool's name, a failure), so the sentence
 * is a text node: never markdown or HTML.
 */
export const SeatNotice = memo(function SeatNotice({ node, t }: SeatNoticeProps) {
  return <div className={css.notice} role="status" data-seat-notice={node.data.kind ?? 'other'}>{noticeLine(node.data, t)}</div>
})
