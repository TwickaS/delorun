import { memo } from 'react'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { RESTART_CONTINUED_KIND } from './restart-continued.ts'
import css from './FullAccessStartNotice.module.css'

/** The line's props: the Chat node and its dictionary. */
export type RestartContinuedNoticeProps = PropsRuntime<'conversation.chat.node', typeof RESTART_CONTINUED_KIND> & PropsLocale<'delorunRestartContinued'>

/** One quiet line between a turn's steps before Delorun restarted and the steps the new Host ran. */
export const RestartContinuedNotice = memo(function RestartContinuedNotice({ node, t }: RestartContinuedNoticeProps) {
  return <div className={css.row} role="note" data-restart-continued={`${String(node.data.turn)}.${String(node.data.step)}`}>{t('line')}</div>
})
