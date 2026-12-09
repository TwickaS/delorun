/**
 * The planted-fault runner's steps as commands in the fault's worktree. Each heavy step goes through the machine's queue,
 * run from the checkout the runner runs from:
 *
 * - prepare: `setup-worktree.ts` (two slots, the disk), once per round;
 * - install: `pnpm install --frozen-lockfile --prefer-offline`, when a patch changed a manifest or the lockfile;
 * - checks: `run-checks --changed --base <base> --tier <lane|merge>` inside the runner's share of the queue (eight slots
 *   and the disk unless `--check-slots` names another count), leaving out the gates that judge the fault's commit rather
 *   than its code (sign-off, commit standard, changelog, the security digests) and shake, which the sets run; or with
 *   `--only` the checks that failed, to confirm their catch;
 * - build: `run-checks --tier merge --only build:artifacts,build:delorun` in the same share, the builds the shake check
 *   needs, when the catalogue offers them;
 * - shake: `pnpm run shake -- --set <selection> --report <file>` (four slots, the disk, 6 GiB), as the scenarios'
 *   acceptance runs it.
 *
 * When the run is interrupted, the step in flight gets SIGTERM, which the queue and shake pass on and clean up after,
 * and the runner waits for it before it removes the worktree.
 *
 * @module @delorun/shake/faults/steps
 */
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { start, outputTail, type Finished, type TimedLine } from '../harness/processes.ts'
import type { Interrupt } from '../interrupt.ts'
import { REPORT_SCHEMA, type ShakeReport } from '../report.ts'
import { checksFromReport, offeredChecks, parseScenarioList, type ChecksResult } from './results.ts'
import type { FaultSteps, SetResult, StepResult } from './runner.ts'

/** The gates that judge a fault's commit rather than its code, and shake, which the sets run. */
export const SKIPPED_CHECKS: readonly string[] = ['gates:dco', 'gates:commits', 'gates:changelog', 'gates:security-digests', 'shake']

/** The builds the shake check needs, as the check runner names them. */
export const SHAKE_BUILDS: readonly string[] = ['build:artifacts', 'build:delorun']

/** The check runner's report, relative to the worktree. */
const CHECKS_REPORT = 'node_modules/.cache/delorun-checks/report.json'

const MINUTE = 60_000

/** How long a step that is still running gets to stop after SIGTERM, before SIGKILL. */
const STOP_GRACE_MS = 2 * MINUTE

/**
 * The queue options of the checks and the build beside their slots: the disk, and the memory the lane tier's largest
 * check, the upstream typecheck, needs; a grant with less makes run-checks decline it.
 */
const CHECK_SHARE: readonly string[] = ['--disk', '--memory-gib', '10']

/** What the steps need. */
export interface CommandStepsConfig {
  /** The checkout the runner runs from: its queue and its `tsx` run the heavy steps. */
  readonly runner: string
  /** The tier the checks run at: `lane`, a push's, or `merge`, which the lead runs or allows. */
  readonly checksTier: ChecksResult['tier']
  /**
   * The queue slots the checks and the build hold: each runs inside `with-slots.ts`, whose grant `run-checks` inherits
   * instead of asking the queue for as many slots as the machine has.
   */
  readonly checkSlots: number
  readonly env: NodeJS.ProcessEnv
  readonly interrupt: Interrupt
  /** Writes a line of progress. */
  readonly log: (text: string) => void
}

/**
 * The steps as commands.
 * @param config - the runner's checkout, the tier, the environment, the interrupt and the log.
 * @returns the steps.
 */
export function commandSteps(config: CommandStepsConfig): FaultSteps {
  const tsx = join(config.runner, 'node_modules', '.bin', 'tsx')
  const queued = (slots: number, extra: readonly string[], command: readonly string[]): string[] => [
    // `--yield`: a round's steps follow one another for hours, so each waits until no other run waits for slots.
    join(config.runner, 'delorun', 'apps', 'tools', 'src', 'with-slots.ts'), '--slots', String(slots), '--yield', ...extra, '--', ...command,
  ]

  /**
   * Run a command in the worktree, stopping it when the run is interrupted.
   * @param cwd - the worktree.
   * @param command - the program.
   * @param args - its arguments.
   * @param timeoutMs - its deadline.
   * @param progress - the lines worth echoing as it runs.
   * @returns how it finished.
   */
  const exec = async (cwd: string, command: string, args: readonly string[], timeoutMs: number, progress?: RegExp): Promise<Finished> => {
    const echo = progress === undefined ? undefined : (line: TimedLine): void => { if (progress.test(line.text)) config.log(`  ${line.text}`) }
    const running = start({ command, args, cwd, env: config.env, timeoutMs, ...echo === undefined ? {} : { onLine: echo } })
    try {
      return await config.interrupt.guard(running.finished)
    } catch (error) {
      running.kill('SIGTERM')
      const stopped = setTimeout(() => { running.kill('SIGKILL') }, STOP_GRACE_MS)
      await running.finished.catch(() => undefined)
      clearTimeout(stopped)
      throw error
    }
  }
  const outcome = (finished: Finished, what: string): StepResult => finished.code === 0
    ? { ok: true }
    : { ok: false, detail: `${what} ${finished.timedOut ? 'ran past its deadline' : `exited ${String(finished.code)}`}:\n${outputTail(finished, 20)}` }

  return {
    async prepare(worktree) {
      const finished = await exec(worktree, tsx, queued(2, ['--disk'], ['node', 'delorun/apps/tools/src/setup-worktree.ts']), 60 * MINUTE)
      const result = outcome(finished, 'setup-worktree')
      if (!result.ok) throw new Error(result.detail)
    },
    async install(worktree) {
      return outcome(await exec(worktree, tsx, queued(2, ['--disk'], ['pnpm', 'install', '--frozen-lockfile', '--prefer-offline']), 30 * MINUTE), 'pnpm install')
    },
    async checks(worktree, base, only) {
      const report = join(worktree, CHECKS_REPORT)
      rmSync(report, { force: true })
      const finished = await exec(worktree, tsx, queued(config.checkSlots, CHECK_SHARE, [
        join(worktree, 'node_modules', '.bin', 'tsx'), 'delorun/apps/tools/src/run-checks.ts', '--changed', '--base', base, '--tier', config.checksTier, ...only === undefined ? ['--skip', SKIPPED_CHECKS.join(',')] : ['--only', only.join(',')],
      ]), (config.checksTier === 'merge' ? 240 : 90) * MINUTE, /^delorun checks: |^\s+✗ /u)
      if (!existsSync(report)) throw new Error(`run-checks wrote no report (${String(finished.code)}):\n${outputTail(finished, 20)}`)
      return checksFromReport(JSON.parse(readFileSync(report, 'utf8')), config.checksTier, finished.code)
    },
    async build(worktree, base) {
      // The catalogue offers a build only when it has a reason to run, such as a stale stamp; none offered is nothing to do.
      const runChecks = [join(worktree, 'node_modules', '.bin', 'tsx'), 'delorun/apps/tools/src/run-checks.ts'] as const
      const listed = await exec(worktree, runChecks[0], [runChecks[1], '--list'], 5 * MINUTE)
      if (listed.code !== 0) return outcome(listed, 'run-checks --list')
      const offered = offeredChecks(listed.lines.map(line => line.text), SHAKE_BUILDS)
      if (offered.length === 0) return { ok: true }
      return outcome(await exec(worktree, tsx, queued(config.checkSlots, CHECK_SHARE, [
        ...runChecks, '--changed', '--base', base, '--tier', 'merge', '--only', offered.join(','),
      ]), 60 * MINUTE, /^delorun checks: /u), 'the build')
    },
    async list(worktree) {
      const finished = await exec(worktree, join(worktree, 'node_modules', '.bin', 'tsx'), ['delorun/apps/shake/src/run.ts', '--list'], 5 * MINUTE)
      if (finished.code !== 0) throw new Error(`shake --list exited ${String(finished.code)}:\n${outputTail(finished, 20)}`)
      return parseScenarioList(finished.lines.filter(line => line.stream === 'stdout').map(line => line.text).join('\n'))
    },
    async shake(worktree, selection, report): Promise<SetResult> {
      rmSync(report, { force: true })
      const finished = await exec(worktree, tsx, queued(4, ['--disk', '--memory-gib', '6'], [
        join(worktree, 'node_modules', '.bin', 'tsx'), 'delorun/apps/shake/src/run.ts', '--set', selection.join(','), '--report', report,
      ]), 180 * MINUTE, /^(?:pass|FAIL) |^ {2}at step |^shake: /u)
      if (!existsSync(report)) return { error: `shake wrote no report (${String(finished.code)}):\n${outputTail(finished, 20)}` }
      const parsed = JSON.parse(readFileSync(report, 'utf8')) as Partial<ShakeReport>
      if (parsed.schema !== REPORT_SCHEMA) return { error: `${report} is not a shake report` }
      return { report: parsed as ShakeReport }
    },
  }
}
