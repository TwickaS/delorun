/**
 * Attribution: the suspects of a failing check from the selection, the failing specs and the named commits, and the
 * narrowing rules over a stand-in trial.
 */
import { describe, expect, it } from 'vitest'
import { guessFor, namesPath, narrow, suspectsFor, suspectsOf, type LaneFacts, type Trial, type TrialResult } from '../../src/batch/attribute.ts'
import { namedPaths } from '../../src/batch/logs.ts'
import type { FailedCheck } from '../../src/batch/state.ts'

/**
 * A failing check.
 * @param check - its id.
 * @param more - the specs and commits its log names.
 * @returns the failure.
 */
function failure(check: string, more: Partial<FailedCheck> = {}): FailedCheck {
  return { check, reason: null, logPath: null, excerpt: [], specs: [], commits: [], ...more }
}

const lanes: LaneFacts[] = [
  { name: 'a', selected: [{ id: 'tests:fork', scope: ['delorun/apps/a/'] }, { id: 'gates:dco' }], commits: ['aaaa1111aaaa'], paths: ['delorun/apps/a/src/a.ts'] },
  { name: 'b', selected: [{ id: 'tests:fork', scope: ['delorun/apps/b/'] }, { id: 'gates:dco' }], commits: ['bbbb2222bbbb'], paths: ['delorun/apps/b/src/b.ts'] },
  { name: 'wide', selected: [{ id: 'tests:fork' }, { id: 'gates:dco' }], commits: ['cccc3333cccc'], paths: ['package.json'] },
  { name: 'docs', selected: [{ id: 'docs-site' }], commits: ['dddd4444dddd'], paths: ['delorun/apps/tools/src/compat-bench/privacy/canaries.ts'] },
]

describe('suspectsFor', () => {
  it('takes the lanes whose selection picks the check', () => {
    expect(suspectsFor(failure('tests:fork'), lanes)).toEqual(['a', 'b', 'wide'])
    expect(suspectsFor(failure('nothing'), lanes)).toEqual([])
  })

  it('narrows a test lane to the lanes that reach its failing specs, an unscoped run included', () => {
    expect(suspectsFor(failure('tests:fork', { specs: ['delorun/apps/b/tests/x.spec.ts'] }), lanes)).toEqual(['b', 'wide'])
  })

  it('narrows a range gate to the lanes that contributed a named commit', () => {
    expect(suspectsFor(failure('gates:dco', { commits: ['bbbb222'] }), lanes)).toEqual(['b'])
    expect(suspectsFor(failure('gates:dco', { commits: ['ffff999'] }), lanes)).toEqual(['a', 'b', 'wide'])
  })

  it('falls back to the selection when no lane reaches a named spec', () => {
    const scoped = lanes.filter(lane => lane.name !== 'wide')
    expect(suspectsFor(failure('tests:fork', { specs: ['delorun/apps/z/tests/x.spec.ts'] }), scoped)).toEqual(['a', 'b'])
  })

  it('adds a lane whose changed file the log names, whatever its selection picks', () => {
    const named = failure('tests:fork', { specs: ['delorun/packages/contract-home-layout/tests/home-entries.spec.ts'], paths: ['apps/tools/src/compat-bench/privacy/canaries.ts'] })
    expect(suspectsFor(named, lanes)).toEqual(['wide', 'docs'])
    expect(suspectsFor(failure('gates:dco', { commits: ['bbbb222'], paths: ['/home/x/delorun/apps/a/src/a.ts'] }), lanes)).toEqual(['a', 'b'])
    // A state recorded before paths were read names none.
    expect(suspectsFor(failure('docs-site'), lanes)).toEqual(['docs'])
  })

  it('makes a root file\'s lane a suspect only for an absolute path the log names', () => {
    const root: LaneFacts = { name: 'root', selected: [], commits: ['eeee5555eeee'], paths: ['package.json'] }
    expect(suspectsFor(failure('tests:fork', { paths: namedPaths('Error reading /work/wt/package.json') }), [root])).toEqual(['root'])
    expect(suspectsFor(failure('tests:fork', { paths: namedPaths('Error reading packages/x/package.json') }), [root])).toEqual([])
  })

  it('matches a named path as the same file at a directory boundary', () => {
    expect(namesPath('delorun/apps/a/src/a.ts', 'apps/a/src/a.ts')).toBe(true)
    expect(namesPath('delorun/apps/a/src/a.ts', '/work/delorun/apps/a/src/a.ts')).toBe(true)
    expect(namesPath('delorun/apps/a/src/a.ts', 'pps/a/src/a.ts')).toBe(false)
    expect(namesPath('delorun/apps/a/src/a.ts', 'delorun/apps/a/src/b.ts')).toBe(false)
  })

  it('lists each failing check\'s suspects, and the lanes that changed a file its log names as the guess', () => {
    expect(suspectsOf([failure('docs-site'), failure('tests:fork', { specs: ['delorun/apps/a/tests/x.spec.ts'] })], lanes)).toEqual([{ check: 'docs-site', lanes: ['docs'], guess: [] }, { check: 'tests:fork', lanes: ['a', 'wide'], guess: [] }])
    expect(guessFor(failure('tests:fork', { paths: ['apps/b/src/b.ts', '/work/package.json'] }), lanes)).toEqual(['b', 'wide'])
  })
})

/**
 * A stand-in trial that records each run as `<checks>@<lanes>`.
 * @param fails - decides one check's result on the trunk with some lanes.
 * @returns the trial and its record.
 */
function trialOf(fails: (lanes: readonly string[], check: string) => TrialResult): { trial: Trial, seen: string[] } {
  const seen: string[] = []
  return { seen, trial: (candidate, checks) => { seen.push(`${checks.join(',')}@${candidate.join(',')}`); return new Map(checks.map(check => [check, fails(candidate, check)])) } }
}

/**
 * A check that fails on the trunk whenever one of some lanes is present.
 * @param culprits - the lanes that break it.
 * @returns whether the lanes fail it.
 */
function brokenBy(...culprits: string[]): (lanes: readonly string[]) => TrialResult {
  return lanes => lanes.some(lane => culprits.includes(lane)) ? 'failed' : 'passed'
}

const all = ['a', 'b', 'c']
const everyone = [{ check: 'x', lanes: all }]

describe('narrow', () => {
  it('reports a check with no suspect as not attributable when the trunk itself fails it', () => {
    const { trial, seen } = trialOf(() => 'failed')
    expect(narrow(all, [{ check: 'x', lanes: [] }], trial)).toEqual({ kind: 'not-attributable', checks: ['x'], reason: 'unexplained' })
    expect(seen).toEqual(['x@a,b,c', 'x@'])
  })

  it('bisects a check\'s suspects on the trunk and faults the lane that fails alone when the candidate passes without it', () => {
    const { trial, seen } = trialOf(brokenBy('c'))
    expect(narrow(all, everyone, trial)).toEqual({ kind: 'faulted', faults: [{ lanes: ['c'], why: 'fails-alone', checks: ['x'] }] })
    // The first half passes, so the culprit is the other half, which runs alone; the candidate without it is that half.
    expect(seen).toEqual(['x@a,b', 'x@c'])
  })

  it('does not run a lane alone again when the last half that failed was that lane', () => {
    const { trial, seen } = trialOf(brokenBy('a'))
    expect(narrow(all, everyone, trial)).toEqual({ kind: 'faulted', faults: [{ lanes: ['a'], why: 'fails-alone', checks: ['x'] }] })
    expect(seen).toEqual(['x@a,b', 'x@a', 'x@b,c'])
  })

  it('does not fault a lane that fails alone when the candidate still fails without it', () => {
    // x fails alone for want of w, which the candidate has; z is what the candidate fails for.
    const { trial } = trialOf(lanes => (lanes.includes('x') && !lanes.includes('w')) || lanes.includes('z') ? 'failed' : 'passed')
    expect(narrow(['w', 'x', 'z'], [{ check: 'c', lanes: ['x', 'z'] }], trial)).toEqual({ kind: 'faulted', faults: [{ lanes: ['z'], why: 'removal-fixes', checks: ['c'] }] })
  })

  it('names two lanes that break two different checks in at most 2 log2 n + 4 trials', () => {
    const many = Array.from({ length: 29 }, (_, index) => `l${String(index).padStart(2, '0')}`)
    const { trial, seen } = trialOf((lanes, check) => brokenBy(check === 'x' ? 'l07' : 'l20')(lanes))
    const verdict = narrow(many, [{ check: 'x', lanes: many }, { check: 'y', lanes: many }], trial)
    expect(verdict).toEqual({ kind: 'faulted', faults: [{ lanes: ['l07'], why: 'fails-alone', checks: ['x'] }, { lanes: ['l20'], why: 'fails-alone', checks: ['y'] }] })
    expect(seen.length).toBeLessThanOrEqual(2 * Math.ceil(Math.log2(many.length)) + 4)
    // A wrong guess for each check costs one trial each.
    const guessed = trialOf((lanes, check) => brokenBy(check === 'x' ? 'l07' : 'l20')(lanes))
    expect(narrow(many, [{ check: 'x', lanes: many, guess: ['l01'] }, { check: 'y', lanes: many, guess: ['l02', 'l03'] }], guessed.trial)).toEqual(verdict)
    expect(guessed.seen.length).toBeLessThanOrEqual(2 * Math.ceil(Math.log2(many.length)) + 6)
  })

  it('tries the lanes that changed a file the log names first, alone on the trunk', () => {
    const { trial, seen } = trialOf(brokenBy('c'))
    expect(narrow(all, [{ check: 'x', lanes: all, guess: ['c'] }], trial)).toEqual({ kind: 'faulted', faults: [{ lanes: ['c'], why: 'fails-alone', checks: ['x'] }] })
    expect(seen).toEqual(['x@c', 'x@a,b'])
  })

  it('bisects the other suspects when the guess passes', () => {
    const { trial, seen } = trialOf(brokenBy('c'))
    expect(narrow(all, [{ check: 'x', lanes: all, guess: ['a'] }], trial)).toEqual({ kind: 'faulted', faults: [{ lanes: ['c'], why: 'fails-alone', checks: ['x'] }] })
    expect(seen).toEqual(['x@a', 'x@b', 'x@c', 'x@a,b'])
  })

  it('still names a pair that fails only together, by the rules that do not assume one culprit', () => {
    const { trial } = trialOf(lanes => lanes.includes('a') && lanes.includes('b') ? 'failed' : 'passed')
    expect(narrow(all, everyone, trial)).toEqual({ kind: 'faulted', faults: [{ lanes: ['a', 'b'], why: 'together', checks: ['x'] }] })
    // Split across the halves, too.
    const split = trialOf(lanes => lanes.includes('a') && lanes.includes('c') ? 'failed' : 'passed')
    expect(narrow(all, everyone, split.trial)).toEqual({ kind: 'faulted', faults: [{ lanes: ['a', 'c'], why: 'together', checks: ['x'] }] })
  })

  it('names both lanes that break the same check: the candidate still fails without the first', () => {
    const { trial } = trialOf(brokenBy('a', 'c'))
    expect(narrow(all, everyone, trial)).toEqual({ kind: 'faulted', faults: [{ lanes: ['a'], why: 'fails-alone', checks: ['x'] }, { lanes: ['c'], why: 'fails-alone', checks: ['x'] }] })
  })

  it('falls back when a trial in the middle of the bisection says nothing', () => {
    const { trial } = trialOf(lanes => lanes.join(',') === 'a,b' ? 'inconclusive' : brokenBy('c')(lanes))
    expect(narrow(all, everyone, trial)).toEqual({ kind: 'faulted', faults: [{ lanes: ['c'], why: 'fails-alone', checks: ['x'] }] })
  })

  it('reports one fault for a lane that breaks two checks, under the first check\'s reason', () => {
    const { trial } = trialOf(brokenBy('b'))
    expect(narrow(all, [{ check: 'x', lanes: all }, { check: 'y', lanes: ['b', 'c'] }], trial)).toEqual({ kind: 'faulted', faults: [{ lanes: ['b'], why: 'fails-alone', checks: ['x', 'y'] }] })
    // y fails only with b and another lane, so its own reason would be the removal.
    const mixed = trialOf((lanes, check) => check === 'x' ? brokenBy('b')(lanes) : lanes.includes('b') && lanes.length > 1 ? 'failed' : 'passed')
    expect(narrow(all, [{ check: 'x', lanes: all }, { check: 'y', lanes: ['b'] }], mixed.trial)).toEqual({ kind: 'faulted', faults: [{ lanes: ['b'], why: 'fails-alone', checks: ['x', 'y'] }] })
  })

  it('leaves out a later group that shares a lane with an earlier one, for the next round', () => {
    const { trial } = trialOf((lanes, check) => check === 'x' ? brokenBy('a')(lanes) : lanes.includes('a') && lanes.includes('b') ? 'failed' : 'passed')
    expect(narrow(all, [{ check: 'x', lanes: all }, { check: 'y', lanes: all }], trial)).toEqual({ kind: 'faulted', faults: [{ lanes: ['a'], why: 'fails-alone', checks: ['x'] }] })
  })

  it('faults the lanes of one check even when another check fails on the trunk itself', () => {
    const { trial } = trialOf((lanes, check) => check === 'y' ? 'failed' : brokenBy('b')(lanes))
    expect(narrow(all, [{ check: 'x', lanes: all }, { check: 'y', lanes: all }], trial)).toEqual({ kind: 'faulted', faults: [{ lanes: ['b'], why: 'fails-alone', checks: ['x'] }] })
  })

  it('reports a failure the trials do not reproduce on the whole candidate as not attributable', () => {
    const { trial, seen } = trialOf(() => 'passed')
    expect(narrow(all, everyone, trial)).toEqual({ kind: 'not-attributable', checks: ['x'], reason: 'not-reproduced' })
    // The bisection names no lane, so the other rules run, and they start on the whole candidate.
    expect(seen).toEqual(['x@a,b', 'x@c', 'x@a,b,c'])
    const twice = trialOf((_lanes, check) => check === 'y' ? 'failed' : 'passed')
    expect(narrow(all, [...everyone, { check: 'y', lanes: all }], twice.trial)).toEqual({ kind: 'not-attributable', checks: ['x', 'y'], reason: 'unexplained' })
  })

  it('faults no group the trunk with just them passes, nor every lane at once', () => {
    const { trial } = trialOf(lanes => lanes.includes('a') && lanes.includes('b') && lanes.includes('c') ? 'failed' : 'passed')
    expect(narrow(all, [{ check: 'x', lanes: ['a', 'b'] }], trial)).toEqual({ kind: 'not-attributable', checks: ['x'], reason: 'unexplained' })
    // With every lane a suspect from the start, the three together are the evidence.
    expect(narrow(all, everyone, trial)).toEqual({ kind: 'faulted', faults: [{ lanes: ['a', 'b', 'c'], why: 'together', checks: ['x'] }] })
  })

  it('makes every lane a suspect when the trunk itself passes what the suspects do not explain', () => {
    const { trial } = trialOf(brokenBy('c'))
    expect(narrow(all, [{ check: 'x', lanes: ['a'] }], trial)).toEqual({ kind: 'faulted', faults: [{ lanes: ['c'], why: 'removal-fixes', checks: ['x'] }] })
  })

  it('counts an inconclusive trial as no evidence, and blames the trunk only when it is inconclusive there too', () => {
    const { trial } = trialOf(lanes => lanes.includes('b') ? 'failed' : 'inconclusive')
    expect(narrow(all, [{ check: 'x', lanes: ['b'] }], trial)).toEqual({ kind: 'not-attributable', checks: ['x'], reason: 'unexplained' })
    const fixed = trialOf(lanes => lanes.includes('b') ? 'failed' : lanes.length === 0 ? 'passed' : 'inconclusive')
    expect(narrow(all, [{ check: 'x', lanes: ['a'] }], fixed.trial)).toEqual({ kind: 'faulted', faults: [{ lanes: ['b'], why: 'fails-alone', checks: ['x'] }] })
  })

  it('falls back when a half cannot be built, and counts a lane that does not apply alone as not failing alone', () => {
    const { trial } = trialOf(lanes => lanes.length === 1 ? 'unbuildable' : lanes.includes('a') && lanes.includes('b') ? 'failed' : 'passed')
    expect(narrow(all, everyone, trial)).toEqual({ kind: 'faulted', faults: [{ lanes: ['a', 'b'], why: 'together', checks: ['x'] }] })
  })

  it('reports a failure that persists without every suspect and on the trunk as not attributable', () => {
    const { trial } = trialOf(() => 'failed')
    expect(narrow(all, [{ check: 'x', lanes: ['a'] }], trial)).toEqual({ kind: 'not-attributable', checks: ['x'], reason: 'unexplained' })
  })
})
