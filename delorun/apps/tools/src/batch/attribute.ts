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
}

/**
 * The suspects of one failing check.
 * @param failure - the failing check, with the specs and commits its log names.
 * @param lanes - the candidate's lanes, in batch order.
 * @returns the lanes, in batch order; empty when no lane's selection picks the check.
 */
export function suspectsFor(failure: FailedCheck, lanes: readonly LaneFacts[]): string[] {
  const named = new Set(lanes.filter(lane => (failure.paths ?? []).some(path => lane.paths.some(changed => namesPath(changed, path)))).map(lane => lane.name))
  const withNamed = (chosen: readonly string[]): string[] => lanes.map(lane => lane.name).filter(lane => chosen.includes(lane) || named.has(lane))
  const selecting = lanes.flatMap(lane => lane.selected.filter(check => check.id === failure.check).map(check => ({ lane: lane.name, scope: check.scope })))
  const reaching = selecting.filter(({ scope }) => scope === undefined || failure.specs.some(spec => scope.some(entry => spec.startsWith(entry))))
  if (failure.specs.length > 0 && reaching.length > 0) return withNamed(reaching.map(({ lane }) => lane))
  const contributing = lanes.filter(lane => failure.commits.some(id => lane.commits.some(commit => commit.startsWith(id))))
  if (contributing.length > 0) return withNamed(contributing.map(lane => lane.name))
  return withNamed(selecting.map(({ lane }) => lane))
}

/**
 * The suspects of each failing check.
 * @param failures - the failing checks.
 * @param lanes - the candidate's lanes, in batch order.
 * @returns one entry per failing check, in failure order.
 */
export function suspectsOf(failures: readonly FailedCheck[], lanes: readonly LaneFacts[]): Suspects[] {
  return failures.map(failure => ({ check: failure.check, lanes: suspectsFor(failure, lanes) }))
}

/**
 * The result of rerunning the failing checks on a candidate of some lanes: `inconclusive` when one of them was declined,
 * skipped or not selected there, so it neither passed nor failed; `unbuildable` when a lane does not apply without the others.
 */
export type TrialResult = 'passed' | 'failed' | 'inconclusive' | 'unbuildable'

/**
 * Find which lanes a failure belongs to among some suspects. The rules, in order:
 *
 * 1. With no suspect, the suspects do not explain the failure.
 * 2. When removing exactly one suspect makes every failing check pass, that lane is at fault.
 * 3. When removing any one of several suspects does, each of them is run alone on the trunk: those that fail alone are
 *    at fault; when none does, they fail together and are faulted as one group if the trunk with just them fails.
 * 4. When no single removal does, every suspect is removed at once. When that passes, each suspect runs alone on the
 *    trunk: those that fail alone are at fault; when none does, the suspects fail together if the trunk with just them
 *    fails. Otherwise the suspects do not explain the failure.
 * @param included - the candidate's lanes, in batch order.
 * @param suspects - each failing check's suspects.
 * @param trial - reruns the failing checks on the trunk with the given lanes, in batch order.
 * @returns the verdict, or `unexplained`.
 */
function narrowAmong(included: readonly string[], suspects: readonly Suspects[], trial: (lanes: readonly string[]) => TrialResult): Verdict | 'unexplained' {
  const all = included.filter(lane => suspects.some(entry => entry.lanes.includes(lane)))
  if (all.length === 0) return 'unexplained'
  const without = (removed: readonly string[]): string[] => included.filter(lane => !removed.includes(lane))
  const fault = (lanes: readonly string[], why: Fault['why']): Fault => ({ lanes: [...lanes], why, checks: suspects.filter(entry => entry.lanes.some(lane => lanes.includes(lane))).map(entry => entry.check) })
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
 * Find which lanes a failure belongs to. The trials must first fail on the whole candidate, or they do not reproduce
 * the failure and say nothing about the lanes. Then among the suspects ({@link narrowAmong}); when they do not explain
 * it, the failing checks run on the trunk itself. When they pass there, every lane of the candidate is a suspect and the
 * rules run once more. The failure is not attributable when the trials do not reproduce it, when the trunk itself fails
 * the checks or cannot run them, or when only every lane together explains it, which names no lane.
 * @param included - the candidate's lanes, in batch order.
 * @param suspects - each failing check's suspects.
 * @param trial - reruns the failing checks on the trunk with the given lanes, in batch order.
 * @returns the verdict.
 */
export function narrow(included: readonly string[], suspects: readonly Suspects[], trial: (lanes: readonly string[]) => TrialResult): Verdict {
  const checks = suspects.map(entry => entry.check)
  const unattributable: Verdict = { kind: 'not-attributable', checks, reason: 'unexplained' }
  if (trial(included) !== 'failed') return { kind: 'not-attributable', checks, reason: 'not-reproduced' }
  const among = narrowAmong(included, suspects, trial)
  if (among !== 'unexplained') return among
  if (trial([]) !== 'passed') return unattributable
  const everyLane = narrowAmong(included, suspects.map(entry => ({ check: entry.check, lanes: [...included] })), trial)
  if (everyLane === 'unexplained') return unattributable
  const all = (fault: Fault): boolean => fault.why === 'together' && included.every(lane => fault.lanes.includes(lane))
  return everyLane.kind === 'faulted' && everyLane.faults.some(all) ? unattributable : everyLane
}
