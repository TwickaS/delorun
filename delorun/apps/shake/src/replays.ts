/**
 * The recorded-session replays as a shake group: upstream's keyless replay of the committed sessions under `snapshots/`
 * (`pnpm run test:snapshot`), run as the `tests:snapshots` check runs it, after the host's native addon that check
 * builds first. Like the test, and like the closure the scenarios install, it reads upstream's runtime as built, and a
 * runtime built from an older commit fails replays that would pass. So the group first reads the build stamp
 * `pnpm run build:artifacts` writes: when it names another commit than HEAD, or there is none, the group runs nothing
 * and reports one failed entry, `replays:runtime-build`, that says to build the artifacts. The stamp names a commit, so
 * edits not yet committed are not caught. It needs no installed home and no isolated network, so the run starts it from the outer
 * process. Each scenario folder its tests name becomes one entry of the shake report, with the id
 * `replays:<adapter>/<folder>`; a test that names no folder is reported under its file. Nothing about the replays, their
 * check, inputs or budget changes.
 *
 * @module @delorun/shake/replays
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, sep } from 'node:path'
import { readBuildStamp } from '../../../../scripts/build-stamp.ts'
import { Interrupted, type Interrupt } from './interrupt.ts'
import { outputTail, start, type Finished } from './harness/processes.ts'
import type { ScenarioOutcome } from './report.ts'
import type { ShakeSet } from './scenario.ts'

/** The group's name, which `--set` selects it by. */
export const REPLAYS_GROUP = 'replays'

/** The prefix of the group's entry ids; `--set` takes an entry's id and runs the whole group. */
export const REPLAYS_ID_PREFIX = `${REPLAYS_GROUP}:`

/** The sets the group belongs to. */
export const REPLAYS_SETS: readonly ShakeSet[] = ['nightly']

/** The group's line in `--list`. */
export const REPLAYS_TITLE = 'the recorded-session replays (`pnpm run test:snapshot`), one report entry per scenario folder'

/** The longest the native addon's build may take. */
const NATIVE_TIMEOUT_MS = 15 * 60_000

/** The longest the replays may take; about half an hour at four workers on a loaded reference host. */
const REPLAYS_TIMEOUT_MS = 2 * 60 * 60_000

/** The longest failure message an entry keeps. */
const MESSAGE_LIMIT = 2_000

/** One test of vitest's JSON report, the fields the group reads. */
interface VitestTest {
  readonly fullName?: string
  readonly title?: string
  readonly status?: string
  readonly failureMessages?: readonly string[]
  readonly duration?: number | null
}

/** One test file of vitest's JSON report. */
interface VitestFile {
  readonly name?: string
  readonly status?: string
  readonly message?: string
  readonly assertionResults?: readonly VitestTest[]
}

/** The scenario folders of each adapter: `snapshots/<adapter>` and the names of the folders under it that hold a `snapshot.yml`. */
export type ScenarioFolders = ReadonlyMap<string, readonly string[]>

/**
 * The scenario folders under `snapshots/`, by adapter.
 * @param repository - the repository root.
 * @returns each adapter's directory, relative to the root, and its folders' names.
 */
export function scenarioFolders(repository: string): ScenarioFolders {
  const folders = new Map<string, string[]>()
  const root = join(repository, 'snapshots')
  for (const adapter of readdirSync(root, { withFileTypes: true })) {
    if (!adapter.isDirectory()) continue
    const names = readdirSync(join(root, adapter.name), { withFileTypes: true })
      .filter(entry => entry.isDirectory() && existsSync(join(root, adapter.name, entry.name, 'snapshot.yml')))
      .map(entry => entry.name)
    folders.set(`snapshots/${adapter.name}`, names)
  }
  return folders
}

/**
 * The folder a test's name names: the longest folder of the file's adapter whose name stands in it as a whole word.
 * @param name - the test's full name.
 * @param candidates - the adapter's folder names.
 * @returns the folder's name, or `undefined` when it names none.
 */
function namedFolder(name: string, candidates: readonly string[]): string | undefined {
  let found: string | undefined
  for (const candidate of candidates) {
    const at = new RegExp(`(?<![\\w-])${candidate.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}(?![\\w-])`, 'u')
    if (at.test(name) && (found === undefined || candidate.length > found.length)) found = candidate
  }
  return found
}

/**
 * A failure's first lines, for the report.
 * @param message - the message.
 * @returns at most {@link MESSAGE_LIMIT} characters of it.
 */
function shortMessage(message: string): string {
  const trimmed = message.trim()
  return trimmed.length > MESSAGE_LIMIT ? `${trimmed.slice(0, MESSAGE_LIMIT)}…` : trimmed
}

/** One entry while the report is read. */
interface Entry {
  passed: number
  failed: number
  milliseconds: number
  failure?: { readonly step: string, readonly message: string }
}

/** The group's entries, and how many entries had only skipped tests. */
export interface ReplayEntries {
  /** One per scenario folder or file with a passed or failed test, sorted by id. */
  readonly outcomes: readonly ScenarioOutcome[]
  /** The ids whose tests were all skipped, which the report leaves out, as vitest counts them neither passed nor failed. */
  readonly skipped: readonly string[]
}

/**
 * The group's report entries from vitest's JSON report: one per scenario folder its tests name, and one per file for a
 * test that names none or a file that failed before its tests ran. An entry fails when any of its tests failed.
 * @param json - the parsed JSON report.
 * @param repository - the repository root the report's file names are under.
 * @param folders - the scenario folders ({@link scenarioFolders}).
 * @returns the entries.
 * @throws {Error} when it is not a vitest JSON report.
 */
export function replayEntries(json: unknown, repository: string, folders: ScenarioFolders): ReplayEntries {
  const files = typeof json === 'object' && json !== null && 'testResults' in json ? json.testResults : undefined
  if (!Array.isArray(files)) throw new Error('the replays\' JSON report has no testResults')
  const entries = new Map<string, Entry>()
  const entry = (id: string): Entry => {
    let found = entries.get(id)
    if (found === undefined) {
      found = { passed: 0, failed: 0, milliseconds: 0 }
      entries.set(id, found)
    }
    return found
  }
  for (const file of files as readonly VitestFile[]) {
    const path = relative(repository, file.name ?? '').split(sep).join('/')
    const adapter = path.split('/').slice(0, 2).join('/')
    const candidates = folders.get(adapter) ?? []
    const tests = file.assertionResults ?? []
    if (file.status === 'failed' && !tests.some(test => test.status === 'failed')) {
      const at = entry(`${REPLAYS_ID_PREFIX}${path}`)
      at.failed += 1
      at.failure ??= { step: path, message: shortMessage(file.message ?? 'the file failed before its tests ran') }
    }
    for (const test of tests) {
      const name = test.fullName ?? test.title ?? ''
      const folder = namedFolder(name, candidates)
      const at = entry(`${REPLAYS_ID_PREFIX}${folder === undefined ? path : `${adapter.slice('snapshots/'.length)}/${folder}`}`)
      at.milliseconds += test.duration ?? 0
      if (test.status === 'passed') at.passed += 1
      else if (test.status === 'failed') {
        at.failed += 1
        at.failure ??= { step: name, message: shortMessage(test.failureMessages?.[0] ?? 'failed') }
      }
    }
  }
  const outcomes: ScenarioOutcome[] = []
  const skipped: string[] = []
  for (const [id, at] of [...entries].sort(([a], [b]) => a.localeCompare(b))) {
    if (at.passed === 0 && at.failed === 0) {
      skipped.push(id)
      continue
    }
    outcomes.push({
      id,
      title: `recorded-session replay of ${id.slice(REPLAYS_ID_PREFIX.length)}`,
      outcome: at.failed > 0 ? 'failed' : 'passed',
      ...at.failure === undefined ? {} : { failure: at.failure },
      pending: [],
      prompts: { declared: 0, met: 0 },
      model: { turnRequests: 0, unscripted: 0 },
      milliseconds: Math.round(at.milliseconds),
    })
  }
  return { outcomes, skipped }
}

/** How the group runs its commands; the specs give a stand-in. */
export interface ReplaysDriver {
  /**
   * Run a command from the repository root, inheriting the environment.
   * @param command - the executable.
   * @param args - its arguments.
   * @param timeoutMs - the deadline.
   * @param interrupt - the run's interrupt, which kills the command.
   * @returns how it finished.
   */
  run(command: string, args: readonly string[], timeoutMs: number, interrupt: Interrupt): Promise<Finished>
  /**
   * Why the runtime the replays read is older than the tree, from the build stamp `pnpm run build:artifacts` writes.
   * @returns the reason, or undefined when the stamp names HEAD.
   */
  staleRuntime(): string | undefined
}

/** The id of the one entry a group refused on a stale runtime build reports. */
export const STALE_RUNTIME_ID = `${REPLAYS_ID_PREFIX}runtime-build`

/**
 * Why a build stamp does not stand for HEAD.
 * @param head - HEAD's commit, or undefined when git could not read it.
 * @param stamp - the commit the stamp names, or undefined when there is none.
 * @returns the reason, or undefined when the stamp names HEAD.
 */
export function stampStaleness(head: string | undefined, stamp: string | undefined): string | undefined {
  if (stamp === undefined) return 'no build stamp: no clean `pnpm run build:artifacts` wrote the runtime'
  if (head === undefined) return 'HEAD could not be read, so the build stamp cannot be compared with it'
  return stamp === head ? undefined : `the build stamp names ${stamp}, not HEAD ${head}`
}

/**
 * The real driver: a child in its own process group, killed with its group when the run is interrupted.
 * @param repository - the repository root.
 * @returns the driver.
 */
export function replaysDriver(repository: string): ReplaysDriver {
  return {
    async run(command, args, timeoutMs, interrupt) {
      const running = start({ command, args, env: process.env, cwd: repository, timeoutMs })
      try {
        return await interrupt.guard(running.finished)
      } catch (error) {
        if (error instanceof Interrupted) {
          running.kill('SIGTERM')
          await running.finished
        }
        throw error
      }
    },
    staleRuntime() {
      let head: string | undefined
      try {
        head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repository, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
      } catch {
        head = undefined
      }
      return stampStaleness(head, readBuildStamp(repository)?.commit)
    },
  }
}

/** A step of the group that failed before its report could be read, such as the native build. */
export class ReplaysStepError extends Error {
  override name = 'ReplaysStepError'
  /** The step that failed. */
  readonly step: string

  /**
   * @param step - the step.
   * @param message - what happened.
   */
  constructor(step: string, message: string) {
    super(message)
    this.step = step
  }
}

/**
 * Run the group: refuse a runtime built from an older commit with one failed entry, so old code does not show as
 * replay failures; otherwise build the host's native addon, run the replays with vitest's JSON reporter beside its
 * default one, and read the entries.
 * @param repository - the repository root.
 * @param interrupt - the run's interrupt.
 * @param log - writes a progress line.
 * @param driver - runs the commands.
 * @returns the entries.
 * @throws {ReplaysStepError} when the build fails, or the replays end without a report.
 * @throws {Interrupted} when the run is interrupted.
 */
export async function runReplays(repository: string, interrupt: Interrupt, log: (text: string) => void, driver: ReplaysDriver = replaysDriver(repository)): Promise<ReplayEntries> {
  const stale = driver.staleRuntime()
  if (stale !== undefined) {
    const message = `the runtime build is older than the tree (${stale}): run \`pnpm run build:artifacts\` first`
    log(`replays: refused, ${message}`)
    return {
      outcomes: [{
        id: STALE_RUNTIME_ID,
        title: 'the runtime the recorded-session replays read is built from the tree',
        outcome: 'failed',
        failure: { step: 'check the runtime build', message },
        pending: [],
        prompts: { declared: 0, met: 0 },
        model: { turnRequests: 0, unscripted: 0 },
        milliseconds: 0,
      }],
      skipped: [],
    }
  }
  log('replays: building the host\'s native addon (pnpm run build:native-system)')
  const native = await driver.run('pnpm', ['run', '--silent', 'build:native-system'], NATIVE_TIMEOUT_MS, interrupt)
  if (native.code !== 0) throw new ReplaysStepError('build the native addon', `pnpm run build:native-system exited ${String(native.code ?? native.signal)}:\n${outputTail(native, 20)}`)
  const directory = mkdtempSync(join(tmpdir(), 'delorun-shake-replays-'))
  try {
    const out = join(directory, 'replays.json')
    log('replays: running the recorded-session replays (pnpm run test:snapshot)')
    const replays = await driver.run('pnpm', ['run', '--silent', 'test:snapshot', '--reporter=default', '--reporter=json', `--outputFile.json=${out}`], REPLAYS_TIMEOUT_MS, interrupt)
    if (!existsSync(out)) {
      const why = replays.timedOut ? `did not finish in ${String(REPLAYS_TIMEOUT_MS / 60_000)} minutes` : `exited ${String(replays.code ?? replays.signal)} without a report`
      throw new ReplaysStepError('run the recorded-session replays', `pnpm run test:snapshot ${why}:\n${outputTail(replays, 20)}`)
    }
    const entries = replayEntries(JSON.parse(readFileSync(out, 'utf8')), repository, scenarioFolders(repository))
    log(`replays: ${String(entries.outcomes.filter(outcome => outcome.outcome === 'passed').length)} passed, ${String(entries.outcomes.filter(outcome => outcome.outcome === 'failed').length)} failed, ${String(entries.skipped.length)} skipped`)
    return entries
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}
