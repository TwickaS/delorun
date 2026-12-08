import { describe, expect, it } from 'vitest'
import { checksFromReport, FAILURE_EXCERPT_CHARS, FAULT_SCHEMA, offeredChecks, parseScenarioList, rejectionOf, remainingScenarios, setRunFromReport, summarise, summaryText, type ChecksResult, type FaultLine, type SetRun } from '../src/faults/results.ts'
import { REPORT_SCHEMA, type ScenarioOutcome, type ShakeReport } from '../src/report.ts'

function scenario(id: string, failure?: { step: string, message: string }): ScenarioOutcome {
  return { id, title: id, outcome: failure === undefined ? 'passed' : 'failed', ...failure === undefined ? {} : { failure }, pending: [], prompts: { declared: 0, met: 0 }, model: { turnRequests: 1, unscripted: 0 }, milliseconds: 10 }
}

function report(scenarios: ScenarioOutcome[], status: ShakeReport['status'] = 'completed', error?: ShakeReport['error']): ShakeReport {
  return { schema: REPORT_SCHEMA, commit: 'c', startedAt: '2026-12-08T00:00:00.000Z', sets: ['pr'], status, ...error === undefined ? {} : { error }, warnings: [], scenarios }
}

function fault(id: string, extra: Partial<FaultLine>): FaultLine {
  return { schema: FAULT_SCHEMA, kind: 'fault', id, patch: { file: `${id}.patch`, sha256: 'x' }, base: 'b', startedAt: 's', milliseconds: 1, sets: [], ...extra }
}

const caught = (set: string, confirmed = true): SetRun => ({ set, selection: [set], status: 'caught', failures: [{ scenario: 'a', step: 's', message: 'm' }], milliseconds: 1, confirmed })
const missed = (set: string): SetRun => ({ set, selection: [set], status: 'missed', failures: [], milliseconds: 1 })
const lane = (failed: string[] = []): ChecksResult => ({ tier: 'lane', code: failed.length === 0 ? 0 : 1, failed: failed.map(check => ({ check, reason: null, excerpt: null })), declined: [] })

describe('the planted-fault results', () => {
  it('reads the scenarios and their sets from shake --list', () => {
    const listing = parseScenarioList('restart-keeps-chats [pr, nightly]: A restart keeps chats\nchat-knows [pr]: A chat: knows\ninstall-trust [nightly]: Trust\nnot a scenario line\n')
    expect(listing).toEqual([{ id: 'restart-keeps-chats', sets: ['pr', 'nightly'] }, { id: 'chat-knows', sets: ['pr'] }, { id: 'install-trust', sets: ['nightly'] }])
    expect(remainingScenarios(listing, 'nightly', new Set(['restart-keeps-chats', 'chat-knows']))).toEqual(['install-trust'])
  })

  it('makes a set run from a shake report: a failed scenario is a catch, a harness error is not a miss', () => {
    expect(setRunFromReport('pr', ['pr'], report([scenario('a'), scenario('b', { step: 'the answer', message: 'no answer' })]), 5)).toEqual({
      set: 'pr', selection: ['pr'], status: 'caught', failures: [{ scenario: 'b', step: 'the answer', message: 'no answer' }], milliseconds: 5,
    })
    expect(setRunFromReport('pr', ['pr'], report([scenario('a')]), 5).status).toBe('missed')
    expect(setRunFromReport('pr', ['pr'], report([], 'error', { step: 'install', message: 'no launcher' }), 5)).toMatchObject({ status: 'error', error: 'install: no launcher' })
    expect(setRunFromReport('pr', ['pr'], report([scenario('a')], 'interrupted'), 5).status).toBe('interrupted')
  })

  it('reads the failed and declined checks from the check runner\'s report, and refuses a fault a typecheck, lint or build caught', () => {
    const checks = checksFromReport({ checks: [
      { check: 'gates:licence', status: 'passed', reason: null },
      { check: 'tests:fork', status: 'failed', reason: '1 failed', firstFailure: `${'x'.repeat(FAILURE_EXCERPT_CHARS)}FAIL restart-route.spec.ts` },
      { check: 'typecheck:upstream', status: 'declined', reason: 'memory' },
    ] }, 'lane', 1)
    expect(checks).toEqual({ tier: 'lane', code: 1, failed: [{ check: 'tests:fork', reason: '1 failed', excerpt: `${'x'.repeat(FAILURE_EXCERPT_CHARS - 26)}FAIL restart-route.spec.ts` }], declined: ['typecheck:upstream'] })
    expect(rejectionOf(checks)).toBeUndefined()
    expect(rejectionOf({ ...checks, failed: [...checks.failed, { check: 'typecheck:delorun:shake', reason: null, excerpt: null }, { check: 'lint', reason: null, excerpt: null }] })).toEqual({ at: 'typecheck', detail: 'typecheck:delorun:shake' })
    expect(rejectionOf({ ...checks, failed: [{ check: 'build:artifacts', reason: null, excerpt: null }] })).toEqual({ at: 'build', detail: 'build:artifacts' })
    expect(() => checksFromReport({}, 'lane', 0)).toThrow(/no checks/u)
  })

  it('builds only what the check runner\'s catalogue offers, since it offers a build only when one is due', () => {
    const lines = [
      'delorun checks (catalogue): 269 checks',
      '  build:artifacts: Upstream\'s runtime bundles (`pnpm run build:artifacts`): 2 reason(s)',
      '      runs: pnpm run --silent build:artifacts',
      '  build:delorun (after build:artifacts): Delorun\'s built packages',
      '  gates:licence: Delorun packages are MIT',
    ]
    expect(offeredChecks(lines, ['build:artifacts', 'build:delorun'])).toEqual(['build:artifacts', 'build:delorun'])
    expect(offeredChecks(lines.filter(line => !line.includes('build:artifacts:')), ['build:artifacts', 'build:delorun'])).toEqual(['build:delorun'])
    expect(offeredChecks(['  gates:licence: x'], ['build:artifacts'])).toEqual([])
  })

  it('counts caught by pr, caught by the checks and landed, with the nightly catches of landed faults beside', () => {
    const summary = summarise([
      { schema: FAULT_SCHEMA, kind: 'baseline', round: 1, base: 'b', startedAt: 's', milliseconds: 1, sets: [missed('pr')] },
      fault('f1', { checks: lane(), sets: [caught('pr')] }),
      fault('f2', { checks: lane(['tests:fork']), sets: [missed('pr'), missed('nightly')] }),
      fault('f3', { checks: lane(), sets: [missed('pr'), caught('nightly')] }),
      fault('f4', { checks: lane(), sets: [missed('pr'), missed('nightly')] }),
      fault('f5', { rejected: { at: 'typecheck', detail: 'typecheck:upstream' }, sets: [] }),
      fault('f6', { checks: lane(), sets: [caught('pr', false)] }),
      fault('f7', { checks: lane(), sets: [{ set: 'pr', selection: ['pr'], status: 'error', failures: [], error: 'install', milliseconds: 1 }] }),
      // A fault run again (--resume after a fix to the runner) counts once, by its last line.
      fault('f4', { checks: lane(), sets: [caught('pr')] }),
    ])
    expect(summary).toEqual({ faults: 7, rejected: 1, caughtByPr: 2, caughtByChecks: 1, caughtByChecksFirst: 0, landed: 1, landedCaughtByNightly: 1, undecided: 2, checkTiers: ['lane'], landedIds: ['f3'] })
    expect(summaryText(summary)).toEqual([
      'faults: 7 (1 rejected, 2 undecided)',
      'caught by pr: 2',
      'caught by the lane tier\'s checks, not by pr: 1',
      'caught first by the lane tier\'s checks, pr not run: 0',
      'landed: 1 (f3); nightly caught 1 of them',
    ])
  })
})
