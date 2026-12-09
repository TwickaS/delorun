import { describe, expect, it } from 'vitest'
import { SCENARIOS } from '../scenarios/index.ts'
import { checkScenarioList, parseShakeArgs, selectRun, ShakeUsageError } from '../src/options.ts'
import { exitCode, REPORT_SCHEMA, summaryLines, type ScenarioOutcome, type ShakeReport } from '../src/report.ts'
import { scenario, text, type Scenario } from '../src/scenario.ts'
import { listedChats } from '../src/studio.ts'

const declared = (id: string, sets: Scenario['sets']): Scenario => scenario({ id, title: id, sets, prompts: 0, model: [], run: async () => {} })

const outcome = (id: string, passed: boolean): ScenarioOutcome => ({
  id,
  title: id,
  outcome: passed ? 'passed' : 'failed',
  ...passed ? {} : { failure: { step: 'restart', message: 'boom' } },
  pending: [],
  prompts: { declared: 0, met: 0 },
  model: { turnRequests: 1, unscripted: 0 },
  milliseconds: 1500,
})

const report = (scenarios: readonly ScenarioOutcome[], more: Partial<ShakeReport> = {}): ShakeReport => ({ schema: REPORT_SCHEMA, commit: 'c', startedAt: 't', sets: ['pr'], status: 'completed', warnings: [], scenarios, ...more })

describe('the shake command line', () => {
  it('runs the pr set when no set is named', () => {
    expect(parseShakeArgs([])).toEqual({ sets: ['pr'], keep: false, list: false, prepare: false })
  })

  it('takes sets and ids comma-separated or repeated', () => {
    expect(parseShakeArgs(['--set', 'pr,nightly', '--set', 'restart-keeps-chats', '--keep', '--report', 'out.json']))
      .toEqual({ sets: ['pr', 'nightly', 'restart-keeps-chats'], keep: true, report: 'out.json', list: false, prepare: false })
  })

  it('takes the separator pnpm run passes through', () => {
    expect(parseShakeArgs(['--', '--set', 'restart-keeps-chats']).sets).toEqual(['restart-keeps-chats'])
  })

  it('refuses an unknown option and a positional argument', () => {
    expect(() => parseShakeArgs(['--sets', 'pr'])).toThrow(ShakeUsageError)
    expect(() => parseShakeArgs(['pr'])).toThrow(ShakeUsageError)
    expect(() => parseShakeArgs(['--set', ','])).toThrow('--set names nothing')
    expect(() => parseShakeArgs(['--report', ''])).toThrow('--report names no file')
  })

  it('takes a channel folder with its keys and, optionally, the release the update starts from', () => {
    expect(parseShakeArgs(['--set', 'release', '--channel', 'cut', '--keys', 'keys', '--previous', '0.5.0']))
      .toEqual({ sets: ['release'], channel: 'cut', keys: 'keys', previous: '0.5.0', keep: false, list: false, prepare: false })
    expect(parseShakeArgs(['--channel', 'cut', '--keys', 'keys'])).toEqual({ sets: ['pr'], channel: 'cut', keys: 'keys', keep: false, list: false, prepare: false })
  })

  it('refuses a channel without keys or with a closure, keys or a previous release without a channel, and a previous that is no version', () => {
    expect(() => parseShakeArgs(['--channel', 'cut'])).toThrow(/needs --keys/u)
    expect(() => parseShakeArgs(['--channel', 'cut', '--keys', 'k', '--closure', 'c'])).toThrow(/takes no --closure/u)
    expect(() => parseShakeArgs(['--keys', 'k'])).toThrow(/go with --channel/u)
    expect(() => parseShakeArgs(['--previous', '0.5.0'])).toThrow(/go with --channel/u)
    expect(() => parseShakeArgs(['--channel', 'cut', '--keys', 'k', '--previous', 'latest'])).toThrow(/release version/u)
    expect(() => parseShakeArgs(['--launcher', 'x.tgz'])).toThrow(ShakeUsageError)
  })
})

describe('selecting scenarios', () => {
  const selectScenarios = (sets: readonly string[], scenarios: Parameters<typeof selectRun>[1]) => selectRun(sets, scenarios).scenarios
  const list = [declared('a-one', ['pr', 'nightly']), declared('b-two', ['nightly']), declared('c-three', ['release'])]

  it('selects by set and by id, in list order, each once', () => {
    expect(selectScenarios(['nightly'], list).map(item => item.id)).toEqual(['a-one', 'b-two'])
    expect(selectScenarios(['c-three', 'pr', 'a-one'], list).map(item => item.id)).toEqual(['a-one', 'c-three'])
  })

  it('refuses a value that is neither a set nor an id, and an empty selection', () => {
    expect(() => selectScenarios(['nope'], list)).toThrow(/neither a set/u)
    expect(() => selectScenarios(['release'], list.slice(0, 2))).toThrow(/no scenario is in release/u)
  })

  it('runs the recorded-session replays for the replays group, an entry\'s id and the nightly set, and for no other set', () => {
    expect(selectRun(['replays'], list)).toEqual({ scenarios: [], replays: true })
    // A failed entry's id runs the whole group again, so the fault runner can confirm what caught a fault.
    expect(selectRun(['replays:session/fs-same-mode'], list)).toEqual({ scenarios: [], replays: true })
    expect(selectRun(['nightly'], list)).toMatchObject({ replays: true })
    expect(selectRun(['pr'], list)).toMatchObject({ replays: false })
    expect(selectRun(['release'], list)).toMatchObject({ replays: false })
    expect(selectRun(['a-one'], list)).toMatchObject({ replays: false })
    expect(selectRun(['c-three', 'replays'], list)).toEqual({ scenarios: [list[2]], replays: true })
    expect(() => selectRun(['replay'], list)).toThrow(/nor the replays group/u)
  })

  it('refuses two scenarios with one id', () => {
    expect(() => checkScenarioList([list[0]!, declared('a-one', ['pr'])])).toThrow(/two scenarios have the id a-one/u)
  })

  it('runs first-chat, install-from-npm, packs and update-from-previous at a release cut, and nothing that needs the run\'s own releases', () => {
    expect(selectScenarios(['release'], SCENARIOS).map(item => item.id).sort()).toEqual(['first-chat', 'install-from-npm', 'packs', 'update-from-previous'])
  })

  it('has restart-keeps-chats in the pr set', () => {
    expect(selectScenarios(['pr'], SCENARIOS).map(item => item.id)).toContain('restart-keeps-chats')
  })

  it('runs the journey\'s install trust and plugin steps in the nightly set only, the pr set staying quick', () => {
    expect(selectScenarios(['nightly'], SCENARIOS).map(item => item.id)).toEqual(expect.arrayContaining(['install-trust', 'plugins-survive']))
    expect(selectScenarios(['pr'], SCENARIOS).map(item => item.id)).not.toContain('install-trust')
    expect(selectScenarios(['pr'], SCENARIOS).map(item => item.id)).not.toContain('plugins-survive')
  })
})

describe('declaring a scenario', () => {
  it('refuses an id that is not kebab-case, no set, and a prompt count that is not whole', () => {
    expect(() => declared('Bad_Id', ['pr'])).toThrow(/kebab-case/u)
    expect(() => declared('no-set', [])).toThrow(/names no set/u)
    expect(() => scenario({ id: 'half', title: 'h', sets: ['pr'], prompts: 0.5, model: [], run: async () => {} })).toThrow(/whole number/u)
  })

  it('writes a text reply from its chunks', () => {
    expect(text('a', 'b')).toEqual({ kind: 'text', chunks: ['a', 'b'] })
    expect(() => text()).toThrow(/at least one chunk/u)
  })
})

describe('the report', () => {
  it('exits 0 only when scenarios ran and all passed', () => {
    expect(exitCode(report([outcome('a', true)]))).toBe(0)
    expect(exitCode(report([outcome('a', true), outcome('b', false)]))).toBe(1)
    expect(exitCode(report([]))).toBe(1)
  })

  it('exits 2 on a harness error and 130 when interrupted, whatever the scenarios did', () => {
    expect(exitCode(report([outcome('a', true)], { status: 'error', error: { step: 'install the template home', message: 'x' } }))).toBe(2)
    expect(exitCode(report([outcome('a', true)], { status: 'interrupted' }))).toBe(130)
  })

  it('prints the warnings and how the run ended', () => {
    expect(summaryLines(report([], { status: 'error', error: { step: 'install the template home', message: 'x' }, warnings: ['removing a root failed: busy'] }))).toEqual([
      'warning: removing a root failed: busy',
      'shake: the harness failed at step "install the template home": x',
      'shake: 0 passed, 0 failed',
    ])
    expect(summaryLines(report([], { status: 'interrupted' }))).toEqual(['shake: interrupted', 'shake: 0 passed, 0 failed'])
  })

  it('prints each scenario, the failing step and the pending steps', () => {
    const lines = summaryLines(report([outcome('a', true), { ...outcome('b', false), pending: ['stage 4 builds the prompt'] }]))
    expect(lines).toEqual([
      'pass a (1.5 s): a',
      'FAIL b (1.5 s): b',
      '  at step "restart": boom',
      '  pending: stage 4 builds the prompt',
      'shake: 1 passed, 1 failed',
    ])
  })
})

describe('the studio chat list', () => {
  it('reads the chat ids of a session/list value', () => {
    expect(listedChats({ items: [{ sessionId: 's1' }, { sessionId: 's2' }] })).toEqual(['s1', 's2'])
    expect(() => listedChats({})).toThrow(/no items/u)
    expect(() => listedChats({ items: [{}] })).toThrow(/an item with no session id/u)
  })
})
