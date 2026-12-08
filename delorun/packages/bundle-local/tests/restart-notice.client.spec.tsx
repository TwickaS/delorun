// @vitest-environment jsdom
/**
 * The restart notice at the sidebar's foot: it reads what the Host's route answers, shows the changed modules and the
 * two commands while something waits for a restart, and has nothing to press.
 */
import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { en, zh } from '../src/client/restart-notice-locales.ts'
import { RestartNeededStore } from '../src/client/restart-needed.ts'
import { RestartNotice, SHOWN_MODULES, type RestartNoticeProps } from '../src/client/RestartNotice.tsx'
import { RUN_ROUTES, type RestartNeededState } from '../src/client/run-settings-api.ts'

afterEach(() => { cleanup(); vi.useRealTimers() })

const waiting: RestartNeededState = { reasons: ['host-module'], modules: ['shared-lib/index.mjs'], omitted: 0 }

const notice = (state: RestartNeededState | null, wide = true, dictionary: typeof en = en) => {
  const props = { wide, restartNeeded: createSnapshotStore(state), t: makeTranslate(dictionary) } as never as RestartNoticeProps
  return render(<RestartNotice {...props} />)
}

describe('the notice', () => {
  it('names the changed modules and the commands, with nothing to press', () => {
    const { container } = notice(waiting)
    expect(screen.getByText('Restart needed')).toBeTruthy()
    expect(container.textContent).toContain('delorun stop')
    expect(container.textContent).toContain('delorun start')
    expect(screen.getByText('shared-lib/index.mjs')).toBeTruthy()
    expect(container.querySelector('[data-restart-needed="host-module"]')).not.toBeNull()
    expect(container.querySelectorAll('button')).toHaveLength(0)
  })

  it('says so in Chinese', () => {
    const { container } = notice(waiting, true, zh)
    expect(screen.getByText('需要重启')).toBeTruthy()
    expect(container.textContent).toContain('delorun stop')
    expect(container.textContent).toContain('delorun start')
  })

  it('counts the modules past the first few, and says the setup changed when no module is named', () => {
    const modules = Array.from({ length: SHOWN_MODULES + 2 }, (_, index) => `lib-${String(index)}/index.mjs`)
    const { container, unmount } = notice({ reasons: ['unmanaged-plugin'], modules, omitted: 0 })
    expect(container.querySelectorAll('li code')).toHaveLength(SHOWN_MODULES)
    expect(screen.getByText('and 2 more')).toBeTruthy()
    unmount()
    // Modules the Host counted past its cap are added, and the count becomes a lower bound.
    const capped = notice({ reasons: ['unmanaged-plugin'], modules, omitted: 30 })
    expect(screen.getByText('and at least 32 more')).toBeTruthy()
    capped.unmount()
    notice({ reasons: ['service-replaced'], modules: [], omitted: 0 })
    expect(screen.getByText(en.profile)).toBeTruthy()
  })

  it('shows nothing while nothing waits, or in the narrow sidebar', () => {
    expect(notice(null).container.textContent).toBe('')
    cleanup()
    expect(notice(waiting, false).container.textContent).toBe('')
  })
})

describe('the store', () => {
  const settle = (): Promise<void> => act(async () => { await vi.advanceTimersByTimeAsync(0) })

  it('reads the route at start, on a reset and on its interval, and reads a refusal as nothing waiting', async () => {
    vi.useFakeTimers()
    const answers: unknown[] = [{ restartNeeded: null }, { restartNeeded: waiting }, { error: 'FORBIDDEN', message: 'no' }]
    const urls: string[] = []
    const fetch = vi.fn((url: string) => {
      urls.push(url)
      const body = answers.shift()
      return Promise.resolve(new Response(JSON.stringify(body), { status: body !== null && typeof body === 'object' && 'error' in body ? 403 : 200 }))
    })
    const store = new RestartNeededStore(fetch)
    let reset = (): void => {}
    const stop = store.start((listener) => { reset = listener; return () => { reset = () => {} } })
    await settle()
    expect(store.answered.getSnapshot()).toBeNull()
    reset()
    await settle()
    expect(store.answered.getSnapshot()).toEqual(waiting)
    await vi.advanceTimersByTimeAsync(15_000)
    await settle()
    expect(store.answered.getSnapshot()).toBeNull()
    expect(urls.every(url => url === RUN_ROUTES.restartNeeded)).toBe(true)
    stop()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(fetch).toHaveBeenCalledTimes(3)
  })
})
