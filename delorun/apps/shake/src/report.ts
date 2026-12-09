/**
 * The shake report: one JSON document per run, with each scenario's outcome (after each replayed scenario folder's,
 * when the replays ran), the step it failed in, the steps a later stage builds, its declared prompt count, the model
 * requests it made and its time, and the home log's last lines when it failed; and the run's status, with the step an
 * infrastructure error stopped it in and the cleanup steps that failed. The run exits 1 when any scenario failed, 2 on
 * an infrastructure error and 130 when interrupted.
 *
 * @module @delorun/shake/report
 */
import type { ShakeSet } from './scenario.ts'

/** The report's schema. */
export const REPORT_SCHEMA = 'delorun.shake-report/1'

/**
 * How one scenario ended, or one entry of the recorded-session replays (an id that starts with `replays:`; it has no
 * prompts, model requests or pending steps).
 */
export interface ScenarioOutcome {
  readonly id: string
  readonly title: string
  readonly outcome: 'passed' | 'failed'
  /** The step that failed and what it threw, when it failed. */
  readonly failure?: { readonly step: string, readonly message: string }
  /** The steps a later stage builds, as the scenario marked them. */
  readonly pending: readonly string[]
  /** The prompts the scenario declares, and the asks the person met. */
  readonly prompts: { readonly declared: number; readonly met: number }
  /** The turn requests the stand-in model answered, and those it had no reply for. */
  readonly model: { readonly turnRequests: number, readonly unscripted: number }
  readonly milliseconds: number
  /** The home log's last lines, when it failed. */
  readonly logTail?: readonly string[]
}

/**
 * How the run ended: `completed` when every selected scenario ran; `error` when the harness itself failed (the channel,
 * the template home's install, a stand-in), so the scenarios after it did not run; `interrupted` on SIGINT or SIGTERM.
 */
export type RunStatus = 'completed' | 'error' | 'interrupted'

/** One run's report. */
export interface ShakeReport {
  readonly schema: typeof REPORT_SCHEMA
  readonly commit: string
  readonly startedAt: string
  readonly sets: readonly (ShakeSet | string)[]
  readonly status: RunStatus
  /** The harness step that failed and what it threw, when the status is `error`. */
  readonly error?: { readonly step: string, readonly message: string }
  /** Cleanup steps that failed: a root that would not go, a server that would not close. */
  readonly warnings: readonly string[]
  /** The scenarios that ran, including one that was running when the run was interrupted. */
  readonly scenarios: readonly ScenarioOutcome[]
}

/**
 * The run's exit code.
 * @param report - the report.
 * @returns 130 when interrupted, 2 on an infrastructure error, 0 when every scenario passed and at least one ran,
 * otherwise 1.
 */
export function exitCode(report: ShakeReport): number {
  if (report.status === 'interrupted') return 130
  if (report.status === 'error') return 2
  return report.scenarios.length > 0 && report.scenarios.every(scenario => scenario.outcome === 'passed') ? 0 : 1
}

/**
 * The report as lines for a terminal: one per scenario, the failing step and message under a failure, the pending
 * steps, the cleanup warnings, and how the run ended when it did not complete.
 * @param report - the report.
 * @returns the lines.
 */
export function summaryLines(report: ShakeReport): readonly string[] {
  const lines: string[] = []
  for (const scenario of report.scenarios) {
    lines.push(`${scenario.outcome === 'passed' ? 'pass' : 'FAIL'} ${scenario.id} (${(scenario.milliseconds / 1000).toFixed(1)} s): ${scenario.title}`)
    if (scenario.failure !== undefined) lines.push(`  at step "${scenario.failure.step}": ${scenario.failure.message}`)
    for (const reason of scenario.pending) lines.push(`  pending: ${reason}`)
  }
  for (const warning of report.warnings) lines.push(`warning: ${warning}`)
  if (report.status === 'error') lines.push(`shake: the harness failed at step "${report.error?.step ?? 'unknown'}": ${report.error?.message ?? ''}`)
  if (report.status === 'interrupted') lines.push('shake: interrupted')
  const failed = report.scenarios.filter(scenario => scenario.outcome === 'failed').length
  lines.push(`shake: ${String(report.scenarios.length - failed)} passed, ${String(failed)} failed`)
  return lines
}
