/**
 * The planted-fault runner (`pnpm run shake -- faults`): plants one fault at a time in a throwaway worktree of the pinned
 * base and records what caught it. For each patch, in name order, it resets the worktree to the base, applies the patch,
 * commits it with the hooks, runs the check runner's tier over the commit, builds, and runs the shake sets. A later set
 * runs only the scenarios the earlier ones did not, and only when they missed the fault. A caught fault's failed scenarios
 * run once more to confirm the catch. A fault the patch, a commit hook, a typecheck, lint or the build refuses is recorded
 * as `rejected`, since a fault the compiler or lint catches proves nothing about the shake test. One JSON line per fault
 * goes to the result file as it ends. The steps that build and run are injected, so a spec can run the runner over a tiny
 * repository without building a release.
 *
 * @module @delorun/shake/faults/runner
 */
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { run, outputTail, type Finished } from '../harness/processes.ts'
import { Interrupted, type Interrupt } from '../interrupt.ts'
import type { ShakeReport } from '../report.ts'
import {
  FAULT_SCHEMA, rejectionOf, remainingScenarios, setRunFromReport,
  type BaselineLine, type ChecksResult, type FaultLine, type ListedScenario, type RejectedAt, type ResultLine, type SetRun,
} from './results.ts'

/** A step that passed, or why it did not. */
export type StepResult = { readonly ok: true } | { readonly ok: false, readonly detail: string }

/** A shake run's result: its report, or why there is none. */
export type SetResult = { readonly report: ShakeReport } | { readonly error: string }

/** The steps that install, check, build and run inside the fault's worktree. */
export interface FaultSteps {
  /** Make the fresh worktree usable: install its dependencies and its hooks. Throws when it cannot. */
  prepare(worktree: string): Promise<void>
  /** Install again after a patch changed a manifest or the lockfile. */
  install(worktree: string): Promise<StepResult>
  /** Run the check runner's tier over what changed since the base, or only the named checks. */
  checks(worktree: string, base: string, only?: readonly string[]): Promise<ChecksResult>
  /** Build what the shake test installs. */
  build(worktree: string, base: string): Promise<StepResult>
  /** The scenarios and their sets. */
  list(worktree: string): Promise<ListedScenario[]>
  /** Run shake with this `--set` selection, writing its report to the path. */
  shake(worktree: string, selection: readonly string[], report: string): Promise<SetResult>
}

/** What a round runs. */
export interface FaultRunConfig {
  /** The repository the worktree is added to. */
  readonly repository: string
  /** The full commit id every fault is planted on. */
  readonly base: string
  /** The fault patches, run in the order given. */
  readonly patches: readonly string[]
  /** A folder of the run's own: the worktree and the shake reports go here. */
  readonly scratch: string
  /** The JSON-lines file each result is appended to. */
  readonly out: string
  /** The sets, in order; a later one runs only the scenarios not yet run, and only when the earlier ones missed. */
  readonly sets: readonly string[]
  /** Run every set even when an earlier one caught the fault. */
  readonly allSets: boolean
  /**
   * Stop at the first confirmed catch: a fault the checks caught, and caught again when the failed checks ran once
   * more, is recorded without the build or any set. The layers run cheapest first: the checks, then each set in order.
   */
  readonly firstCatch: boolean
  /** Who wrote the faults, for the commit's `Model:` trailer: `<model> via <tool>`, or `none`. */
  readonly model: string
  /** Leave out the faults the result file already has a line for. */
  readonly resume: boolean
  /** Keep the worktree when the run ends. */
  readonly keep: boolean
  /** Instead of faults, run the unplanted base this many times. */
  readonly baseline?: number
  /** The environment git and the steps run with. */
  readonly env: NodeJS.ProcessEnv
}

/** What the run reports as it goes. */
export interface FaultRunIo {
  readonly log: (text: string) => void
  readonly interrupt: Interrupt
  /** The clock, in epoch milliseconds. */
  readonly now?: () => number
}

/** How a round ended. */
export interface FaultRunResult {
  readonly lines: readonly ResultLine[]
  readonly interrupted: boolean
}

/** A git command's deadline: long enough for a worktree of the whole tree. */
const GIT_TIMEOUT_MS = 10 * 60_000

/** The files whose change needs a new install. */
const MANIFESTS = /(?:^|\/)(?:package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml)$/u

/**
 * The fault's id: its file name without `.patch`.
 * @param patch - the patch's path.
 * @returns the id.
 */
export function faultId(patch: string): string {
  return basename(patch).replace(/\.(?:patch|diff)$/u, '')
}

/**
 * The ids the result file already holds a fault line for.
 * @param out - the result file.
 * @returns the ids.
 */
export function recordedFaults(out: string): Set<string> {
  const ids = new Set<string>()
  if (!existsSync(out)) return ids
  for (const text of readFileSync(out, 'utf8').split('\n')) {
    if (text.trim() === '') continue
    const line = JSON.parse(text) as Partial<ResultLine>
    if (line.kind === 'fault' && typeof line.id === 'string') ids.add(line.id)
  }
  return ids
}

/**
 * Run the round.
 * @param config - what to run.
 * @param steps - the steps that install, check, build and run.
 * @param io - the log and the interrupt.
 * @returns the lines written, and whether the run was interrupted.
 */
export async function runFaults(config: FaultRunConfig, steps: FaultSteps, io: FaultRunIo): Promise<FaultRunResult> {
  const now = io.now ?? Date.now
  const worktree = join(config.scratch, 'worktree')
  const reports = join(config.scratch, 'reports')
  mkdirSync(reports, { recursive: true })
  mkdirSync(dirname(config.out), { recursive: true })
  const lines: ResultLine[] = []
  const write = (line: ResultLine): void => {
    appendFileSync(config.out, `${JSON.stringify(line)}\n`)
    lines.push(line)
  }
  // A step that settles as the run is interrupted still stops it, so no line is written for the fault in flight.
  const guard = async <T>(step: Promise<T>): Promise<T> => {
    const value = await io.interrupt.guard(step)
    if (io.interrupt.interrupted) throw new Interrupted('the run was interrupted')
    return value
  }
  const git = async (cwd: string, args: readonly string[]): Promise<Finished> => await guard(run({ command: 'git', args, cwd, env: config.env, timeoutMs: GIT_TIMEOUT_MS }))
  const gitOk = async (cwd: string, args: readonly string[]): Promise<string> => {
    const finished = await git(cwd, args)
    if (finished.code !== 0) throw new Error(`git ${args.join(' ')} exited ${String(finished.code)}:\n${outputTail(finished)}`)
    return finished.lines.filter(line => line.stream === 'stdout').map(line => line.text).join('\n')
  }

  /**
   * Run the sets over the worktree as it stands.
   * @param label - the name the reports are filed under.
   * @returns each set's run.
   */
  const runSets = async (label: string): Promise<SetRun[]> => {
    const runs: SetRun[] = []
    const ran = new Set<string>()
    let listing: ListedScenario[] | undefined
    for (const [index, set] of config.sets.entries()) {
      if (!config.allSets && runs.some(earlier => earlier.status === 'caught')) break
      let selection: string[] = [set]
      if (index > 0) {
        listing ??= await guard(steps.list(worktree))
        selection = remainingScenarios(listing, set, ran)
        if (selection.length === 0) continue
      }
      const first = await runShake(set, selection, join(reports, `${label}-${set}.json`))
      for (const id of first.scenarios) ran.add(id)
      let setRun = first.run
      if (setRun.status === 'caught') {
        const failed = setRun.failures.map(failure => failure.scenario)
        io.log(`faults: ${label}: ${set} caught it in ${failed.join(', ')}; running those again to confirm`)
        const again = await runShake(set, failed, join(reports, `${label}-${set}-again.json`))
        setRun = { ...setRun, confirmed: again.run.status === 'caught' }
      }
      runs.push(setRun)
      if (setRun.status === 'interrupted') break
    }
    return runs
  }

  /**
   * One shake run.
   * @param set - the set it stands for.
   * @param selection - what goes to `--set`.
   * @param report - the report's path.
   * @returns the run, and the ids of the scenarios that ran.
   */
  const runShake = async (set: string, selection: readonly string[], report: string): Promise<{ readonly run: SetRun, readonly scenarios: readonly string[] }> => {
    const from = now()
    const result = await guard(steps.shake(worktree, selection, report))
    const milliseconds = now() - from
    if ('error' in result) return { run: { set, selection, status: 'error', failures: [], error: result.error, milliseconds }, scenarios: [] }
    return { run: setRunFromReport(set, selection, result.report, milliseconds), scenarios: result.report.scenarios.map(scenario => scenario.id) }
  }

  /**
   * Plant one fault and record what caught it.
   * @param patch - the patch.
   * @returns its line.
   */
  const plant = async (patch: string): Promise<FaultLine> => {
    const id = faultId(patch)
    const startedAt = new Date(now()).toISOString()
    const from = now()
    const text = readFileSync(patch)
    const head: Pick<FaultLine, 'schema' | 'kind' | 'id' | 'patch' | 'base' | 'startedAt'> = { schema: FAULT_SCHEMA, kind: 'fault', id, patch: { file: basename(patch), sha256: createHash('sha256').update(text).digest('hex') }, base: config.base, startedAt }
    const refuse = (at: RejectedAt, detail: string, extra: Partial<FaultLine> = {}): FaultLine => ({ ...head, ...extra, milliseconds: now() - from, rejected: { at, detail }, sets: [] })
    await gitOk(worktree, ['reset', '--quiet', '--hard', config.base])
    await gitOk(worktree, ['clean', '-fdq'])
    // Each fault's closure is cached under its own commit; the last fault's is no use to the next.
    rmSync(join(worktree, '.cache', 'delorun-shake', 'closures'), { recursive: true, force: true })
    const applied = await git(worktree, ['apply', '--index', patch])
    if (applied.code !== 0) return refuse('apply', outputTail(applied, 10))
    const staged = (await gitOk(worktree, ['diff', '--cached', '--name-only'])).split('\n').filter(path => path !== '')
    if (staged.some(path => MANIFESTS.test(path))) {
      const installed = await guard(steps.install(worktree))
      if (!installed.ok) return refuse('install', installed.detail)
    }
    const planted = await gitOk(worktree, ['write-tree'])
    const committed = await git(worktree, [
      'commit', '--quiet', '--signoff',
      '-m', `test(shake): plant the fault ${id}`,
      '-m', 'A planted fault for the shake test\'s fault round, committed in a throwaway worktree and never pushed.',
      '-m', 'Changelog: none (a planted fault, never pushed)',
      '--trailer', `Model: ${config.model}`,
    ])
    if (committed.code !== 0) return refuse('commit', outputTail(committed, 20))
    const commit = await gitOk(worktree, ['rev-parse', 'HEAD'])
    // The pre-commit lint fixes what it can; a fault it changed is not the fault that was written.
    if (await gitOk(worktree, ['rev-parse', 'HEAD^{tree}']) !== planted) return refuse('commit', 'a commit hook changed the fault, such as lint fixing it', { commit })
    const checks = await guard(steps.checks(worktree, config.base))
    const rejected = rejectionOf(checks)
    if (rejected !== undefined) return refuse(rejected.at, rejected.detail, { commit, checks })
    if (config.firstCatch && checks.failed.length > 0) {
      const failed = checks.failed.map(failure => failure.check)
      io.log(`faults: ${id}: the checks caught it in ${failed.join(', ')}; running those again to confirm`)
      const again = await guard(steps.checks(worktree, config.base, failed))
      const confirmed = again.failed.some(failure => failed.includes(failure.check))
      return { ...head, commit, milliseconds: now() - from, checks: { ...checks, confirmed }, sets: [], stoppedAtChecks: true }
    }
    const built = await guard(steps.build(worktree, config.base))
    if (!built.ok) return refuse('build', built.detail, { commit, checks })
    const sets = await runSets(id)
    return { ...head, commit, milliseconds: now() - from, checks, sets }
  }

  let interrupted = false
  await gitOk(config.repository, ['worktree', 'add', '--quiet', '--detach', worktree, config.base])
  try {
    io.log(`faults: preparing the worktree at ${config.base.slice(0, 10)}`)
    await guard(steps.prepare(worktree))
    if (config.baseline !== undefined) {
      const built = await guard(steps.build(worktree, config.base))
      if (!built.ok) throw new Error(`the base does not build: ${built.detail}`)
      for (let round = 1; round <= config.baseline; round++) {
        io.log(`faults: baseline round ${String(round)} of ${String(config.baseline)}`)
        const from = now()
        const startedAt = new Date(from).toISOString()
        const sets = await runSets(`baseline-${String(round)}`)
        const line: BaselineLine = { schema: FAULT_SCHEMA, kind: 'baseline', round, base: config.base, startedAt, milliseconds: now() - from, sets }
        if (sets.some(run => run.status === 'interrupted')) throw new Interrupted('a shake run was interrupted')
        write(line)
      }
    } else {
      const done = config.resume ? recordedFaults(config.out) : new Set<string>()
      for (const patch of config.patches) {
        const id = faultId(patch)
        if (done.has(id)) {
          io.log(`faults: ${id}: already recorded`)
          continue
        }
        io.log(`faults: ${id}: planting`)
        const line = await plant(patch)
        if (line.sets.some(run => run.status === 'interrupted')) throw new Interrupted('a shake run was interrupted')
        write(line)
        io.log(`faults: ${id}: ${line.rejected === undefined ? line.sets.map(setRun => `${setRun.set} ${setRun.status}${setRun.confirmed === false ? ' (not confirmed)' : ''}`).join(', ') || 'no set ran' : `rejected at ${line.rejected.at}`}`)
      }
    }
  } catch (error) {
    if (!(error instanceof Interrupted) && !io.interrupt.interrupted) throw error
    interrupted = true
    io.log('faults: interrupted; the fault in flight has no line and runs again with --resume')
  } finally {
    if (!config.keep) {
      const removed = await run({ command: 'git', args: ['worktree', 'remove', '--force', worktree], cwd: config.repository, env: config.env, timeoutMs: GIT_TIMEOUT_MS })
      if (removed.code !== 0) io.log(`faults: warning: the worktree ${worktree} was not removed:\n${outputTail(removed, 5)}`)
    }
  }
  return { lines, interrupted }
}
