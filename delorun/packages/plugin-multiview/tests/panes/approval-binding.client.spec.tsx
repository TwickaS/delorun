// @vitest-environment jsdom
/**
 * The chat an approval card in a pane answers for comes from the pane's own chat reference, through the real slot kit. The real layer
 * renders the real pane body in each pinned pane, through the production slot renderer of the client test runtime. The pane body
 * instantiates `conversation.content`, whose stand-in draws the real `conversation.approval.card` factory. The card's
 * `conversation.approval.action` entry, which is where Face ID's grant step sits, records the chat id the slot kit gives it. Nothing
 * in this spec hands a chat id to the pane body, the card or the action: each comes from the session scope the layer opened.
 */
import { SlotTestRuntime, makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { SessionReference } from '@deepseek-ai/dsh-api-session-controller/client'
import { ApprovalCard } from '@deepseek-ai/dsh-client-ui-approval/src/client/ApprovalCard.tsx'
import { en as approvalEn } from '@deepseek-ai/dsh-client-ui-approval/src/client/locales.ts'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { cleanup, fireEvent, waitFor, within } from '@testing-library/react'
import { useEffect, useSyncExternalStore } from 'react'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { PaneBody } from '../../src/panes/PaneBody.tsx'
import { MultiviewLayer, type LayerProps } from '../../src/panel/Layer.tsx'
import { layoutsEn } from '../../src/layout/index.ts'
import { createLayerRegistry } from '../../src/panel/keys.ts'
import { createPhoneDots } from '../../src/panel/dots.tsx'
import { en } from '../../src/panes/locales.ts'
import { A, B, CHAT, makeStore } from '../entry/fixtures.ts'
import { listOf } from '../entry/harness.tsx'
import { fakeViewport } from '../phone/helpers.tsx'

let viewport: ReturnType<typeof fakeViewport>
beforeEach(() => {
  viewport = fakeViewport(1440)
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 1400 })
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 900 })
})
afterEach(() => {
  cleanup()
  viewport.restore()
  Reflect.deleteProperty(HTMLElement.prototype, 'clientWidth')
  Reflect.deleteProperty(HTMLElement.prototype, 'clientHeight')
})

/** What the grant step saw when it was asked to confirm an Allow: the chat the slot kit gave it, and the card's call. */
interface Seen { readonly sessionId: string | undefined; readonly callId: string | undefined }

/**
 * Mount the real layer, pane body and card over the production slot renderer.
 * @returns the grant steps' records, each chat's Allow handler and the element of each card.
 */
async function mountPanes() {
  const runtime = await SlotTestRuntime.create()
  onTestFinished(() => runtime.dispose())
  for (const id of [CHAT, A, B]) await runtime.sessions.add({ id })
  const mainReference: SessionReference = runtime.sessions.retainFor(runtime.ctx, CHAT)
  const seen: Seen[] = []
  const allowed = new Map([CHAT, A, B].map(id => [id, vi.fn(() => Promise.resolve())]))

  const made = makeStore()
  for (const pin of [A, B]) made.store.pin(CHAT, pin)
  made.store.open(CHAT)
  const list = createSnapshotStore(listOf({ main: CHAT, catalogs: { [CHAT]: [A, B] } }))
  const statuses = createSnapshotStore(new Map([A, B].map(id => [id, { pendingInteraction: { kind: 'approval' } }])))

  await runtime.root.declare({
    'multiview.pane.header': { kind: 'single', scope: 'session' },
    'multiview.pane.body': { kind: 'single', scope: 'session' },
  }, (root) => {
    const props = {
      sessionId: CHAT,
      // The main view's content, as the main chat's own scope draws it.
      children: <root.SessionProvider session={mainReference}>{root.renderFactorySlot('conversation.content', { variant: 'embedded', phase: 'active', hero: false } as never)}</root.SessionProvider>,
      useSessions: <S,>(select: (state: ReturnType<typeof list.getSnapshot>) => S): S => useSyncExternalStore(list.subscribe, () => select(list.getSnapshot())),
      useSessionStatus: <S,>(select: (state: ReturnType<typeof statuses.getSnapshot>) => S): S => useSyncExternalStore(statuses.subscribe, () => select(statuses.getSnapshot())),
      SessionProvider: root.SessionProvider,
      renderSlot: root.renderSlot,
      multiview: made.store, sessions: runtime.sessions, openFull: vi.fn(), clock: String, dots: createPhoneDots(), t: makeTranslate(en),
      layoutsT: makeTranslate(layoutsEn), layers: createLayerRegistry(),
    }
    return <MultiviewLayer {...(props as never as LayerProps)} />
  })
  // The conversation hook the pane body reads, as the conversation plugin provides it for every bound chat.
  const idle = createSnapshotStore({ activeTargets: new Set<string>() })
  await runtime.mount({ inject: ['slots', 'uiSession'], apply(ctx) {
    ctx.uiSession.provide({ hooks: ['conversation'], resolve: () => ({ hooks: { conversation: idle } }) } as never)
    ctx.slots.register({ name: 'multiview.pane.body' }, PaneBody)
    ctx.slots.registerFactory({
      name: 'conversation.approval.card', scope: 'session',
      children: {
        'conversation.approval.detail': { kind: 'single', scope: 'session' },
        'conversation.approval.action': { kind: 'list', scope: 'session' },
        'conversation.approval.choice': { kind: 'list', scope: 'session' },
      },
    } as never, ApprovalCard as never)
    // The stand-in for the shared content: the chat's composer chain would elect the card; here the content draws it at once, for a
    // call it names after the chat the slot kit scoped it to. The answer goes to that chat's handler.
    ctx.slots.registerFactory({ name: 'conversation.content', scope: 'session-maybe', children: {}, slots: { views: { scope: 'session' }, widthControls: { scope: 'root' } } } as never, ((props: {
      readonly sessionId: string | undefined
      readonly renderFactorySlot: (key: string, input: object) => unknown
    }) => props.renderFactorySlot('conversation.approval.card', {
      requestKey: `request-${props.sessionId}`, title: `Run in ${props.sessionId}`, grants: 'external-agent', callId: `call-${props.sessionId}`,
      toolName: 'claude-code', canAnswer: () => true, onAllow: allowed.get(props.sessionId as never), onReject: () => Promise.resolve(),
      t: makeTranslate(approvalEn),
    })) as never)
    // The grant step, as Face ID's: it gates the card's Allow and reads the chat from the slot kit's own `sessionId`.
    ctx.slots.inject('conversation.approval.action', () => ctx.slots.register({ name: 'conversation.approval.action', id: 'grant-step' }, ((props: {
      readonly sessionId: string | undefined
      readonly callId: string | undefined
      readonly gateAllow: (next: (() => Promise<boolean>) | null) => void
    }) => {
      const { sessionId, callId, gateAllow } = props
      useEffect(() => {
        gateAllow(() => { seen.push({ sessionId, callId }); return Promise.resolve(true) })
        return () => { gateAllow(null) }
      }, [sessionId, callId, gateAllow])
      return null
    }) as never))
  } })

  runtime.renderRoot()
  // A pane is found by the layout's own identity for it (`data-pane`), never by what its card says.
  const cardOf = async (chat: string): Promise<HTMLElement> => {
    let pane: HTMLElement | null = null
    await waitFor(() => {
      pane = document.querySelector<HTMLElement>(`[data-pane="${chat}"]`)
      expect(pane?.querySelector('[data-pane-body] button')).toBeTruthy()
    })
    return pane!
  }
  return { seen, allowed, cardOf }
}

describe('a pane\'s approval card, through the real slot kit', () => {
  it('answers for the pinned pane\'s own chat: the grant step is scoped to that chat and the answer goes to it', async () => {
    const { seen, allowed, cardOf } = await mountPanes()
    for (const chat of [A, B]) {
      fireEvent.click(within(await cardOf(chat)).getByRole('button', { name: 'Allow once' }))
      await waitFor(() => { expect(allowed.get(chat)).toHaveBeenCalledTimes(1) })
    }
    expect(seen).toEqual([{ sessionId: A, callId: `call-${A}` }, { sessionId: B, callId: `call-${B}` }])
    for (const chat of [A, B]) expect(document.querySelector(`[data-pane="${chat}"]`)!.textContent).toContain(`Run in ${chat}`)
    expect(allowed.get(CHAT)).not.toHaveBeenCalled()
  })

  it('answers for the main chat in the main chat\'s pane, and for no pinned chat', async () => {
    const { seen, allowed, cardOf } = await mountPanes()
    fireEvent.click(within(await cardOf(CHAT)).getByRole('button', { name: 'Allow once' }))
    await waitFor(() => { expect(allowed.get(CHAT)).toHaveBeenCalledTimes(1) })
    expect(seen).toEqual([{ sessionId: CHAT, callId: `call-${CHAT}` }])
    expect(allowed.get(A)).not.toHaveBeenCalled()
    expect(allowed.get(B)).not.toHaveBeenCalled()
  })
})
