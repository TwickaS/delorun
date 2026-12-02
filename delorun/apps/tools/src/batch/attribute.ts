/**
 * Attribution: which lanes are suspects for a failing check, and which of them a failure belongs to, found by rerunning
 * only the failing checks on candidates without some lanes.
 *
 * A lane is a suspect for a check when the runner's selection over the lane's own changed paths picks the check. A test
 * lane's log that names failing spec files narrows the suspects to the lanes whose selection reaches those files, and a
 * range gate's log that names commits narrows them to the lanes that contributed those commits. A lane that changed a
 * file the log names is a suspect too, whatever its selection: a spec that scans the whole tree fails for a file another
 * lane's paths never select it for.
 *
 * @module @delorun/tools/batch/attribute
 */
import type { SelectedCheck } from './plan-source.ts'
import type { FailedCheck, Fault, Verdict } from './state.ts'

/** What attribution knows about one lane of a candidate. */
export interface LaneFacts {
  readonly name: string
  /** The checks the lane's own changed paths select in the merge tier. */
  readonly selected: readonly SelectedCheck[]
  /** The lane's commit ids, on the lane and on the candidate. */
  readonly commits: readonly string[]
  /** The paths the lane's own commits change. */
  readonly paths: readonly string[]
}

/**
 * Whether a path a lane changed is a path a log names: the same path, the changed path ending in the named one at a
 * directory boundary (a log names paths from its own working directory), or an absolute named path ending in the
 * changed one, so a root file such as `package.json` does not match every `<directory>/package.json`. A relative named
 * path over-matches on purpose: a log's bare `package.json` matches every lane that changed any `<directory>/package.json`,
 * since the log's working directory is unknown. That adds suspects, and so trials, but never a fault, which a trial
 * must show.
 * @param changed - the repository-relative path the lane changed.
 * @param named - the path the log names.
 * @returns true when they name one file.
 */
export function namesPath(changed: string, named: string): boolean {
  return changed === named || changed.endsWith(`/${named}`) || (named.startsWith('/') && named.endsWith(`/${changed}`))
}

/** The suspects of one failing check. */
export interface Suspects {
  readonly check: string
  /** The suspect lanes, in batch order. */
  readonly lanes: readonly string[]
  /** The suspects that changed a file the check's log names, in batch order: the first guess, tried before the others. */
  readonly guess?: readonly string[]
}

/**
 * The suspects of one failing check.
 * @param failure - the failing check, with the specs and commits its log names.
 * @param lanes - the candidate's lanes, in batch order.
 * @returns the lanes, in batch order; empty when no lane's selection picks the check.
 */
export function suspectsFor(failure: FailedCheck, lanes: readonly LaneFacts[]): string[] {
  const named = new Set(guessFor(failure, lanes))
  const withNamed = (chosen: readonly string[]): string[] => lanes.map(lane => lane.name).filter(lane => chosen.includes(lane) || named.has(lane))
  const selecting = lanes.flatMap(lane => lane.selected.filter(check => check.id === failure.check).map(check => ({ lane: lane.name, scope: check.scope })))
  const reaching = selecting.filter(({ scope }) => scope === undefined || failure.specs.some(spec => scope.some(entry => spec.startsWith(entry))))
  if (failure.specs.length > 0 && reaching.length > 0) return withNamed(reaching.map(({ lane }) => lane))
  const contributing = lanes.filter(lane => failure.commits.some(id => lane.commits.some(commit => commit.startsWith(id))))
  if (contributing.length > 0) return withNamed(contributing.map(lane => lane.name))
  return withNamed(selecting.map(({ lane }) => lane))
}

/**
 * The lanes that changed a file a failing check's log names.
 * @param failure - the failing check, with the paths its log names.
 * @param lanes - the candidate's lanes, in batch order.
 * @returns the lanes' names, in batch order.
 */
export function guessFor(failure: FailedCheck, lanes: readonly LaneFacts[]): string[] {
  return lanes.filter(lane => (failure.paths ?? []).some(path => lane.paths.some(changed => namesPath(changed, path)))).map(lane => lane.name)
}

/**
 * The suspects of each failing check.
 * @param failures - the failing checks.
 * @param lanes - the candidate's lanes, in batch order.
 * @returns one entry per failing check, in failure order.
 */
export function suspectsOf(failures: readonly FailedCheck[], lanes: readonly LaneFacts[]): Suspects[] {
  return failures.map(failure => ({ check: failure.check, lanes: suspectsFor(failure, lanes), guess: guessFor(failure, lanes) }))
}

/**
 * The result of rerunning a failing check on a candidate of some lanes: `inconclusive` when it was declined, skipped or
 * not selected there, so it neither passed nor failed; `unbuildable` when a lane does not apply without the others.
 */
export type TrialResult = 'passed' | 'failed' | 'inconclusive' | 'unbuildable'

/**
 * Reruns some failing checks on the trunk with the given lanes, in batch order, in one run.
 * @returns each check's result.
 */
export type Trial = (lanes: readonly string[], checks: readonly string[]) => ReadonlyMap<string, TrialResult>

/** One failing check's trial: the check rerun on the trunk with the given lanes. */
type CheckTrial = (lanes: readonly string[]) => TrialResult

/**
 * Find which lanes one check's failure belongs to among its suspects, by the rules that do not assume one culprit. The
 * rules, in order:
 *
 * 1. With no suspect, the suspects do not explain the failure.
 * 2. When removing exactly one suspect makes the check pass, that lane is at fault.
 * 3. When removing any one of several suspects does, each of them is run alone on the trunk: those that fail alone are
 *    at fault; when none does, they fail together and are faulted as one group if the trunk with just them fails.
 * 4. When no single removal does, every suspect is removed at once. When that passes, each suspect runs alone on the
 *    trunk: those that fail alone are at fault; when none does, the suspects fail together if the trunk with just them
 *    fails. Otherwise the suspects do not explain the failure.
 * @param included - the candidate's lanes, in batch order.
 * @param check - the failing check.
 * @param suspects - its suspects, in batch order.
 * @param trial - reruns the check on the trunk with the given lanes.
 * @returns the verdict, or `unexplained`.
 */
function narrowAmong(included: readonly string[], check: string, suspects: readonly string[], trial: CheckTrial): Verdict | 'unexplained' {
  const all = included.filter(lane => suspects.includes(lane))
  if (all.length === 0) return 'unexplained'
  const without = (removed: readonly string[]): string[] => included.filter(lane => !removed.includes(lane))
  const fault = (lanes: readonly string[], why: Fault['why']): Fault => ({ lanes: [...lanes], why, checks: [check] })
  const aloneOrTogether = (group: readonly string[]): Verdict | 'unexplained' => {
    const alone = group.filter(lane => trial([lane]) === 'failed')
    if (alone.length > 0) return { kind: 'faulted', faults: alone.map(lane => fault([lane], 'fails-alone')) }
    // Lanes fail together only when the trunk with just them fails.
    return trial(group) === 'failed' ? { kind: 'faulted', faults: [fault(group, 'together')] } : 'unexplained'
  }
  const fixers = all.filter(lane => trial(without([lane])) === 'passed')
  if (fixers.length === 1) return { kind: 'faulted', faults: [fault(fixers, 'removal-fixes')] }
  if (fixers.length > 1) return aloneOrTogether(fixers)
  if (trial(without(all)) !== 'passed') return 'unexplained'
  return aloneOrTogether(all)
}

/**
 * The rules that do not assume one culprit, for one check. The trials must first fail on the whole candidate, or they do
 * not reproduce the failure and say nothing about the lanes. Then among the suspects ({@link narrowAmong}); when they do
 * not explain it and the trunk itself passes the check, every lane of the candidate is a suspect and the rules run once
 * more. The failure is not attributable when the trials do not reproduce it, when the trunk itself fails the check or
 * cannot run it, or when only every lane together explains it, which names no lane.
 * @param included - the candidate's lanes, in batch order.
 * @param check - the failing check.
 * @param suspects - its suspects, in batch order.
 * @param trial - reruns the check on the trunk with the given lanes.
 * @returns the verdict.
 */
function narrowByRemoval(included: readonly string[], check: string, suspects: readonly string[], trial: CheckTrial): Verdict {
  const unattributable: Verdict = { kind: 'not-attributable', checks: [check], reason: 'unexplained' }
  if (trial(included) !== 'failed') return { kind: 'not-attributable', checks: [check], reason: 'not-reproduced' }
  const among = narrowAmong(included, check, suspects, trial)
  if (among !== 'unexplained') return among
  if (trial([]) !== 'passed') return unattributable
  const everyLane = narrowAmong(included, check, included, trial)
  if (everyLane === 'unexplained') return unattributable
  const all = (fault: Fault): boolean => fault.why === 'together' && included.every(lane => fault.lanes.includes(lane))
  return everyLane.kind === 'faulted' && everyLane.faults.some(all) ? unattributable : everyLane
}

/**
 * Bisect one check's suspects for the lane that fails it alone on the trunk, assuming one culprit: the guess first, as a
 * group, then halves. The trunk with a group of suspects fails when the culprit is among them, so a group that fails is
 * kept and one that passes leaves the others; the last suspect is run alone unless it already was. A lane that fails
 * alone is only a candidate culprit: {@link narrow} faults it when the whole candidate without it passes.
 * @param check - the failing check, with its suspects.
 * @param trial - reruns the check on the trunk with the given lanes.
 * @returns the lane that fails alone, or `undefined` when a trial says nothing about the lanes (inconclusive,
 *   unbuildable), or the last suspect passes alone: lanes that fail only together, or one that needs a lane that is
 *   not a suspect.
 */
function bisect(check: Suspects, trial: CheckTrial): string | undefined {
  let candidates = [...check.lanes]
  // The last group that failed, when it was a single lane.
  let failedAlone: string | undefined
  const keep = (group: readonly string[]): boolean | undefined => {
    const result = trial(group)
    if (result === 'failed') {
      candidates = [...group]
      failedAlone = group.length === 1 ? group[0] : undefined
      return true
    }
    if (result !== 'passed') return undefined
    candidates = candidates.filter(lane => !group.includes(lane))
    failedAlone = undefined
    return false
  }
  const guess = (check.guess ?? []).filter(lane => candidates.includes(lane))
  if (guess.length > 0 && guess.length < candidates.length && keep(guess) === undefined) return undefined
  while (candidates.length > 1) {
    if (keep(candidates.slice(0, Math.ceil(candidates.length / 2))) === undefined) return undefined
  }
  const [last] = candidates
  if (last === undefined) return undefined
  return failedAlone === last || trial([last]) === 'failed' ? last : undefined
}

/**
 * Merge the faults of several checks: a group faulted for several checks is reported once, under the reason of the
 * first check that faulted it, and a later group that shares a lane with an earlier one is left out, since each lane has
 * one report. The check it was faulted for is narrowed again in the next round, on a candidate without the earlier
 * group, if it still fails there.
 * @param faults - the faults, in check order.
 * @returns the merged faults.
 */
function mergeFaults(faults: readonly Fault[]): Fault[] {
  const merged: Fault[] = []
  for (const fault of faults) {
    const same = merged.find(found => found.lanes.join(',') === fault.lanes.join(','))
    if (same !== undefined) same.checks.push(...fault.checks.filter(check => !same.checks.includes(check)))
    else if (!merged.some(found => found.lanes.some(lane => fault.lanes.includes(lane)))) merged.push({ ...fault, checks: [...fault.checks] })
  }
  return merged
}

/**
 * Find which lanes a failure belongs to. Each failing check is narrowed on its own, since two lanes can each break a
 * different check, and the faults are the union ({@link mergeFaults}). A check's suspects are bisected ({@link bisect});
 * the lane the bisection names is at fault when the whole candidate without it passes the check, so the lane both
 * fails the check alone on the trunk and is what the candidate fails it for. A check with no suspect, whose bisection
 * names no lane, or whose candidate still fails without that lane (another culprit of the same check, a lane that fails
 * alone only for want of another, the trunk itself failing) falls back to the rules that do not assume one culprit
 * ({@link narrowByRemoval}). A set of lanes is tried once per check.
 * @param included - the candidate's lanes, in batch order.
 * @param suspects - each failing check's suspects.
 * @param trial - reruns failing checks on the trunk with the given lanes, in batch order.
 * @returns the verdict: the faults of every check that has one, otherwise not attributable, `not-reproduced` only when no
 *   check's failure came back.
 */
export function narrow(included: readonly string[], suspects: readonly Suspects[], trial: Trial): Verdict {
  const checks = suspects.map(entry => entry.check)
  const seen = new Map<string, TrialResult>()
  const key = (lanes: readonly string[], check: string): string => `${check}\n${lanes.join(',')}`
  const of = (check: string): CheckTrial => lanes => {
    const ordered = included.filter(lane => lanes.includes(lane))
    if (!seen.has(key(ordered, check))) seen.set(key(ordered, check), trial(ordered, [check]).get(check) ?? 'inconclusive')
    return seen.get(key(ordered, check)) ?? 'inconclusive'
  }
  const verdicts = suspects.map((entry): Verdict => {
    const lanes = included.filter(lane => entry.lanes.includes(lane))
    const check = of(entry.check)
    const culprit = lanes.length > 0 ? bisect({ ...entry, lanes }, check) : undefined
    if (culprit !== undefined && check(included.filter(lane => lane !== culprit)) === 'passed') {
      return { kind: 'faulted', faults: [{ lanes: [culprit], why: 'fails-alone', checks: [entry.check] }] }
    }
    return narrowByRemoval(included, entry.check, lanes, check)
  })
  const faults = mergeFaults(verdicts.flatMap(verdict => verdict.kind === 'faulted' ? verdict.faults : []))
  if (faults.length > 0) return { kind: 'faulted', faults }
  const reproduced = verdicts.some(verdict => verdict.kind === 'not-attributable' && verdict.reason !== 'not-reproduced')
  return { kind: 'not-attributable', checks, reason: reproduced ? 'unexplained' : 'not-reproduced' }
}
