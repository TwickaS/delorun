// @vitest-environment jsdom
/**
 * The line in a turn that Delorun's restart paused and the new Host continued (issue #282): which requests get it, what
 * the row says, what the plugin registers, and, through upstream's own Chat definitions, that the continued turn is
 * drawn as one turn with each reply once and the line between its steps.
 */
import { Context } from '@deepseek-ai/cordis'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import type { SessionEventLikeEntry } from '@deepseek-ai/dsh-api-session-controller/client'
import type { ChatSnapshot } from '@deepseek-ai/dsh-client-ui-chat/client'
import { assistantDefinition } from '../../../../packages/client/ui-chat/src/client/conversation-nodes/assistant.ts'
import { chatViewDefinition } from '../../../../packages/client/ui-chat/src/client/conversation-nodes/chat-snapshot-builder.ts'
import { turnProcessDefinition } from '../../../../packages/client/ui-chat/src/client/conversation-nodes/turn-process.ts'
import { turnTailDefinition } from '../../../../packages/client/ui-chat/src/client/conversation-nodes/turn-tail.ts'
import { ConversationNodeAssembler, type ConversationStartMatch } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { createAssistantMessage } from '@deepseek-ai/dsh-llm/message'
import { SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session/types'
import { applyRestartContinued, RESTART_CONTINUED_KIND, RESTART_CONTINUED_NS, RestartContinuedNotice, restartContinuedDefinition, restartContinuedEn, restartContinuedZh } from '../src/client/index.ts'
import type { RestartContinuedNoticeProps } from '../src/client/RestartContinuedNotice.tsx'

afterEach(cleanup)

/** The replies of the turn's two steps: one before the restart, one the new Host wrote. */
const BEFORE = 'Read the three files; the second needs a fix.'
const AFTER = 'Fixed the second file and ran its tests.'

/**
 * @param seq - the event's place in the log.
 * @param reason - the request header's reason.
 * @returns a `request/header` event.
 */
function header(seq: number, reason: 'initial' | 'resume' | 'change'): SessionEvent {
  return { type: 'request/header', seq: SessionSeq(seq), time: seq * 1_000, data: { header: {}, reason } } as SessionEvent
}

/**
 * @param seq - the event's place in the log.
 * @param step - the step it ends.
 * @param text - the reply.
 * @returns an `assistant/message` event of turn 1.
 */
function reply(seq: number, step: number, text: string): SessionEvent {
  return {
    type: 'assistant/message', seq: SessionSeq(seq), time: seq * 1_000, surfaceOp: 'append',
    data: { turn: 1, step, stream: [], message: createAssistantMessage({ source: { provider: 'test', model: 'test' }, content: [{ type: 'text', text }] }) },
  } as SessionEvent
}

/**
 * The log of one turn of two steps. Continued, the second step's first request is the new Host's, which logs its header
 * with the reason `resume`; uninterrupted, the same request's header is unchanged and not logged again.
 * @param continued - whether the restart paused the turn after its first step.
 * @returns the log's entries.
 */
function turnLog(continued: boolean): SessionEventLikeEntry[] {
  const events: SessionEvent[] = [
    { type: 'turn/start', seq: SessionSeq(1), time: 1_000, data: { turn: 1 } } as SessionEvent,
    { type: 'step/start', seq: SessionSeq(2), time: 2_000, data: { turn: 1, step: 1 } } as SessionEvent,
    header(3, 'initial'),
    reply(4, 1, BEFORE),
    { type: 'step/end', seq: SessionSeq(5), time: 5_000, data: { turn: 1, step: 1 } } as SessionEvent,
    // The restart paused the turn here: no `turn/end`; the new Host continues with the turn's next step.
    { type: 'step/start', seq: SessionSeq(6), time: 60_000, data: { turn: 1, step: 2 } } as SessionEvent,
    ...continued ? [header(7, 'resume')] : [],
    reply(8, 2, AFTER),
    { type: 'step/end', seq: SessionSeq(9), time: 90_000, data: { turn: 1, step: 2 } } as SessionEvent,
    { type: 'turn/end', seq: SessionSeq(10), time: 100_000, data: { turn: 1, reason: { kind: 'completed' } } } as SessionEvent,
  ]
  return events.map(event => ({ type: 'event', event }))
}

/**
 * The Chat as the studio assembles it, with upstream's turn and reply definitions and this line's.
 * @param entries - the log the page holds.
 * @returns the Chat's snapshot.
 */
function chat(entries: readonly SessionEventLikeEntry[]): ChatSnapshot {
  const assembler = new ConversationNodeAssembler(
    { entries: () => [assistantDefinition, turnProcessDefinition, turnTailDefinition, restartContinuedDefinition], fallbackEntry: () => undefined },
    { entries: () => [chatViewDefinition] },
  )
  assembler.replaceWindow(entries, false)
  assembler.activateTarget('chat')
  assembler.flush()
  return assembler.snapshot('chat') as ChatSnapshot
}

/**
 * @param snapshot - a Chat.
 * @returns the kinds of its visible nodes, in their order.
 */
function shown(snapshot: ChatSnapshot): string[] {
  return snapshot.order.map(key => snapshot.nodes.get(key)).filter(node => node?.visibility === 'visible').map(node => node!.kind)
}

/**
 * @param snapshot - a Chat.
 * @param text - a reply.
 * @returns how many of its visible nodes hold the reply.
 */
function holding(snapshot: ChatSnapshot, text: string): number {
  return [...snapshot.nodes.values()].filter(node => node.visibility === 'visible' && JSON.stringify(node.data ?? null).includes(text)).length
}

describe('which requests get the line', () => {
  it('matches each request header that resumes a log, and no other event', () => {
    expect(restartContinuedDefinition.match(header(7, 'resume'))).toEqual({ id: '7', role: 'start' })
    expect(restartContinuedDefinition.match(header(3, 'initial'))).toBeNull()
    expect(restartContinuedDefinition.match(header(3, 'change'))).toBeNull()
    expect(restartContinuedDefinition.match({ type: 'turn/start', seq: SessionSeq(1), time: 1, data: { turn: 1 } } as SessionEvent)).toBeNull()
  })

  it.each([
    ['a later step of its turn', { kind: 'step', turn: { turn: 4 }, step: { step: 3 } }, true],
    ['its turn\'s first step, as any new turn after a restart', { kind: 'step', turn: { turn: 4 }, step: { step: 1 } }, false],
    ['no step it can be placed in', { kind: 'unresolved' }, false],
  ])('draws the line only for a resumed request in %s', (_name, location, drawn) => {
    const match = { event: header(7, 'resume'), location, role: 'start' } as ConversationStartMatch
    const base = { key: 'k', kind: restartContinuedDefinition.kind, id: '7', matches: [match], start: match }
    const state = restartContinuedDefinition.start(base as never, match, {} as never)
    const node = restartContinuedDefinition.buildViewNode?.({ ...base, state } as never)
    if (!drawn) {
      expect(node).toBeNull()
      return
    }
    expect(node).toMatchObject({ kind: RESTART_CONTINUED_KIND, target: 'chat', anchorSeq: 7, visibility: 'visible', groupTree: 'turn', data: { turn: 4, step: 3, time: 7_000 } })
  })
})

describe('the continued turn in the Chat', () => {
  it('is one turn with each reply once, as the same turn uninterrupted, and the line between its steps', () => {
    const continued = chat(turnLog(true))
    const uninterrupted = chat(turnLog(false))
    expect([...continued.timeline.turns.keys()]).toEqual([1])
    expect(continued.timeline.turns.get(1)?.steps).toHaveLength(2)
    expect(holding(continued, BEFORE)).toBe(holding(uninterrupted, BEFORE))
    expect(holding(continued, AFTER)).toBe(holding(uninterrupted, AFTER))
    expect(holding(continued, BEFORE)).toBeGreaterThan(0)
    // The same nodes as the turn that never paused, and the line.
    expect(shown(continued).filter(kind => kind !== RESTART_CONTINUED_KIND)).toEqual(shown(uninterrupted))
    expect(shown(continued).filter(kind => kind === RESTART_CONTINUED_KIND)).toHaveLength(1)
    expect(shown(uninterrupted)).not.toContain(RESTART_CONTINUED_KIND)
    const line = [...continued.nodes.values()].find(node => node.kind === RESTART_CONTINUED_KIND)
    expect(line).toMatchObject({ anchorSeq: 7, data: { turn: 1, step: 2 } })
    // In the Chat's order, the line comes after the reply before the restart and before the reply after it.
    const visible = continued.order.map(key => continued.nodes.get(key)!).filter(node => node.visibility === 'visible')
    const holds = (text: string) => (node: (typeof visible)[number]) => JSON.stringify(node.data ?? null).includes(text)
    const listed = visible.map(node => `${node.kind}${holds(BEFORE)(node) ? ' before' : ''}${holds(AFTER)(node) ? ' after' : ''}`).join(', ')
    const at = visible.findIndex(node => node.kind === RESTART_CONTINUED_KIND)
    expect(visible.findIndex(holds(BEFORE)), listed).toBeLessThan(at)
    expect(visible.findLastIndex(holds(AFTER)), listed).toBeGreaterThan(at)
  })

  it('draws it the same when the page reloads the log after reconnecting', () => {
    const log = turnLog(true)
    const assembler = new ConversationNodeAssembler(
      { entries: () => [assistantDefinition, turnProcessDefinition, turnTailDefinition, restartContinuedDefinition], fallbackEntry: () => undefined },
      { entries: () => [chatViewDefinition] },
    )
    // The page held the turn up to the pause, then reads the whole log from the new Host.
    assembler.replaceWindow(log.slice(0, 5), false)
    assembler.activateTarget('chat')
    assembler.flush()
    assembler.replaceWindow(log, false)
    assembler.flush()
    const reconnected = assembler.snapshot('chat') as ChatSnapshot
    const fresh = chat(log)
    expect(shown(reconnected)).toEqual(shown(fresh))
    expect(holding(reconnected, BEFORE)).toBe(holding(fresh, BEFORE))
    expect(holding(reconnected, AFTER)).toBe(holding(fresh, AFTER))
  })
})

describe('the row', () => {
  it('says the turn paused for the restart and went on', () => {
    const t = ((key: keyof typeof restartContinuedEn) => restartContinuedEn[key]) as RestartContinuedNoticeProps['t']
    const props = { node: { data: { turn: 1, step: 2, time: 0 } }, t } as never as RestartContinuedNoticeProps
    render(<RestartContinuedNotice {...props} />)
    const row = screen.getByRole('note')
    expect(row.textContent).toBe('Paused while Delorun restarted, then continued.')
    expect(row.getAttribute('data-restart-continued')).toBe('1.2')
  })

  it('has Chinese copy for every English key', () => {
    expect(Object.keys(restartContinuedZh).sort()).toEqual(Object.keys(restartContinuedEn).sort())
  })
})

describe('registration', () => {
  it('registers the copy, the definition and the row, and removes them on unload', async () => {
    const ctx = new Context()
    const dictionaries = new Map<string, unknown>()
    const definitions = new Set<unknown>()
    const rows = new Map<string, unknown>()
    ctx.provide('locale', { register: (ns: string, dicts: unknown) => { dictionaries.set(ns, dicts); return () => { dictionaries.delete(ns) } } } as never)
    ctx.provide('uiConversation', { events: { register: (definition: unknown) => { definitions.add(definition); return () => { definitions.delete(definition) } } } } as never)
    ctx.provide('slots', {
      inject: (_: string, register: () => () => void) => register(),
      register: (slot: { name: string; key: string }, component: unknown) => { rows.set(`${slot.name}#${slot.key}`, component); return () => { rows.delete(`${slot.name}#${slot.key}`) } },
    } as never)
    const fiber = ctx.plugin({ name: 'delorun-restart-continued', inject: ['locale', 'slots'], apply: applyRestartContinued })
    await fiber
    expect(dictionaries.get(RESTART_CONTINUED_NS)).toEqual({ en: restartContinuedEn, zh: restartContinuedZh })
    expect([...definitions]).toEqual([restartContinuedDefinition])
    expect(rows.get(`conversation.chat.node#${RESTART_CONTINUED_KIND}`)).toBe(RestartContinuedNotice)
    await fiber.dispose()
    expect(dictionaries.size + definitions.size + rows.size).toBe(0)
  })
})
