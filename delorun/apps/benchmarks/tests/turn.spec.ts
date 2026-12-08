import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import type { StubExchange } from '@delorun/shake/standins/model'
import { checkTurn, PROJECT_DIRECTORY, READ_FILE, stockAnswers, stockPatch, stockRows, switchRows, textItems, TOOL_CALLS, toolItems, TOOLS, TURN_ITEMS, TURN_SCENARIOS, turnSuite, type FinishedTurn } from '../src/suites/turn/index.ts'

/**
 * A stub exchange.
 * @param fields - the fields that differ from a text reply that arrived at 0.
 * @returns the exchange.
 */
function exchange(fields: Partial<StubExchange>): StubExchange {
  return { wire: 'messages', path: '/v1/messages', authorization: false, stream: true, turn: true, overrun: false, arrivedAt: 0, firstTextAt: undefined, endedAt: undefined, reply: { kind: 'text', chunks: ['x'] }, toolResults: [], details: { tools: [], results: [], text: '', model: '' }, ...fields }
}

/** A turn with two read calls that ran as scripted. */
const TOOL_TURN: FinishedTurn = {
  sentAt: 100,
  times: { firstText: 400, end: 450, endReason: 'completed', tools: [{ callId: 'a', call: 150, result: 160, isError: false }, { callId: 'b', call: 250, result: 260, isError: false }] },
  requests: [
    exchange({ arrivedAt: 110, endedAt: 120, reply: { kind: 'tool', id: 'a', name: 'read', input: '{}' } }),
    exchange({ arrivedAt: 200, endedAt: 210, reply: { kind: 'tool', id: 'b', name: 'read', input: '{}' }, toolResults: [{ id: 'a', isError: false }] }),
    exchange({ arrivedAt: 290, firstTextAt: 300, endedAt: 310, toolResults: [{ id: 'b', isError: false }] }),
  ],
}

describe('the turn suite', () => {
  it('declares its scenarios, items and workload', () => {
    expect(turnSuite.id).toBe('turn')
    expect(turnSuite.scenarios.map(scenario => scenario.id)).toEqual(TURN_SCENARIOS.map(scenario => scenario.id))
    expect(Object.keys(TURN_ITEMS)).toContain('read')
    expect(TOOL_CALLS).toBeGreaterThan(1)
    expect(JSON.parse(TOOLS.read.input(1))).toEqual({ file_path: READ_FILE })
    expect(JSON.parse(TOOLS.write.input(3))).toMatchObject({ file_path: 'written-03.txt' })
    expect(PROJECT_DIRECTORY).not.toContain('.delorun')
  })

  it('finds the switch rows the bundle inserts and restates the prompt rows with their switch off', () => {
    const bundle = readFileSync(new URL('../../../packages/bundle-local/cordis.patch.yml', import.meta.url), 'utf8')
    const rows = switchRows(bundle)
    const inserted = [...bundle.matchAll(/^ {4}- id: (\S+)\n {6}name: .*\n {6}config:\n {8}enabled: true$/gmu)].map(match => match[1])
    expect(rows).toEqual(inserted)
    expect(rows).toEqual(expect.arrayContaining(['delorun-instruction-consent', 'delorun-mcp-consent', 'delorun-permission-defaults', 'delorun-schedule-consent', 'delorun-fetch-guard', 'delorun-update-gate']))
    expect(stockPatch(rows.slice(0, 1))).toBe('- id: delorun-instruction-consent\n  config:\n    enabled: false\n')
    expect(stockRows(rows)).toEqual(['delorun-instruction-consent', 'delorun-mcp-consent', 'delorun-permission-defaults', 'delorun-schedule-consent'])
    expect(() => stockRows(['delorun-instruction-consent'])).toThrow('delorun-mcp-consent')
    expect(JSON.parse(stockAnswers('{"version":1,"prompts":"safer","background":true}'))).toEqual({ version: 1, prompts: 'stock', background: true })
    expect(switchRows('- insert:\n    - id: a\n      config:\n        enabled: true\n        enabled: true\n- id: b\n  config:\n    enabled: true\n')).toEqual(['a'])
    expect(() => stockPatch([])).toThrow('no switch row')
  })

  it('accepts a turn that ran as scripted and names each difference of one that did not', () => {
    expect(() => { checkTurn(TOOL_TURN, 2, 'read') }).not.toThrow()
    const refused = { ...TOOL_TURN, times: { ...TOOL_TURN.times, tools: [TOOL_TURN.times.tools[0]!, { ...TOOL_TURN.times.tools[1]!, isError: true }] } }
    expect(() => { checkTurn(refused, 2, 'read') }).toThrow('the client saw 2 tool calls with 1 good results')
    const broken: FinishedTurn = {
      sentAt: 100,
      times: { firstText: undefined, end: 450, endReason: 'error', tools: [{ callId: 'a', call: 150, result: undefined, isError: false }] },
      requests: [
        exchange({ reply: { kind: 'tool', id: 'a', name: 'read', input: '{}' } }),
        exchange({ reply: { kind: 'tool', id: 'b', name: 'read', input: '{}' }, toolResults: [{ id: 'a', isError: true }] }),
        exchange({ toolResults: [] }),
      ],
    }
    expect(() => { checkTurn(broken, 3, 'read') }).toThrow('the read turn did not run as scripted: it ended error; the model got 3 requests for 4 replies; tool call 1 failed or was refused; request 3 carried no result for the call before it; the client saw 1 tool calls with 0 good results; the client saw no text')
  })

  it('reads a text turn\'s items, cold and warm', () => {
    const turn: FinishedTurn = { sentAt: 100, times: { firstText: 180, end: 220, endReason: 'completed', tools: [] }, requests: [exchange({ arrivedAt: 150, firstTextAt: 160, endedAt: 170 })] }
    expect(textItems(turn, true)).toEqual({ 'first-token-cold': 80, 'turn-end-cold': 120 })
    expect(textItems(turn, false)).toEqual({ 'first-token': 80, 'turn-end': 120, 'to-model': 50, 'token-delivery': 20, 'model-to-end': 50 })
    expect(textItems({ ...turn, requests: [] }, false)).toEqual({ 'first-token': 80, 'turn-end': 120 })
  })

  it('reads a tool turn\'s first call, later calls and whole turn', () => {
    expect(toolItems(TOOL_TURN, 'read')).toEqual({ 'read-first': [80], 'read': [80], 'read-turn': [350] })
    const open: FinishedTurn = { ...TOOL_TURN, times: { ...TOOL_TURN.times, end: undefined }, requests: [exchange({}), exchange({ arrivedAt: 5 })] }
    expect(toolItems(open, 'write')).toEqual({ 'write-first': [], 'write': [], 'write-turn': [] })
  })
})
