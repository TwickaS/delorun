/**
 * The planted-fault round's results (PLAN.md §7, stage 2's twenty faults): one JSON line per fault or baseline round,
 * read from the shake reports and the check runner's report, and the three numbers the round records. A fault is caught
 * by `pr` when the `pr` set fails on it and fails again on the rerun; caught by the checks when `pr` missed it and a
 * check of the runner's tier failed; and landed when neither caught it, even when `nightly` did, because the nightly runs
 * after a pull request lands.
 *
 * @module @delorun/shake/faults/results
 */
import type { ShakeReport } from '../report.ts'

/** The result lines' schema. */
export const FAULT_SCHEMA = 'delorun.shake-fault/1'

/** The step a fault was refused at, before any set ran: a fault the compiler or lint catches proves nothing. */
export type RejectedAt = 'apply' | 'install' | 'commit' | 'typecheck' | 'lint' | 'build'

/** A check the runner's report says failed. */
export interface CheckFailure {
  readonly check: string
  /** The runner's reason, such as the first failure. */
  readonly reason: string | null
  /**
   * The end of the runner's excerpt of the check's first failure, at most {@link FAILURE_EXCERPT_CHARS} characters, so
   * a catch can be told from a failure the base already has once the worktree has moved on.
   */
  readonly excerpt: string | null
}

/** The most of a failed check's excerpt a result line keeps. */
export const FAILURE_EXCERPT_CHARS = 1500

/** What the check runner said about a fault's commit. */
export interface ChecksResult {
  /** The gate tier the checks ran at. */
  readonly tier: 'lane' | 'merge'
  /** The run's exit code, or null when a signal ended it. */
  readonly code: number | null
  readonly failed: readonly CheckFailure[]
  /** Checks the host declined to run, such as a typecheck that needs more memory than the run was given. */
  readonly declined: readonly string[]
  /**
   * Under the first catch, whether the failed checks failed again when they ran once more on their own; absent when
   * they did not run again.
   */
  readonly confirmed?: boolean
}

/** A scenario that failed in a set. */
export interface ScenarioFailure {
  readonly scenario: string
  readonly step: string
  readonly message: string
}

/** One shake run of a fault or a baseline round. */
export interface SetRun {
  /** The set the run stands for: `pr`, `nightly` or another name given on the command line. */
  readonly set: string
  /** What was passed to `--set`: the set itself, or the scenario ids left once earlier sets ran. */
  readonly selection: readonly string[]
  /** `caught` when a scenario failed, `missed` when every one passed, `error` when the harness failed. */
  readonly status: 'caught' | 'missed' | 'error' | 'interrupted'
  readonly failures: readonly ScenarioFailure[]
  /** The harness error, when the status is `error`. */
  readonly error?: string
  readonly milliseconds: number
  /** For a catch: whether a rerun of the failed scenarios failed again in one of them. */
  readonly confirmed?: boolean
}

/** One planted fault's result. */
export interface FaultLine {
  readonly schema: typeof FAULT_SCHEMA
  readonly kind: 'fault'
  /** The patch's file name without `.patch`. */
  readonly id: string
  readonly patch: { readonly file: string, readonly sha256: string }
  /** The commit the fault was planted on. */
  readonly base: string
  /** The fault's commit in the throwaway worktree, once it was made. */
  readonly commit?: string
  readonly startedAt: string
  readonly milliseconds: number
  /** Where the fault was refused, and why, when it was. */
  readonly rejected?: { readonly at: RejectedAt, readonly detail: string }
  readonly checks?: ChecksResult
  readonly sets: readonly SetRun[]
  /**
   * The round stopped at the first confirmed catch: the checks caught the fault, so neither the build nor any set ran.
   * Absent when the later layers ran.
   */
  readonly stoppedAtChecks?: true
}

/** One run of the unplanted base. */
export interface BaselineLine {
  readonly schema: typeof FAULT_SCHEMA
  readonly kind: 'baseline'
  /** The round, from 1. */
  readonly round: number
  readonly base: string
  readonly startedAt: string
  readonly milliseconds: number
  readonly sets: readonly SetRun[]
}

/** A result line. */
export type ResultLine = FaultLine | BaselineLine

/** A scenario as `shake --list` prints it. */
export interface ListedScenario {
  readonly id: string
  readonly sets: readonly string[]
}

/**
 * Read `shake --list`'s lines: `<id> [<set>, <set>]: <title>`.
 * @param text - its standard output.
 * @returns the scenarios, in order.
 */
export function parseScenarioList(text: string): ListedScenario[] {
  const scenarios: ListedScenario[] = []
  for (const line of text.split('\n')) {
    const match = /^(\S+) \[([^\]]*)\]: /u.exec(line)
    if (match?.[1] === undefined || match[2] === undefined) continue
    scenarios.push({ id: match[1], sets: match[2].split(',').map(set => set.trim()).filter(set => set !== '') })
  }
  return scenarios
}

/**
 * The scenarios of a set that have not run yet.
 * @param listing - every scenario and its sets.
 * @param set - the set.
 * @param ran - the ids already run.
 * @returns the ids left, in listing order.
 */
export function remainingScenarios(listing: readonly ListedScenario[], set: string, ran: ReadonlySet<string>): string[] {
  return listing.filter(scenario => scenario.sets.includes(set) && !ran.has(scenario.id)).map(scenario => scenario.id)
}

/**
 * A set run from its shake report.
 * @param set - the set it stands for.
 * @param selection - what was passed to `--set`.
 * @param report - the report.
 * @param milliseconds - how long the run took.
 * @returns the run.
 */
export function setRunFromReport(set: string, selection: readonly string[], report: ShakeReport, milliseconds: number): SetRun {
  const failures = report.scenarios.flatMap(scenario => scenario.outcome === 'failed'
    ? [{ scenario: scenario.id, step: scenario.failure?.step ?? 'unknown', message: scenario.failure?.message ?? '' }]
    : [])
  if (report.status === 'interrupted') return { set, selection, status: 'interrupted', failures, milliseconds }
  if (failures.length > 0) return { set, selection, status: 'caught', failures, milliseconds }
  if (report.status === 'error') return { set, selection, status: 'error', failures, error: `${report.error?.step ?? 'unknown'}: ${report.error?.message ?? ''}`, milliseconds }
  return { set, selection, status: 'missed', failures, milliseconds }
}

/**
 * The checks result from the check runner's `report.json`.
 * @param json - the parsed report.
 * @param tier - the tier it ran at.
 * @param code - the run's exit code.
 * @returns the failed and declined checks.
 * @throws {Error} when it is not a report.
 */
export function checksFromReport(json: unknown, tier: ChecksResult['tier'], code: number | null): ChecksResult {
  const checks = typeof json === 'object' && json !== null && 'checks' in json ? json.checks : undefined
  if (!Array.isArray(checks)) throw new Error('the check runner\'s report has no checks')
  const failed: CheckFailure[] = []
  const declined: string[] = []
  for (const entry of checks as unknown[]) {
    if (typeof entry !== 'object' || entry === null) continue
    const check = 'check' in entry && typeof entry.check === 'string' ? entry.check : undefined
    const status = 'status' in entry ? entry.status : undefined
    if (check === undefined) continue
    if (status === 'failed') {
      const excerpt = 'firstFailure' in entry && typeof entry.firstFailure === 'string' ? entry.firstFailure.slice(-FAILURE_EXCERPT_CHARS) : null
      failed.push({ check, reason: 'reason' in entry && typeof entry.reason === 'string' ? entry.reason : null, excerpt })
    }
    if (status === 'declined') declined.push(check)
  }
  return { tier, code, failed, declined }
}

/**
 * Which of the named checks the check runner's catalogue offers.
 * @param lines - `run-checks --list`'s lines, each check's starting `  <id>: `.
 * @param wanted - the check ids.
 * @returns the ids it offers, in the order asked.
 */
export function offeredChecks(lines: readonly string[], wanted: readonly string[]): string[] {
  const listed = new Set(lines.map(line => /^ {2}(\S+?)(?: \([^)]*\))?: /u.exec(line)?.[1]).filter((id): id is string => id !== undefined))
  return wanted.filter(id => listed.has(id))
}

/**
 * Whether the checks refuse the fault itself: a typecheck, lint or build that failed means the compiler or lint caught
 * it, which proves nothing about the shake test.
 * @param checks - the checks result.
 * @returns where and why it is refused, or undefined.
 */
export function rejectionOf(checks: ChecksResult): FaultLine['rejected'] {
  for (const at of ['typecheck', 'lint', 'build'] as const) {
    const ids = checks.failed.map(failure => failure.check).filter(check => check === at || check.startsWith(`${at}:`))
    if (ids.length > 0) return { at, detail: ids.join(', ') }
  }
  return undefined
}

/** The round's numbers. */
export interface FaultSummary {
  /** Fault lines read; a fault with several lines counts once, by its last line. */
  readonly faults: number
  readonly rejected: number
  /** Faults that a confirmed `pr` failure caught. */
  readonly caughtByPr: number
  /** Faults `pr` ran on and missed, and a check caught. */
  readonly caughtByChecks: number
  /** Faults a confirmed check caught first, so `pr` did not run on them (the first catch). */
  readonly caughtByChecksFirst: number
  /** Faults neither caught. */
  readonly landed: number
  /** Landed faults a confirmed `nightly` failure caught. */
  readonly landedCaughtByNightly: number
  /** Faults a set's harness error left undecided, or that a catch's rerun did not confirm and nothing else caught. */
  readonly undecided: number
  /** The check tiers the lines ran at. */
  readonly checkTiers: readonly string[]
  /** The ids of the landed faults. */
  readonly landedIds: readonly string[]
}

/**
 * Whether a confirmed failure of the named set is in the line.
 * @param line - the fault line.
 * @param set - the set.
 * @returns true when that set caught the fault and its rerun agreed.
 */
function caughtBySet(line: FaultLine, set: string): boolean {
  return line.sets.some(run => run.set === set && run.status === 'caught' && run.confirmed !== false)
}

/**
 * Count a round: caught by `pr`, caught by the checks, landed, with the nightly catches beside.
 * @param lines - the result lines; baseline lines are left out.
 * @returns the numbers.
 */
export function summarise(lines: readonly ResultLine[]): FaultSummary {
  const latest = new Map<string, FaultLine>()
  for (const line of lines) if (line.kind === 'fault') latest.set(line.id, line)
  let rejected = 0
  let caughtByPr = 0
  let caughtByChecks = 0
  let caughtByChecksFirst = 0
  let landedCaughtByNightly = 0
  let undecided = 0
  const landedIds: string[] = []
  const tiers = new Set<string>()
  for (const line of latest.values()) {
    if (line.checks !== undefined) tiers.add(line.checks.tier)
    if (line.rejected !== undefined) rejected++
    else if (caughtBySet(line, 'pr')) caughtByPr++
    else if (line.stoppedAtChecks === true) {
      if (line.checks?.confirmed === false) undecided++
      else caughtByChecksFirst++
    } else if ((line.checks?.failed.length ?? 0) > 0) caughtByChecks++
    else if (line.sets.some(run => run.status === 'error' || run.status === 'interrupted' || (run.status === 'caught' && run.confirmed === false))) undecided++
    else {
      landedIds.push(line.id)
      if (caughtBySet(line, 'nightly')) landedCaughtByNightly++
    }
  }
  return { faults: latest.size, rejected, caughtByPr, caughtByChecks, caughtByChecksFirst, landed: landedIds.length, landedCaughtByNightly, undecided, checkTiers: [...tiers].sort(), landedIds }
}

/**
 * The summary as lines for a terminal.
 * @param summary - the numbers.
 * @returns the lines.
 */
export function summaryText(summary: FaultSummary): string[] {
  const tiers = summary.checkTiers.length === 0 ? 'no' : summary.checkTiers.join(' and ')
  return [
    `faults: ${String(summary.faults)} (${String(summary.rejected)} rejected, ${String(summary.undecided)} undecided)`,
    `caught by pr: ${String(summary.caughtByPr)}`,
    `caught by the ${tiers} tier's checks, not by pr: ${String(summary.caughtByChecks)}`,
    `caught first by the ${tiers} tier's checks, pr not run: ${String(summary.caughtByChecksFirst)}`,
    `landed: ${String(summary.landed)}${summary.landed === 0 ? '' : ` (${summary.landedIds.join(', ')}); nightly caught ${String(summary.landedCaughtByNightly)} of them`}`,
  ]
}
