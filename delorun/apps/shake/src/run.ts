/**
 * `pnpm run shake`: install a release built from this tree into a template home, the way a person installs one, and
 * run scripted scenarios against copies of it, with a stand-in model and no request leaving the machine. The closure is
 * built outside the isolated network, because the release recipe installs dependencies; the run then re-runs itself in
 * a loopback-only network namespace ([isolation](./harness/isolation.ts)), runs the selected scenarios one after
 * another, writes the JSON report ([report](./report.ts)) and exits 1 when any failed.
 *
 * Exit codes: 0 every selected scenario passed, 1 a failure or a refusal, 2 a usage error.
 *
 * @module @delorun/shake/run
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { chromium, type Browser, type Page } from 'playwright'
import { closureFileNames } from '@delorun/release/closure/tree'
import type { CleanupScope } from '@delorun/release/tests/local/support'
import { SCENARIOS } from '../scenarios/index.ts'
import { createChannel } from './fixtures/channel.ts'
import { BENCH_PLATFORM, buildBase, cachedBase, closureCache, closureFrom, derivedClosure, type ClosureDirectory } from './fixtures/closure.ts'
import { copyHome, delorun, freshLink, installHome, killLeftovers, startForLink, stopHome, type InstalledHome } from './fixtures/home.ts'
import { assertIsolated, ISOLATED_ENV, rerunIsolated } from './harness/isolation.ts'
import { expectSuccess } from './harness/processes.ts'
import { canonical, childEnvironment, createRoot, realHomes, type BenchRoot } from './harness/roots.ts'
import { parseShakeArgs, selectScenarios, ShakeUsageError, USAGE, type ShakeCommandLine } from './options.ts'
import { PENDING_MARKS, type PendingMark } from './pending.ts'
import { exitCode, REPORT_SCHEMA, summaryLines, type ScenarioOutcome, type ShakeReport } from './report.ts'
import type { Scenario, ScenarioContext } from './scenario.ts'
import { startModelStub, type ModelStub } from './standins/model.ts'
import { connectStudio, type ShakeStudioHandle } from './studio.ts'

/** This package's directory. */
const PACKAGE = fileURLToPath(new URL('..', import.meta.url))

/** The version the run's release carries. */
export const INSTALLED_VERSION = '0.1.0'

/** The longest a `delorun stop` or a log read may take. */
const COMMAND_TIMEOUT_MS = 300_000

/**
 * Run one cleanup step; a failure is logged, so the steps after it and the report still happen.
 * @param what - the step, for the log.
 * @param step - the step.
 */
async function cleanly(what: string, step: () => unknown): Promise<void> {
  try {
    await step()
  } catch (error) {
    log(`cleanup: ${what} failed: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * Write a progress line.
 * @param text - the line.
 */
function log(text: string): void {
  process.stderr.write(`${text}\n`)
}

/**
 * The repository root and commit.
 * @returns both.
 */
function repositoryFacts(): { readonly repository: string, readonly commit: string } {
  const repository = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: PACKAGE, encoding: 'utf8' }).trim()
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repository, encoding: 'utf8' }).trim()
  return { repository, commit }
}

/**
 * The closure the run installs, and the cache key of the release derived from it.
 * @param line - the command line.
 * @param cache - the shake cache.
 * @param commit - the tree's commit.
 * @returns the closure and its key, or `undefined` when the tree's was not built yet.
 */
function baseClosure(line: ShakeCommandLine, cache: string, commit: string): { readonly base: ClosureDirectory, readonly key: string } | undefined {
  if (line.closure !== undefined) {
    const base = closureFrom(resolve(line.closure))
    // Keyed by the closure's file list, so a closure rebuilt into the same directory derives a new release.
    const list = readFileSync(join(base.directory, closureFileNames(base.version, BENCH_PLATFORM).files))
    return { base, key: `from-${createHash('sha256').update(list).digest('hex').slice(0, 16)}` }
  }
  const base = cachedBase(cache, commit)
  return base === undefined ? undefined : { base, key: commit }
}

/**
 * Run one scenario in its own root, copied from the template, against its own stand-in model.
 * @param scenario - the scenario.
 * @param template - the template home's root.
 * @param launcher - the run's launcher.
 * @param keep - whether to keep the root when the scenario fails.
 * @returns how it ended.
 */
async function runScenario(scenario: Scenario, template: BenchRoot, launcher: string, keep: boolean): Promise<ScenarioOutcome> {
  log(`scenario ${scenario.id}: ${scenario.title}`)
  const root = createRoot(canonical(tmpdir()), realHomes())
  const home: InstalledHome = { root, launcher }
  let stub: ModelStub
  try {
    stub = await startModelStub()
  } catch (error) {
    root.dispose()
    throw error
  }
  stub.script(scenario.model)
  const env = { DEEPSEEK_BASE_URL: stub.baseURL }
  const pending: string[] = []
  let step = 'start Delorun and sign in'
  let handle: ShakeStudioHandle | undefined
  let browser: Browser | undefined
  let page: Page | undefined
  const startedAt = Date.now()
  let failure: ScenarioOutcome['failure']
  let logTail: readonly string[] | undefined
  try {
    copyHome(template, root)
    const studio = await connectStudio((await startForLink(home, env)).link, root.home)
    handle = studio
    const context: ScenarioContext = {
      home,
      delorun: (args, timeoutMs) => delorun(home, args, timeoutMs),
      async restart() {
        expectSuccess(await delorun(home, ['stop'], COMMAND_TIMEOUT_MS), '`delorun stop`')
        await studio.reconnect((await startForLink(home, env)).link)
      },
      studio: studio.studio,
      async page() {
        if (page !== undefined) return page
        // The child environment is built from nothing, so the browser's own path is passed explicitly.
        browser = await chromium.launch({ headless: true, executablePath: chromium.executablePath(), env: childEnvironment(root, []) })
        page = await browser.newPage()
        await page.goto(await freshLink(home))
        return page
      },
      model: stub,
      step(name) { step = name },
      pending(mark: PendingMark) { pending.push(PENDING_MARKS[mark]) },
      log,
    }
    step = 'the scenario\'s first step'
    await scenario.run(context)
    step = 'the model\'s script'
    if (stub.unscripted > 0) throw new Error(`the model got ${String(stub.unscripted)} turn request(s) beyond its script`)
  } catch (error) {
    failure = { step, message: error instanceof Error ? error.message : String(error) }
    const logs = await delorun(home, ['logs', '-n', '20'], COMMAND_TIMEOUT_MS).catch(() => undefined)
    logTail = logs?.lines.map(line => line.text)
  } finally {
    await cleanly('closing the browser', () => browser?.close())
    await cleanly('closing the studio client', () => handle?.close())
    await cleanly('stopping Delorun', () => stopHome(home).catch(() => killLeftovers(root)))
    await cleanly('stopping the stand-in model', () => stub.close())
    if (failure !== undefined && keep) log(`kept the root of ${scenario.id}: ${root.path}`)
    else await cleanly('removing the root', () => { root.dispose() })
  }
  return {
    id: scenario.id,
    title: scenario.title,
    outcome: failure === undefined ? 'passed' : 'failed',
    ...failure === undefined ? {} : { failure },
    pending,
    prompts: { declared: scenario.prompts },
    model: { turnRequests: stub.exchanges.filter(exchange => exchange.turn).length, unscripted: stub.unscripted },
    milliseconds: Date.now() - startedAt,
    ...logTail === undefined ? {} : { logTail },
  }
}

/**
 * The part that runs inside the isolated network: the channel, the template home and the scenarios.
 * @param line - the command line.
 * @param facts - the repository and commit.
 * @param cache - the shake cache.
 * @returns the exit code.
 */
async function runIsolated(line: ShakeCommandLine, facts: { readonly repository: string, readonly commit: string }, cache: string): Promise<number> {
  assertIsolated()
  const scenarios = selectScenarios(line.sets, SCENARIOS)
  const closure = baseClosure(line, cache, facts.commit)
  if (closure === undefined) throw new Error('no closure for this commit; run pnpm run shake -- --prepare first')
  const cleanups: (() => void | Promise<void>)[] = []
  const scope: CleanupScope = { onTestFinished(fn) { cleanups.push(fn) } }
  const rootBase = canonical(tmpdir())
  const roots: BenchRoot[] = []
  const startedAt = new Date().toISOString()
  const outcomes: ScenarioOutcome[] = []
  try {
    const work = createRoot(rootBase, realHomes())
    roots.push(work)
    const template = createRoot(rootBase, realHomes())
    roots.push(template)
    const channel = await createChannel({ repository: facts.repository, directory: join(work.path, 'channel'), scope })
    const release = await derivedClosure(closure.base, closureCache(cache, closure.key), INSTALLED_VERSION, 'base')
    channel.serve(await channel.publish('installed', [release]))
    log(`installing the template home from release ${INSTALLED_VERSION}`)
    await installHome(template, channel.launcher, INSTALLED_VERSION)
    for (const scenario of scenarios) outcomes.push(await runScenario(scenario, template, channel.launcher, line.keep))
  } finally {
    for (const cleanup of cleanups.reverse()) await cleanly('stopping the channel and log servers', cleanup)
    for (const root of roots) await cleanly('removing the template and channel roots', () => { root.dispose() })
  }
  const report: ShakeReport = { schema: REPORT_SCHEMA, commit: facts.commit, startedAt, sets: line.sets, scenarios: outcomes }
  for (const text of summaryLines(report)) process.stdout.write(`${text}\n`)
  const out = line.report ?? join(cache, 'reports', `${startedAt.replace(/[:.]/gu, '-')}.json`)
  mkdirSync(dirname(out), { recursive: true })
  writeFileSync(out, `${JSON.stringify(report, undefined, 2)}\n`)
  process.stdout.write(`report: ${resolve(out)}\n`)
  return exitCode(report)
}

/**
 * Run the command.
 * @param argv - the arguments after the script.
 * @returns the exit code.
 */
export async function main(argv: readonly string[]): Promise<number> {
  let line: ShakeCommandLine
  try {
    line = parseShakeArgs(argv)
    if (!line.list && !line.prepare) selectScenarios(line.sets, SCENARIOS)
  } catch (error) {
    if (!(error instanceof ShakeUsageError)) throw error
    log(`${error.message}\n\n${USAGE}`)
    return 2
  }
  if (line.list) {
    for (const scenario of SCENARIOS) process.stdout.write(`${scenario.id} [${scenario.sets.join(', ')}]: ${scenario.title}\n`)
    return 0
  }
  try {
    const facts = repositoryFacts()
    const cache = join(facts.repository, '.cache', 'delorun-shake')
    if (process.env[ISOLATED_ENV] === '1') return await runIsolated(line, facts, cache)
    if (baseClosure(line, cache, facts.commit) === undefined) await buildBase(facts.repository, cache, facts.commit, log)
    if (line.prepare) {
      log('the closure is ready')
      return 0
    }
    return await rerunIsolated([...process.execArgv, ...process.argv.slice(1)])
  } catch (error) {
    log(`shake: ${error instanceof Error ? error.message : String(error)}`)
    return 1
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2))
}
