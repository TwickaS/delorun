/**
 * The restart card at the top of the Changes section, from the state's `restart`. While changes to Delorun itself wait
 * for a restart, it names how many files and offers Restart now, whose dialog says what a restart interrupts; without a
 * home process to restart (Delorun not started by `delorun start`) it says they run at the next start. While Delorun
 * restarts, it says whether it waits for running chats, naming each with what it waits for, with Cancel restart, or is
 * starting, when this page reconnects by itself. Once a restart that pauses chats is overdue, it offers Keep waiting and
 * Stop those chats. After a failed restart Delorun keeps running as before; the card says why, names the change left
 * out with Undo, and offers Try again where waiting chats or a stop that failed ended it.
 */
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import { Alert } from '@delorun/brand/alert'
import type { ChangesStateView, HarnessEntryView, RestartStateView } from '../wire.ts'
import css from './ChangesSection.module.css'
import type { RestartChoice } from './controller.ts'
import { controlUse, pluralKey, type T } from './parts.tsx'

/** Props of {@link RestartCard}. */
export interface RestartCardProps {
  readonly state: ChangesStateView
  /** True from this page's Restart until a state read shows no restart under way. */
  readonly restarting: boolean
  readonly t: T
  readonly busy: boolean
  /** Open the restart dialog, with the chats a restart waits for now, or undefined when the state does not say. */
  readonly onRestart: (runningChats: number | undefined) => void
  readonly onCancel: () => void
  /** Keep waiting for chats to pause, once the restart is overdue. */
  readonly onKeepWaiting: () => void
  /** Stop what an overdue restart still waits for. */
  readonly onStopUnpaused: () => void
  /** Ask to undo the change a failed restart left out. */
  readonly onUndo: (entry: HarnessEntryView) => void
}

/**
 * Render the card.
 * @param props - the state, whether this page asked a restart, whether an action runs, and the actions.
 * @returns the card, or nothing when no restart is needed, under way or failed.
 */
export function RestartCard(props: RestartCardProps) {
  const { state, restarting, t, busy } = props
  const restart = state.restart
  const use = controlUse(state, 'restart', t)
  if (restart?.kind === 'restarting' || (restarting && restart?.kind !== 'failed')) {
    const waiting = restart?.kind === 'restarting' && restart.phase === 'waiting' && restart.runningChats > 0 ? restart : undefined
    if (waiting === undefined) return <Alert kind="progress" role="status" data-restart="restarting" title={t('restart.restarting')} line={t('restart.starting')} />
    const disabled = busy || use.disabled
    const cancel = { label: t('restart.cancel'), disabled, title: use.title, onClick: props.onCancel }
    const waits = <RestartWaits restart={waiting} t={t} />
    if (waiting.overdue === true) {
      return <Alert kind="warning" role="alert" data-restart="overdue" title={t('restart.overdue')} line={t('restart.overdueLine')}
        extra={<>{waits}<Button variant="outline" size="sm" disabled={disabled} title={use.title} onClick={props.onCancel}>{cancel.label}</Button></>}
        primary={{ label: t('restart.keepWaiting'), disabled, title: use.title, onClick: props.onKeepWaiting }}
        secondary={{ label: t('restart.stopUnpaused'), disabled, title: use.title, onClick: props.onStopUnpaused }} />
    }
    const chats = (waiting.chats?.length ?? 0) + (waiting.moreChats ?? 0)
    const pausing = waiting.chats?.some(chat => chat.state !== 'running') === true
    return <Alert kind="progress" role="status" data-restart="restarting" title={t('restart.restarting')}
      line={pausing ? t(pluralKey('restart.pausing', chats), { n: chats }) : t(pluralKey('restart.waiting', waiting.runningChats), { n: waiting.runningChats })}
      extra={waits} secondary={cancel} />
  }
  switch (restart?.kind) {
    case undefined: return null
    case 'failed': {
      const undo = controlUse(state, 'harness-undo', t)
      const leftOut = restart.leftOut === undefined ? undefined : state.harness.find(entry => entry.id === restart.leftOut?.id)
      const undoTarget = leftOut?.undoable === true ? leftOut : undefined
      const again = restart.reason === 'health' ? undefined : { label: t('restart.again'), disabled: busy || use.disabled, title: use.title, onClick: () => { props.onRestart(undefined) } }
      const undoOffer = undoTarget === undefined ? undefined : { label: t('restart.failed.undo'), disabled: busy || undo.disabled, title: undo.title, onClick: () => { props.onUndo(undoTarget) } }
      return <Alert kind="error" role="alert" data-restart="failed" data-restart-reason={restart.reason} title={t(`restart.failed.${restart.reason}`)}
        line={<>
          {t('restart.failed.kept', { failure: restart.failure })}
          {restart.leftOut === undefined ? null : <span className={css.restartExtra}>{t('restart.failed.leftOut', { file: restart.leftOut.file })}</span>}
        </>}
        primary={again ?? undoOffer} secondary={again === undefined ? undefined : undoOffer} />
    }
    case 'needed': return <Alert kind="info" role="note" data-restart="needed" title={t(pluralKey('restart.needed', restart.changes), { n: restart.changes })}
      line={restart.available ? t('restart.body') : t('restart.unavailable')}
      primary={restart.available ? { label: t('restart.now'), disabled: busy || use.disabled, title: use.title, onClick: () => { props.onRestart(restart.runningChats) } } : undefined} />
  }
}

/**
 * The chats a restart waits for, each with what it waits for, and the helpers and background jobs.
 * @param props - the restart under way.
 * @returns the list, or nothing when the state names none.
 */
function RestartWaits({ restart, t }: { readonly restart: Extract<RestartStateView, { kind: 'restarting' }>, readonly t: T }) {
  const chats = restart.chats ?? []
  const more = restart.moreChats ?? 0
  const others = restart.others ?? 0
  if (chats.length === 0 && more === 0 && others === 0) return null
  return <ul className={css.restartChats} data-restart-chats="">
    {chats.map(chat => <li key={chat.id} data-restart-chat={chat.state}>
      <span className={css.restartChatTitle}>{chat.title ?? t('restart.chat.untitled')}</span>
      <span className={css.restartChatState}>{t(`restart.chat.${chat.state}`)}</span>
    </li>)}
    {more === 0 ? null : <li data-restart-more="">{t(pluralKey('restart.moreChats', more), { n: more })}</li>}
    {others === 0 ? null : <li data-restart-others="">{t(pluralKey('restart.others', others), { n: others })}</li>}
  </ul>
}

/**
 * The confirmation before a restart: what it does, and the running chats it pauses or stops.
 * @param props - how many chats run (undefined when the state does not say), whether an action runs, and the answers.
 * @returns the dialog.
 */
export function RestartDialog({ runningChats, t, busy, onClose, onRestart }: {
  readonly runningChats: number | undefined
  readonly t: T
  readonly busy: boolean
  readonly onClose: () => void
  readonly onRestart: (choice: RestartChoice) => void
}) {
  // Pausing is the default: a chat that starts before the restart begins is paused too, never cut off.
  return <Modal open onClose={onClose} title={t('restart.title')} closeLabel={t('confirm.close')} className={String(css.restartDialog)}
    footer={<>
      <Button variant="outline" data-modal-autofocus onClick={onClose}>{t('confirm.cancel')}</Button>
      {runningChats === 0 ? null : <Button variant="outline" className={css.danger} disabled={busy} onClick={() => { onRestart('stop') }}>{t('restart.stopChats')}</Button>}
      <Button variant="primary" disabled={busy} onClick={() => { onRestart('pause') }}>{t(runningChats === 0 ? 'restart.confirm' : 'restart.pause')}</Button>
    </>}>
    <p className={css.confirmText}>{t('restart.dialogBody')}</p>
    <p className={css.confirmText}>{runningChats === undefined ? t('restart.chats.unknown') : runningChats === 0 ? t('restart.chats.none') : t(pluralKey('restart.chats', runningChats), { n: runningChats })}</p>
  </Modal>
}
