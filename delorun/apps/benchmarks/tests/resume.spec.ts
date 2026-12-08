import { afterEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { appendToStoredLog, continuedTurn, RESUME_ITEMS, resumeSuite } from '../src/suites/resume/index.ts'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const EVENTS = [
  { type: 'session/title', seq: 0, time: '2026-12-01T00:00:00.000Z', data: { title: 'First' } },
  { type: 'turn/start', seq: 1, time: '2026-12-01T00:00:01.000Z', data: { turn: 1 } },
  { type: 'session/title', seq: 2, time: '2026-12-01T00:00:02.000Z', data: { title: 'Second' } },
  { type: 'step/end', seq: 3, time: '2026-12-01T00:00:03.000Z', data: { turn: 1, step: 1 } },
]

/**
 * Write one chat's stored log under a throwaway `.delorun`.
 * @param name - the log's file name.
 * @param text - the JSONL text.
 * @param compress - whether to write it as one Zstandard frame.
 * @returns the `.delorun` and the log's path.
 */
function storedLog(name: string, text: string, compress: boolean): { home: string, path: string } {
  const home = mkdtempSync(join(tmpdir(), 'delorun-bench-resume-spec-'))
  dirs.push(home)
  const folder = join(home, 'sessions', 'project', 'session-1')
  mkdirSync(folder, { recursive: true })
  const path = join(folder, name)
  writeFileSync(path, compress ? zstdCompressSync(Buffer.from(text)) : text)
  return { home, path }
}

const jsonl = EVENTS.map(event => JSON.stringify(event)).join('\n') + '\n'
const lines = (text: string): Record<string, unknown>[] => text.split('\n').filter(line => line !== '').map(line => JSON.parse(line) as Record<string, unknown>)

describe('the resume suite', () => {
  it('declares its scenarios and items once each', () => {
    expect(resumeSuite.scenarios.map(scenario => scenario.id)).toEqual(['tool', 'approval', 'both', 'failed-successor', 'protected-row', 'log-moved', 'in-body', 'continued-text'])
    expect(Object.keys(resumeSuite.items)).toEqual(Object.keys(RESUME_ITEMS))
  })

  it('reads a continued turn as the chat shows it: its turns, the step of each resume header, and each text\'s messages', () => {
    const said = (text: string) => ({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text }, { type: 'tool_use', id: 'toolu_1' }] } } })
    const events = [
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'step/start', data: { turn: 1, step: 1 } },
      { type: 'request/header', data: { reason: 'initial' } },
      said('Recording step one.'),
      { type: 'step/end', data: { turn: 1, step: 1 } },
      { type: 'step/start', data: { turn: 1, step: 2 } },
      { type: 'request/header', data: { reason: 'resume' } },
      said(''),
      { type: 'step/start', data: { turn: 1, step: 3 } },
      said('Both steps are done.'),
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    ]
    expect(continuedTurn(events, ['Recording step one.', 'Both steps are done.'])).toEqual({ turnStarts: 1, resumeSteps: [2], textCounts: [1, 1] })
    // A turn that started over: a second turn, its header at its first step, and the line written again.
    const restarted = [...events, { type: 'turn/start', data: { turn: 2 } }, { type: 'step/start', data: { turn: 2, step: 1 } }, { type: 'request/header', data: { reason: 'resume' } }, said('Recording step one.')]
    expect(continuedTurn(restarted, ['Recording step one.'])).toEqual({ turnStarts: 2, resumeSteps: [2, 1], textCounts: [2] })
  })

  it('appends a copy of the latest title with the next seq to a plain log', () => {
    const { home, path } = storedLog('session.v4.jsonl', jsonl, false)
    expect(appendToStoredLog(home, 'session-1')).toBe(4)
    const events = lines(readFileSync(path, 'utf8'))
    expect(events).toHaveLength(5)
    expect(events.at(-1)).toMatchObject({ type: 'session/title', seq: 4, data: { title: 'Second' } })
    expect(events.at(-1)?.time).not.toBe(EVENTS[2]!.time)
  })

  it('appends its own Zstandard frame to a compressed log, which reads back whole', () => {
    const { home, path } = storedLog('session.v4.jsonl.zstd', jsonl, true)
    expect(appendToStoredLog(home, 'session-1')).toBe(4)
    const events = lines(zstdDecompressSync(readFileSync(path)).toString('utf8'))
    expect(events.map(event => event.seq)).toEqual([0, 1, 2, 3, 4])
  })

  it('refuses a chat without a stored log or without a title to copy', () => {
    const { home } = storedLog('session.v4.jsonl', JSON.stringify(EVENTS[1]) + '\n', false)
    expect(() => appendToStoredLog(home, 'session-1')).toThrow('has no title to copy')
    expect(() => appendToStoredLog(home, 'session-2')).toThrow('no stored log for session-2')
  })
})
