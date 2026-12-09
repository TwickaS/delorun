// @vitest-environment jsdom
/** A live agent's notices in its chat (#39): which events become rows, what each row says in English and Chinese, and that a value from the program shows as text. */
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import type { ConversationStartMatch } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { en, noticeLine, noticeOf, SEAT_NOTICE_KIND, SeatNotice, seatNoticeDefinition, zh, type SeatNoticeData, type SeatNoticeProps } from '../src/client/index.ts'

afterEach(cleanup)

/** A notice event at seq 7. */
function noticeEvent(data: unknown): ConversationStartMatch['event'] {
  return { type: 'external-agent/notice', seq: 7, time: 1_700_000_000_000, data } as never
}

/**
 * A translator over one dictionary, replacing `{name}` once as the studio's locale does.
 * @param dictionary - the dictionary.
 * @returns the translator.
 */
function translator(dictionary: Readonly<Record<string, string>>): SeatNoticeProps['t'] {
  return ((key: string, params: Readonly<Record<string, string>> = {}) => (dictionary[key] ?? key).replace(/\{(\w+)\}/gu, (match, name: string) => params[name] ?? match)) as SeatNoticeProps['t']
}

const notice = (kind: SeatNoticeData['kind'], params: Readonly<Record<string, string>>, text = 'the English sentence'): SeatNoticeData => ({ kind, text, params })

describe('which events become rows', () => {
  it('matches a notice event and builds a row at its position, reading its data again', () => {
    const event = noticeEvent({ kind: 'unresumable', text: 'Codex could not resume.', params: { agent: 'Codex', stray: 5 } })
    expect(seatNoticeDefinition.match(event)).toEqual({ id: '7', role: 'start' })
    const match = { event, location: { kind: 'unresolved' }, role: 'start' } as ConversationStartMatch
    const base = { key: 'k', kind: seatNoticeDefinition.kind, id: '7', matches: [match], start: match }
    const state = seatNoticeDefinition.start(base as never, match, {} as never)
    expect(seatNoticeDefinition.buildViewNode?.({ ...base, state } as never)).toMatchObject({
      kind: SEAT_NOTICE_KIND, target: 'chat', anchorSeq: 7, visibility: 'visible',
      data: { kind: 'unresumable', text: 'Codex could not resume.', params: { agent: 'Codex' } },
    })
  })

  it('leaves other events, and a notice without its text, alone', () => {
    expect(seatNoticeDefinition.match({ type: 'turn/end', seq: 3, time: 0, data: {} } as never)).toBeNull()
    expect(noticeOf(noticeEvent({ kind: 'unresumable' }))).toBeUndefined()
    expect(noticeOf(noticeEvent({ kind: 'from-a-later-release', text: 'Something new.' }))).toEqual({ kind: undefined, text: 'Something new.', params: {} })
  })
})

describe('what a row says', () => {
  it.each<[string, SeatNoticeData, string, string]>([
    ['an unresumable conversation', notice('unresumable', { agent: 'Codex' }), 'Codex\'s earlier conversation could not be resumed. Your next message starts a new one, with that message alone.', 'Codex 之前的对话无法恢复。你的下一条消息会开始一段新的对话，只带这条消息。'],
    ['work Delorun did not record', notice('unrecorded-work', { agent: 'Claude Code' }), 'Claude Code did work after this chat\'s last recorded step that Delorun did not record here. It carries on from where Claude Code is now.', 'Claude Code 在本聊天最后记录的步骤之后做了 Delorun 没有在此记录的工作。它会从 Claude Code 现在所处的位置继续。'],
    ['a model pick', notice('model-chosen', { model: 'GPT B' }), 'GPT B is picked for this workspace\'s agent. Your next message starts it.', '已为此工作区的智能体选定 GPT B。你的下一条消息会启动它。'],
    ['a question refused with no way to ask', notice('question-refused', { tool: 'Bash', why: 'no-relay' }), 'The live agent asked to use Bash. Delorun refused it without asking you, because this chat has no way to ask you.', '实时智能体请求使用 Bash。Delorun 没有询问你就拒绝了，因为此聊天无法向你询问。'],
    ['a question refused outside a live agent\'s chat', notice('question-refused', { tool: 'Bash', why: 'not-a-seat' }), 'The live agent asked to use Bash. Delorun refused it without asking you, because this chat is not a live agent\'s chat.', '实时智能体请求使用 Bash。Delorun 没有询问你就拒绝了，因为此聊天不是实时智能体的聊天。'],
    ['a question refused with no approval service', notice('question-refused', { tool: 'Bash', why: 'no-approval' }), 'The live agent asked to use Bash. Delorun refused it without asking you, because the approval service is not running.', '实时智能体请求使用 Bash。Delorun 没有询问你就拒绝了，因为审批服务没有运行。'],
    ['a failed start', notice('program-failed', { agent: 'Codex', stage: 'start' }), 'Codex failed while starting.', 'Codex 在启动时失败。'],
    ['a failed turn with an exit code', notice('program-failed', { agent: 'Codex', stage: 'turn', code: '1' }), 'Codex failed during its turn; its process exited with code 1.', 'Codex 在其轮次中失败；其进程以代码 1 退出。'],
    ['a failed start ended by a signal', notice('program-failed', { agent: 'Codex', stage: 'start', signal: 'SIGKILL' }), 'Codex failed while starting; its process ended with signal SIGKILL.', 'Codex 在启动时失败；其进程因信号 SIGKILL 结束。'],
  ])('words %s in English and Chinese', (_name, data, english, chinese) => {
    expect(noticeLine(data, translator(en))).toBe(english)
    expect(noticeLine(data, translator(zh))).toBe(chinese)
  })

  it('shows the English sentence of a notice written without its values, or of a kind it does not know', () => {
    expect(noticeLine(notice('unresumable', {}, 'Codex\'s earlier conversation could not be resumed.'), translator(zh))).toBe('Codex\'s earlier conversation could not be resumed.')
    expect(noticeLine(notice('question-refused', { tool: 'Bash', why: 'a-reason-from-later' }), translator(zh))).toBe('the English sentence')
    expect(noticeLine(notice(undefined, { agent: 'Codex' }, 'Something new.'), translator(zh))).toBe('Something new.')
  })

  it('has Chinese copy for every English key', () => {
    expect(Object.keys(zh).sort()).toEqual(Object.keys(en).sort())
  })
})

describe('the row', () => {
  it('shows a value from the program as text, never as markdown or HTML', () => {
    const tool = '**Bash** <img src=x onerror="alert(1)"> [link](https://example.invalid) `code`'
    const node = { data: notice('question-refused', { tool, why: 'no-relay' }) }
    const { container } = render(<SeatNotice {...({ node, t: translator(en) } as never as SeatNoticeProps)} />)
    const row = screen.getByRole('status')
    expect(row.textContent).toBe(`The live agent asked to use ${tool}. Delorun refused it without asking you, because this chat has no way to ask you.`)
    expect(container.querySelector('img, strong, a, code, b, em')).toBeNull()
    expect(row.getAttribute('data-seat-notice')).toBe('question-refused')
  })

  it('does not fill a placeholder that a value holds', () => {
    expect(noticeLine(notice('unresumable', { agent: '{agent} {model}' }), translator(en))).toBe('{agent} {model}\'s earlier conversation could not be resumed. Your next message starts a new one, with that message alone.')
  })
})
