/**
 * The restart notice at the sidebar's foot: hot reload could not swap some changes, which run after Delorun restarts.
 * It names the changed modules and says how to restart; it has no restart button, because a restart is the person's
 * decision and the commands are theirs to run. It is the studio's alert card (`Alert`, banner row, info), a status
 * that takes no focus.
 * @module @delorun/bundle-local/client/RestartNotice
 */
import type { InjectFace, OwnerOf, PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
// Type-only: the 'sidebar.footer.action' SlotMap entry.
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'
import { Alert } from '@delorun/brand/alert'
import { useSyncExternalStore } from 'react'
import type { RestartNeededState } from './run-settings-api.ts'

/** How many changed modules the notice names before it counts the rest. */
export const SHOWN_MODULES = 5

/** What the notice reads. */
export interface RestartNoticeInjected {
  readonly restartNeeded: SnapshotStore<RestartNeededState | null>
}

/** The notice's props: the foot's width, the copy and what waits for a restart. */
export type RestartNoticeProps = OwnerOf<'sidebar.footer.action'> & PropsLocale<'delorunRestartNotice'> & InjectFace<RestartNoticeInjected>

/**
 * Render the notice while something waits for a restart, in the wide sidebar.
 * @param props - the foot's width, the copy and the record.
 * @returns the notice, or nothing.
 */
export function RestartNotice({ wide, restartNeeded, t }: RestartNoticeProps) {
  const state = useSyncExternalStore(listener => restartNeeded.subscribe(listener), () => restartNeeded.getSnapshot())
  if (!wide || state === null) return null
  const shown = state.modules.slice(0, SHOWN_MODULES)
  // The modules past the shown ones, and those the Host counted past its cap without naming them.
  const rest = state.modules.length - shown.length + state.omitted
  return (
    <Alert kind="info" variant="banner" data-restart-needed={state.reasons.join(' ')} title={t('title')} line={t('line')}
      extra={state.modules.length === 0
        ? <p>{t('profile')}</p>
        : <ul>
            {shown.map(module => <li key={module}><code>{module}</code></li>)}
            {rest > 0 ? <li>{t(state.omitted > 0 ? 'moreAtLeast' : 'more', { count: rest })}</li> : null}
          </ul>} />
  )
}
