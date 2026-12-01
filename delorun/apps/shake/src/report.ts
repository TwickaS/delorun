/**
 * The shake report: one JSON document per run, with each scenario's outcome, the step it failed in, the steps a later
 * stage builds, its declared prompt count, the model requests it made and its time, and the home log's last lines when
 * it failed. The run exits 1 when any scenario failed.
 *
 * @module @delorun/shake/report
 */
import type { ShakeSet } from './scenario.ts'

/** The report's schema. */
export const REPORT_SCHEMA = 'delorun.shake-report/1'

/** How one scenario ended. */
export interface ScenarioOutcome {
  readonly id: string
  readonly title: string
  readonly outcome: 'passed' | 'failed'
  /** The step that failed and what it threw, when it failed. */
  readonly failure?: { readonly step: string, readonly message: string }
  /** The steps a later stage builds, as the scenario marked them. */
  readonly pending: readonly string[]
  /** The prompt count the scenario declares; the count itself is checked once the prompt counter exists (#309). */
  readonly prompts: { readonly declared: number }
  /** The turn requests the stand-in model answered, and those it had no reply for. */
  readonly model: { readonly turnRequests: number, readonly unscripted: number }
  readonly milliseconds: number
  /** The home log's last lines, when it failed. */
  readonly logTail?: readonly string[]
}

/** One run's report. */
export interface ShakeReport {
  readonly schema: typeof REPORT_SCHEMA
  readonly commit: string
  readonly startedAt: string
  readonly sets: readonly (ShakeSet | string)[]
  readonly scenarios: readonly ScenarioOutcome[]
}

/**
 * The run's exit code.
 * @param report - the report.
 * @returns 0 when every scenario passed and at least one ran, otherwise 1.
 */
export function exitCode(report: ShakeReport): number {
  return report.scenarios.length > 0 && report.scenarios.every(scenario => scenario.outcome === 'passed') ? 0 : 1
}

/**
 * The report as lines for a terminal: one per scenario, the failing step and message under a failure, and the
 * pending steps.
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
  const failed = report.scenarios.filter(scenario => scenario.outcome === 'failed').length
  lines.push(`shake: ${String(report.scenarios.length - failed)} passed, ${String(failed)} failed`)
  return lines
}
