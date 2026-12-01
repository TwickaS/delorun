/**
 * The restart notice, data half: what the Host's `restartNeeded` route answers, read when the studio starts, on each
 * new connection generation, when the window regains focus or becomes visible, and every {@link REFRESH_SECONDS}
 * seconds. A refusal, a failed request and an unreadable answer all read as nothing waiting.
 * @module @delorun/bundle-local/client/restart-needed
 */
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { HostFetch } from './host-api.ts'
import { readRestartNeeded, type RestartNeededState } from './run-settings-api.ts'

/** Seconds between reads while the page is open: the route answers from memory, so a read costs little. */
export const REFRESH_SECONDS = 15

/** What the Host last answered: the reasons and changed modules, or null while nothing waits for a restart. */
export class RestartNeededStore {
  /** The last answer. */
  readonly answered = createSnapshotStore<RestartNeededState | null>(null)
  /** Numbers each read, so only the latest read's answer is kept. */
  #reads = 0
  /** Reads the route. */
  private readonly fetch: HostFetch

  /** @param fetch - the request function. */
  constructor(fetch: HostFetch) {
    this.fetch = fetch
  }

  /**
   * Read now, then on each reset, focus, return to visibility and interval until the disposer runs.
   * @param onReset - subscribes to new connection generations.
   * @returns the disposer that stops reading and drops every listener and timer.
   */
  start(onReset: (listener: () => void) => () => void): () => void {
    let stopped = false
    const refresh = (): void => {
      const number = ++this.#reads
      // A refusal, an unreachable Host (during a restart, say) and an unreadable answer all read as nothing waiting.
      void readRestartNeeded(this.fetch).catch(() => null).then((state) => {
        if (!stopped && number === this.#reads) this.answered.set(state)
      })
    }
    const visible = (): void => { if (document.visibilityState === 'visible') refresh() }
    refresh()
    const timer = setInterval(refresh, REFRESH_SECONDS * 1000)
    const stopReset = onReset(refresh)
    window.addEventListener('focus', refresh)
    document.addEventListener('visibilitychange', visible)
    return () => {
      stopped = true
      stopReset()
      clearInterval(timer)
      window.removeEventListener('focus', refresh)
      document.removeEventListener('visibilitychange', visible)
    }
  }
}
