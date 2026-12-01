/**
 * The check runner's report and logs as the batch reads them. A run replaces the previous run's logs, so a gate's
 * failing checks are read, with their first failure, the spec files and the commit ids their logs name, as soon as the
 * gate ends.
 *
 * @module @delorun/tools/batch/logs
 */
import { join } from 'node:path'
import { z } from 'zod'
import { excerpt, plainLines } from '../checks/failure.ts'
import type { Files, FailedCheck } from './state.ts'

export { excerpt }

/** The check runner's report, relative to the repository root. */
export const REPORT_PATH = 'node_modules/.cache/delorun-checks/report.json'

/**
 * The test lanes whose logs name failing spec files: the directory the paths are relative to, and the configuration that
 * runs one alone, absent for a lane whose specs need more than Vitest (the web lane builds the official client first).
 * Every lane that selects its specs from the changed paths is here, so an attribution trial runs the failing files by
 * path instead of selecting again from the trial's own changes, which may no longer reach them (#330). The moved-clock
 * check is not: it runs the whole unit suite whatever changed.
 */
export const SPEC_LANES: Readonly<Record<string, { readonly root: string, readonly config?: string }>> = {
  'tests:fork': { root: 'delorun/', config: 'delorun/vitest.config.ts' },
  'tests:fork:integration': { root: 'delorun/', config: 'delorun/vitest.config.ts' },
  'tests:docker': { root: 'delorun/', config: 'delorun/vitest.docker.config.ts' },
  'tests:upstream-changed': { root: '', config: 'vitest.config.ts' },
  'tests:web-changed': { root: '' },
}

/** The range gates, whose logs name the commits they refuse. */
export const RANGE_GATES: readonly string[] = ['gates:dco', 'gates:commits', 'gates:changelog', 'gates:doc-times', 'gates:personal-data']

/** The report fields the batch reads. */
const ReportSchema = z.object({
  checks: z.array(z.object({
    check: z.string(),
    status: z.enum(['passed', 'failed', 'declined', 'skipped']),
    reason: z.string().nullable(),
    logPath: z.string().nullable(),
  })),
})

/** One check of the runner's report. */
export type ReportEntry = z.infer<typeof ReportSchema>['checks'][number]

const SPEC_PATH = /\bFAIL\s+(?:\|[^|\s]+\|\s+)?(\S+?\.(?:spec|test|e2e)\.[cm]?[jt]sx?)\b/
const COMMIT_ID = /\b[0-9a-f]{7,64}\b/g
/** A file path with at least one directory and an extension, relative or absolute, as a failure message names one. */
const NAMED_PATH = /\/?(?:[\w.@-]+\/)+[\w.@-]+\.[A-Za-z]\w*/g
/** The most paths a failure keeps from its log, which the batch's state stores. */
export const MAX_NAMED_PATHS = 200
/** A passing line of a test run, whose paths say nothing about the failure. */
const PASSING_LINE = /^\s*✓/

/**
 * Read the runner's report.
 * @param files - the file port.
 * @param root - the repository root.
 * @returns its checks, or undefined when there is no report or it is not one.
 */
export function readReport(files: Files, root: string): ReportEntry[] | undefined {
  const text = files.read(join(root, REPORT_PATH))
  if (text === undefined) return undefined
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch (error) {
    // SyntaxError: a report cut short when the runner was stopped, which names no result.
    void error
    return undefined
  }
  const parsed = ReportSchema.safeParse(json)
  return parsed.success ? parsed.data.checks : undefined
}

/**
 * The spec files a test lane's log names as failing, repository-relative.
 * @param check - the check's id; only {@link SPEC_LANES} name spec files.
 * @param log - the check's log.
 * @returns the paths, in first-seen order.
 */
export function failingSpecs(check: string, log: string): string[] {
  const lane = SPEC_LANES[check]
  if (lane === undefined) return []
  const specs = plainLines(log).flatMap(line => {
    const path = SPEC_PATH.exec(line)?.[1]
    return path === undefined ? [] : [`${lane.root}${path}`]
  })
  return [...new Set(specs)]
}

/**
 * The commit ids, full or abbreviated, a range gate's log names.
 * @param check - the check's id; only {@link RANGE_GATES} name commits.
 * @param log - the check's log.
 * @returns the ids, in first-seen order.
 */
export function namedCommits(check: string, log: string): string[] {
  if (!RANGE_GATES.includes(check)) return []
  return [...new Set(log.match(COMMIT_ID) ?? [])]
}

/**
 * The file paths a failing check's log names outside its passing lines and `node_modules`, such as the file a tree scan
 * flagged.
 * @param log - the log.
 * @returns the paths, each once, in order, at most {@link MAX_NAMED_PATHS}.
 */
export function namedPaths(log: string): string[] {
  const paths = plainLines(log).filter(line => !PASSING_LINE.test(line)).flatMap(line => line.match(NAMED_PATH) ?? []).filter(path => !path.includes('node_modules/'))
  return [...new Set(paths)].slice(0, MAX_NAMED_PATHS)
}

/** How a trial's run left one failing check. */
export type TrialOutcome = 'passed' | 'failed' | 'inconclusive'

/**
 * How a trial's run left each of its checks: a check the report shows passed or failed did so; one it shows declined or
 * skipped, or leaves out, is inconclusive, since it did not run there; a run that left no report is read by its exit
 * status, as a rerun is.
 * @param checks - the checks the run asked for.
 * @param report - the run's report, or undefined when it left none.
 * @param status - the run's exit status.
 * @returns each check's outcome, in order.
 */
export function trialOutcomes(checks: readonly string[], report: readonly ReportEntry[] | undefined, status: number): { readonly check: string, readonly outcome: TrialOutcome }[] {
  return checks.map(check => {
    if (report === undefined) return { check, outcome: status === 0 ? 'passed' : 'failed' }
    const entry = report.find(found => found.check === check)
    return { check, outcome: entry?.status === 'passed' || entry?.status === 'failed' ? entry.status : 'inconclusive' }
  })
}

/**
 * The failing checks of a report, each with its log's excerpt, failing specs and named commits.
 * @param files - the file port.
 * @param root - the repository root, which the report's log paths are relative to.
 * @param entries - the report's checks.
 * @returns the failed ones, in report order.
 */
export function failuresOf(files: Files, root: string, entries: readonly ReportEntry[]): FailedCheck[] {
  return entries.filter(entry => entry.status === 'failed').map(entry => {
    const log = entry.logPath === null ? '' : files.read(join(root, entry.logPath)) ?? ''
    return {
      check: entry.check,
      reason: entry.reason,
      logPath: entry.logPath,
      excerpt: excerpt(log),
      specs: failingSpecs(entry.check, log),
      commits: namedCommits(entry.check, log),
      paths: namedPaths(log),
    }
  })
}
