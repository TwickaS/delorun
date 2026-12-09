/**
 * `pnpm run shake`: install a release built from this tree into a template home, the way a person installs one, and
 * run scripted scenarios against copies of it, with a stand-in model and no request leaving the machine. The closure is
 * built outside the isolated network, because the release recipe installs dependencies; the run then re-runs itself in
 * a loopback-only network namespace ([isolation](./harness/isolation.ts)), runs the selected scenarios one after
 * another, writes the JSON report ([report](./report.ts)) and exits with its code. The recorded-session replays
 * ([replays](./replays.ts)), when selected, run first, from the outer process, and their entries lead the same report;
 * a run of the replays alone builds no closure and starts no isolated run.
 *
 * Exit codes: 0 every selected scenario passed; 1 a scenario failed, or a refusal; 2 a usage mistake, or the harness
 * failed (an `error` report naming the step); 130 interrupted by SIGINT or SIGTERM, after the cleanup and an
 * `interrupted` report.
 *
 * @module @delorun/shake/run
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { chromium, type Page } from 'playwright'
import { closureFileNames } from '@delorun/release/closure/tree'
import { compareReleases } from '@delorun/release/installed-smoke/previous-release'
import type { CleanupScope } from '@delorun/release/tests/local/support'
import { SCENARIOS } from '../scenarios/index.ts'
import { faultsMain } from './faults/command.ts'
import { cutChannelRefusal, cutRefusedTrust } from './cut-guard.ts'
import { channelReleases, createChannel, serveCutChannel } from './fixtures/channel.ts'
import { BENCH_PLATFORM, buildBase, cachedBase, closureCache, closureFrom, derivedClosure, type ClosureDirectory } from './fixtures/closure.ts'
import { copyHome, delorun, delorunEnvironment, delorunRequest, freshLink, installHome, killLeftovers, startForLink, stopHome, type InstalledHome } from './fixtures/home.ts'
import { assertIsolated, ISOLATED_ENV, rerunIsolated } from './harness/isolation.ts'
import { expectSuccess, run as runProcess, type Finished } from './harness/processes.ts'
import { canonical, childEnvironment, createRoot, realHomes, type BenchRoot } from './harness/roots.ts'
import { createInterrupt, Interrupted, INTERRUPT_SIGNALS, interruptOnSignals, type Interrupt } from './interrupt.ts'
import { parseShakeArgs, selectRun, ShakeUsageError, USAGE, type ShakeCommandLine, type ShakeSelection } from './options.ts'
import { PENDING_MARKS, type PendingMark } from './pending.ts'
import { exitCode, REPORT_SCHEMA, summaryLines, type ScenarioOutcome, type ShakeReport } from './report.ts'
import { createPerson, type Ask, type Person } from './person/person.ts'
import { REPLAYS_GROUP, REPLAYS_SETS, REPLAYS_TITLE, ReplaysStepError, runReplays } from './replays.ts'
import { logBaseline, uncountedApprovals, type LogBaseline } from './person/sessions.ts'
import { runOnTerminal, type TerminalRun } from './person/terminal.ts'
import { failed, watchStudio, type PersonWatch } from './person/watch.ts'
import type { Scenario, ScenarioContext } from './scenario.ts'
import { startModelStub, type ModelStub } from './standins/model.ts'
import { liveCalls } from './live-calls.ts'
import { connectStudio, type ShakeStudio, type ShakeStudioHandle } from './studio.ts'
import { createTrust, cutTrust, INSTALLED_VERSION, MIGRATED_VERSION, NEIGHBOUR_VERSION, tamperedRelease, UNHEALTHY_VERSION, UPDATED_VERSION, type PreparedTrust, type ShakeTrust } from './trust.ts'

export { INSTALLED_VERSION } from './trust.ts'

/** This package's directory. */
const PACKAGE = fileURLToPath(new URL('..', import.meta.url))

/** The longest a `delorun stop` or a log read may take. */
const COMMAND_TIMEOUT_MS = 300_000

/** The longest a launcher's first run, which downloads and unpacks a release, may take. */
const INSTALL_TIMEOUT_MS = 900_000

/** A fresh install's folder name: one plain path segment inside the scenario's home. */
const FRESH_HOME_NAME = /^[A-Za-z0-9][\w.-]*$/u

/** What a scenario run does to the machine; the command uses {@link REAL_DRIVER}, the specs a fake. */
export interface ShakeDriver {
  /** A new throwaway root. */
  newRoot(): BenchRoot
  /** Start a stand-in model. */
  startModel(): Promise<ModelStub>
  /** Copy the template home into a scenario's root. */
  copyHome(template: BenchRoot, root: BenchRoot): void
  /** Start Delorun, wait for it, and return a sign-in link. */
  start(home: InstalledHome, env: NodeJS.ProcessEnv): Promise<string>
  /** A fresh sign-in link to the running studio. */
  link(home: InstalledHome): Promise<string>
  /** Sign a studio client in. */
  connect(link: string, home: string): Promise<ShakeStudioHandle>
  /** Run `delorun <args>`, with variables set over the home's environment. */
  delorun(home: InstalledHome, args: readonly string[], timeoutMs?: number, env?: Readonly<Record<string, string>>): Promise<Finished>
  /** Run the launcher's first run, `delorun --version`, into another Delorun home of the root. */
  freshInstall(home: InstalledHome, delorunHome: string): Promise<Finished>
  /** Run a program in the home's folder with the home's environment, and variables set over it. */
  command(home: InstalledHome, program: string, args: readonly string[], timeoutMs: number, env?: Readonly<Record<string, string>>): Promise<Finished>
  /** Stop Delorun and anything still running from the root. */
  stop(home: InstalledHome): Promise<void>
  /** Open a headless browser page at a link. */
  openPage(root: BenchRoot, link: string): Promise<{ readonly page: Page, close(): Promise<void> }>
  /** Sign the person in with a link of its own and answer the studio's asks until closed. */
  watch(person: Person, link: string): Promise<PersonWatch>
  /** Run `delorun <args>` on a terminal, the person answering its questions, with variables set over the home's environment. */
  terminal(person: Person, home: InstalledHome, args: readonly string[], timeoutMs: number, env?: Readonly<Record<string, string>>): Promise<TerminalRun>
  /** The start of the scenario's cross-check: records written before it are the home's, not the scenario's. */
  logBaseline(): LogBaseline
  /** The approvals the home's session logs, past the baseline, and the person's count do not share. */
  uncounted(home: InstalledHome, asks: readonly Ask[], baseline: LogBaseline): readonly string[]
}

/** The driver of real runs. */
export const REAL_DRIVER: ShakeDriver = {
  newRoot: () => createRoot(canonical(tmpdir()), realHomes()),
  startModel: () => startModelStub(),
  copyHome,
  start: async (home, env) => (await startForLink(home, env)).link,
  link: home => freshLink(home),
  connect: connectStudio,
  delorun,
  freshInstall: (home, delorunHome) => runProcess({ ...delorunRequest(home, ['--version'], INSTALL_TIMEOUT_MS), env: { ...delorunEnvironment(home.root), DELORUN_HOME: delorunHome } }),
  command: (home, program, args, timeoutMs, env = {}) => runProcess({ command: program, args, env: { ...delorunEnvironment(home.root), ...env }, cwd: home.root.home, timeoutMs }),
  stop: home => stopHome(home).catch(() => killLeftovers(home.root)),
  async openPage(root, link) {
    // The child environment is built from nothing, so the browser's own path is passed explicitly.
    const browser = await chromium.launch({ headless: true, executablePath: chromium.executablePath(), env: childEnvironment(root, []) })
    const page = await browser.newPage()
    await page.goto(link)
    return { page, close: () => browser.close() }
  },
  watch: watchStudio,
  terminal(person, home, args, timeoutMs, env = {}) {
    const request = delorunRequest(home, args, timeoutMs)
    return runOnTerminal(person, [request.command, ...request.args], { cwd: request.cwd, env: { ...request.env, ...env }, timeoutMs })
  },
  logBaseline: () => logBaseline(),
  uncounted: (home, asks, baseline) => uncountedApprovals(home.root.delorunHome, asks, baseline),
}

/** A harness step that failed: the run stops with an `error` report naming it. */
export class HarnessStepError extends Error {
  override name = 'HarnessStepError'
  /** The step. */
  readonly step: string

  /**
   * @param step - the step.
   * @param cause - what it threw.
   */
  constructor(step: string, cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause })
    this.step = step
  }
}

/** The interrupt that stopped a scenario, carrying how far the scenario got. */
export class ScenarioInterrupted extends Interrupted {
  override name = 'ScenarioInterrupted'
  /** The scenario's outcome, failed at the step it was in. */
  readonly outcome: ScenarioOutcome

  /**
   * @param interrupted - the interrupt.
   * @param outcome - the scenario's outcome, failed at the step it was in.
   */
  constructor(interrupted: Interrupted, outcome: ScenarioOutcome) {
    super(interrupted.message, { cause: interrupted })
    this.outcome = outcome
  }
}

/** What a run shares: its driver, its interrupt, its cleanup warnings and its progress lines. */
export interface RunContext {
  readonly driver: ShakeDriver
  readonly interrupt: Interrupt
  readonly warnings: string[]
  log(text: string): void
}

/**
 * Run one cleanup step; a failure becomes a report warning, so the steps after it and the report still happen.
 * @param run - the run.
 * @param what - the step, for the warning.
 * @param step - the step.
 */
async function cleanly(run: RunContext, what: string, step: () => unknown): Promise<void> {
  try {
    await step()
  } catch (error) {
    run.warnings.push(`${what} failed: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * Throw unless the stand-in model answered exactly its script: no turn request past the end, no reply left unused.
 * @param scenario - the scenario.
 * @param stub - its model.
 * @throws {Error} naming the difference.
 */
export function checkScript(scenario: Scenario, stub: ModelStub): void {
  if (stub.unscripted > 0) throw new Error(`the model got ${String(stub.unscripted)} turn request(s) beyond its script`)
  const answered = stub.exchanges.filter(exchange => exchange.turn).length - stub.unscripted
  const unused = scenario.model.length - answered
  if (unused > 0) throw new Error(`the model's script has ${String(unused)} reply(ies) left unused: the scenario ran fewer turns than it scripted`)
}

/** How long a scenario's steps get to settle after the person failed it, before the cleanup. */
export const SETTLE_AFTER_FAILURE_MS = 10_000

/** The template home a run's scenarios copy, the launcher that installed it, and the run's channel and log. */
export interface Prepared {
  readonly template: BenchRoot
  /** The template home of the scenarios that install `previous`: {@link Prepared.template} itself on the run's own channel. */
  readonly previous?: BenchRoot
  readonly launcher: string
  /** The launcher's npm package, which a scenario installs as a person does. */
  readonly launcherPackage: string
  readonly trust: PreparedTrust
  /** The folder holding the installed release's pack archives and packs file: the base closure's, or with `--channel` the release's folder in it. */
  readonly packs: string
}

/**
 * Run one scenario in its own root, copied from the template, against its own stand-in model.
 * @param scenario - the scenario.
 * @param prepared - the template home and launcher.
 * @param keep - whether to keep the root when the scenario fails.
 * @param run - the run.
 * @returns how it ended.
 * @throws {HarnessStepError} when the stand-in model does not start.
 * @throws {Interrupted} after the cleanup, when the run was interrupted.
 */
export async function runScenario(scenario: Scenario, prepared: Prepared, keep: boolean, run: RunContext): Promise<ScenarioOutcome> {
  const { driver, interrupt } = run
  run.log(`scenario ${scenario.id}: ${scenario.title}`)
  const root = driver.newRoot()
  const home: InstalledHome = { root, launcher: prepared.launcher }
  let stub: ModelStub
  try {
    stub = await interrupt.guard(driver.startModel())
  } catch (error) {
    await cleanly(run, `removing the root of ${scenario.id}`, () => { root.dispose() })
    throw error instanceof Interrupted ? error : new HarnessStepError('start the stand-in model', error)
  }
  stub.script(scenario.model)
  const env = { DEEPSEEK_BASE_URL: stub.baseURL }
  const pending: string[] = []
  let step = 'start Delorun and sign in'
  let handle: ShakeStudioHandle | undefined
  const person = createPerson()
  let watch: PersonWatch | undefined
  let browser: Awaited<ReturnType<ShakeDriver['openPage']>> | undefined
  const otherPages: Awaited<ReturnType<ShakeDriver['openPage']>>[] = []
  const startedAt = Date.now()
  let failure: ScenarioOutcome['failure']
  let interrupted: Interrupted | undefined
  let logTail: readonly string[] | undefined
  const steps = async (): Promise<void> => {
    const template = scenario.installs === 'previous' ? prepared.previous : prepared.template
    if (template === undefined) throw new Error('the run prepared no home at a previous release')
    driver.copyHome(template, root)
    const studio = await driver.connect(await driver.start(home, env), root.home)
    handle = studio
    step = 'the person signs in'
    const baseline = driver.logBaseline()
    watch = await driver.watch(person, await driver.link(home))
    // Once the person has failed the scenario, its steps may still be running; none of them starts anything more.
    const live = (): void => { person.signal.throwIfAborted() }
    const context: ScenarioContext = {
      home,
      packs: prepared.packs,
      launcherPackage: prepared.launcherPackage,
      command: async (program, args, timeoutMs = COMMAND_TIMEOUT_MS, extra) => {
        live()
        return driver.command(home, program, args, timeoutMs, extra)
      },
      delorun: async (args, timeoutMs, extra) => {
        live()
        return driver.delorun(home, args, timeoutMs, extra)
      },
      terminal: async (args, timeoutMs = COMMAND_TIMEOUT_MS, env) => {
        live()
        return driver.terminal(person, home, args, timeoutMs, env)
      },
      person,
      async restart(whileStopped) {
        live()
        await watch?.close()
        watch = undefined
        expectSuccess(await driver.delorun(home, ['stop'], COMMAND_TIMEOUT_MS), '`delorun stop`')
        await whileStopped?.()
        await studio.reconnect(await driver.start(home, env))
        watch = await driver.watch(person, await driver.link(home))
      },
      async whileHostRestarts(action) {
        live()
        await watch?.close()
        watch = undefined
        try {
          return await action()
        } finally {
          await studio.reconnect(await driver.link(home))
          watch = await driver.watch(person, await driver.link(home))
        }
      },
      async freshInstall(name) {
        live()
        if (!FRESH_HOME_NAME.test(name)) throw new Error(`a fresh install's folder is one plain name, not ${JSON.stringify(name)}`)
        const target = join(root.home, name)
        if (existsSync(target)) throw new Error(`a fresh install goes into a new folder, and ${name} is already there`)
        return { finished: await driver.freshInstall(home, target), home: target }
      },
      // Each call checks the scenario is still running and passes every argument through, so a method that gains one
      // is not cut short here; the trust handle's facts about the channel are plain values.
      trust: {
        ...liveCalls<Omit<ShakeTrust, 'current' | 'logReachable' | 'origin' | 'root'>>(() => prepared.trust, {
          logMode: true, serveTampered: true, serveUpdated: true, serveUnhealthy: true, serveMigrated: true, serveNeighbour: true,
        }, live),
        current: prepared.trust.current,
        logReachable: prepared.trust.logReachable,
        origin: prepared.trust.origin,
        root: prepared.trust.root,
      },
      studio: liveCalls<ShakeStudio>(() => studio.studio, {
        chat: true, send: true, begin: true, prompt: true, post: true, chats: true, history: true, rows: true, remote: true,
      }, live),
      async page() {
        browser ??= await driver.openPage(root, await driver.link(home))
        return browser.page
      },
      async pageAt(link) {
        live()
        const opened = await driver.openPage(root, link)
        otherPages.push(opened)
        return opened.page
      },
      model: stub,
      step(name) { step = name },
      pending(mark: PendingMark) { pending.push(PENDING_MARKS[mark]) },
      log: run.log,
    }
    step = 'the scenario\'s first step'
    // The first unexpected ask stops the scenario there, with its kind and text. Its steps are given a moment to see
    // the refusal and settle before the cleanup stops Delorun under them.
    const running = scenario.run(context)
    try {
      await Promise.race([running, failed(person)])
    } catch (error) {
      if (person.signal.aborted) {
        let timer: NodeJS.Timeout | undefined
        try {
          await Promise.race([running.catch(() => {}), new Promise(resolve => { timer = setTimeout(resolve, SETTLE_AFTER_FAILURE_MS) })])
        } finally {
          clearTimeout(timer)
        }
      }
      throw error
    }
    step = 'the model\'s script'
    checkScript(scenario, stub)
    step = 'the prompt count'
    await watch.close()
    watch = undefined
    person.finish(scenario.prompts, driver.uncounted(home, person.asks, baseline))
  }
  try {
    await interrupt.guard(steps())
  } catch (error) {
    if (error instanceof Interrupted) interrupted = error
    failure = { step, message: error instanceof Error ? error.message : String(error) }
    if (interrupted === undefined) {
      const logs = await driver.delorun(home, ['logs', '-n', '20'], COMMAND_TIMEOUT_MS).catch(() => undefined)
      logTail = logs?.lines.map(line => line.text)
    }
  } finally {
    await cleanly(run, 'putting the release channel and log back', () => { prepared.trust.reset() })
    await cleanly(run, 'closing the person\'s watch', () => watch?.close())
    await cleanly(run, 'closing the browser', () => browser?.close())
    for (const other of otherPages) await cleanly(run, 'closing a browser at another home', () => other.close())
    await cleanly(run, 'closing the studio client', () => handle?.close())
    await cleanly(run, 'stopping Delorun', () => driver.stop(home))
    await cleanly(run, 'stopping the stand-in model', () => stub.close())
    if (failure !== undefined && keep) run.log(`kept the root of ${scenario.id}: ${root.path}`)
    else await cleanly(run, `removing the root of ${scenario.id}`, () => { root.dispose() })
  }
  const outcome: ScenarioOutcome = {
    id: scenario.id,
    title: scenario.title,
    outcome: failure === undefined ? 'passed' : 'failed',
    ...failure === undefined ? {} : { failure },
    pending,
    prompts: { declared: scenario.prompts, met: person.asks.length },
    model: { turnRequests: stub.exchanges.filter(exchange => exchange.turn).length, unscripted: stub.unscripted },
    milliseconds: Date.now() - startedAt,
    ...logTail === undefined ? {} : { logTail },
  }
  if (interrupted !== undefined) throw new ScenarioInterrupted(interrupted, outcome)
  return outcome
}

/** What a run reports about itself. */
export interface RunFacts {
  readonly commit: string
  readonly sets: readonly string[]
  readonly keep: boolean
}

/**
 * Prepare the template home, then run the scenarios, and say how it went. An interrupt and a harness failure become
 * the report's status, after the cleanup.
 * @param scenarios - the selected scenarios.
 * @param facts - the commit, sets and `--keep`.
 * @param prepare - makes the template home; registers its cleanups with `defer` and names its steps with `step`.
 * @param run - the run.
 * @returns the report.
 */
export async function shake(
  scenarios: readonly Scenario[],
  facts: RunFacts,
  prepare: (defer: (cleanup: () => unknown) => void, step: (name: string) => void) => Promise<Prepared>,
  run: RunContext,
): Promise<ShakeReport> {
  const startedAt = new Date().toISOString()
  const outcomes: ScenarioOutcome[] = []
  const cleanups: (() => unknown)[] = []
  let step = 'prepare the run'
  let status: ShakeReport['status'] = 'completed'
  let error: ShakeReport['error']
  try {
    const prepared = await run.interrupt.guard(prepare(cleanup => { cleanups.push(cleanup) }, (name) => { step = name }))
    for (const scenario of scenarios) {
      step = `run ${scenario.id}`
      outcomes.push(await runScenario(scenario, prepared, facts.keep, run))
    }
  } catch (thrown) {
    if (thrown instanceof Interrupted) {
      status = 'interrupted'
      if (thrown instanceof ScenarioInterrupted) outcomes.push(thrown.outcome)
    } else {
      status = 'error'
      error = { step: thrown instanceof HarnessStepError ? thrown.step : step, message: thrown instanceof Error ? thrown.message : String(thrown) }
    }
  } finally {
    for (const cleanup of cleanups.reverse()) await cleanly(run, 'cleaning up the run', cleanup)
  }
  return { schema: REPORT_SCHEMA, commit: facts.commit, startedAt, sets: facts.sets, status, ...error === undefined ? {} : { error }, warnings: run.warnings, scenarios: outcomes }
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
 * Prepare a run over the tree's releases: the run's own channel and stand-in log, release {@link INSTALLED_VERSION}
 * signed into it, and the template home installed from it, which the scenarios that install `previous` copy too.
 * @param closure - the base closure and its cache key.
 * @param repository - the repository root.
 * @param cache - the shake cache.
 * @param defer - registers a cleanup.
 * @param step - names the step.
 * @returns the prepared run.
 */
async function prepareTree(closure: { readonly base: ClosureDirectory, readonly key: string }, repository: string, cache: string, defer: (cleanup: () => unknown) => void, step: (name: string) => void): Promise<Prepared> {
  step('create the throwaway roots')
  const rootBase = canonical(tmpdir())
  const work = createRoot(rootBase, realHomes())
  defer(() => { work.dispose() })
  const template = createRoot(rootBase, realHomes())
  defer(() => { template.dispose() })
  defer(() => killLeftovers(template))
  step('start the local channel and release log, and build the launcher')
  const scope: CleanupScope = { onTestFinished(fn) { defer(fn) } }
  const channel = await createChannel({ repository, directory: join(work.path, 'channel'), scope })
  step(`derive and sign release ${INSTALLED_VERSION}`)
  const release = await derivedClosure(closure.base, closureCache(cache, closure.key), INSTALLED_VERSION, 'base')
  const installed = await channel.publish('installed', [release])
  channel.serve(installed)
  step('install the template home')
  log(`installing the template home from release ${INSTALLED_VERSION}`)
  await installHome(template, channel.launcher, INSTALLED_VERSION)
  // The tampered release is made only when a scenario asks for it, and once per run.
  const closures = closureCache(cache, closure.key)
  const trust = createTrust(channel, installed, {
    tampered: () => tamperedRelease(closure.base, closures, work.path),
    updated: () => derivedClosure(closure.base, closures, UPDATED_VERSION, 'base'),
    unhealthy: () => derivedClosure(closure.base, closures, UNHEALTHY_VERSION, 'unhealthy'),
    migrated: () => derivedClosure(closure.base, closures, MIGRATED_VERSION, 'migrated'),
    neighbour: () => derivedClosure(closure.base, closures, NEIGHBOUR_VERSION, 'neighbour'),
  })
  return { template, previous: template, launcher: channel.launcher, launcherPackage: channel.launcherPackage, trust, packs: closure.base.directory }
}

/** What a run over a channel folder given with `--channel` installs from. */
interface CutRequest {
  /** The channel folder. */
  readonly live: string
  /** The folder holding its `timestamp.pem`. */
  readonly keys: string
  /** The release an update starts from, if the channel holds one. */
  readonly previous: string | undefined
  /** Whether a selected scenario installs `previous`. */
  readonly needsPrevious: boolean
}

/**
 * Prepare a run over a channel folder given with `--channel`: the folder served from the run's origin, a launcher built
 * for that origin, the template home installed with the channel's newest release, and, when a scenario needs it, a
 * second template home installed with the previous release from a snapshot whose timestamp names it. The channel's
 * release log is outside the run's network, so both installs record their release `unchecked`.
 * @param request - the folder, its keys and the previous release.
 * @param repository - the repository root.
 * @param defer - registers a cleanup.
 * @param step - names the step.
 * @returns the prepared run.
 */
async function prepareCut(request: CutRequest, repository: string, defer: (cleanup: () => unknown) => void, step: (name: string) => void): Promise<Prepared> {
  step('create the throwaway roots')
  const rootBase = canonical(tmpdir())
  const work = createRoot(rootBase, realHomes())
  defer(() => { work.dispose() })
  const template = createRoot(rootBase, realHomes())
  defer(() => { template.dispose() })
  defer(() => killLeftovers(template))
  step('serve the channel folder and build the launcher')
  const scope: CleanupScope = { onTestFinished(fn) { defer(fn) } }
  const channel = await serveCutChannel({ repository, directory: join(work.path, 'channel'), scope }, request.live, request.keys)
  step('install the template home')
  log(`installing the template home from release ${channel.current} of ${request.live}`)
  await installHome(template, channel.launcher, channel.current)
  let previous: BenchRoot | undefined
  if (request.needsPrevious && request.previous !== undefined) {
    step(`install the template home at release ${request.previous}`)
    const home = createRoot(rootBase, realHomes())
    defer(() => { home.dispose() })
    defer(() => killLeftovers(home))
    channel.serve(await channel.snapshot(request.previous))
    log(`installing the second template home from release ${request.previous}, from a snapshot that names it`)
    await installHome(home, channel.launcher, request.previous)
    channel.serve(request.live)
    previous = home
  }
  return { template, ...previous === undefined ? {} : { previous }, launcher: channel.launcher, launcherPackage: channel.launcherPackage, packs: join(request.live, 'releases', 'download', `v${channel.current}`), trust: cutTrust(directory => { channel.serve(directory) }, channel.origin, request.live, channel.current, channel.root) }
}

/**
 * The part that runs inside the isolated network: the channel, the template home and the scenarios, then the report.
 * @param line - the command line.
 * @param facts - the repository and commit.
 * @param cache - the shake cache.
 * @returns the exit code.
 */
async function runIsolated(line: ShakeCommandLine, facts: { readonly repository: string, readonly commit: string }, cache: string): Promise<number> {
  assertIsolated()
  const replays = replaysFromOuter()
  const run: RunContext = { driver: REAL_DRIVER, interrupt: createInterrupt(), warnings: [], log }
  let { scenarios } = selectRun(line.sets, SCENARIOS)
  let prepare: (defer: (cleanup: () => unknown) => void, step: (name: string) => void) => Promise<Prepared>
  if (line.channel === undefined) {
    const closure = baseClosure(line, cache, facts.commit)
    if (closure === undefined) throw new Error('no closure for this commit; run pnpm run shake -- --prepare first')
    prepare = (defer, step) => prepareTree(closure, facts.repository, cache, defer, step)
  } else {
    const live = resolve(line.channel)
    const releases = channelReleases(live)
    const current = releases.at(-1)
    if (current === undefined) throw new Error(`${live} holds no release under releases/download`)
    const previous = line.previous ?? releases.filter(version => compareReleases(version, current) < 0).at(-1)
    if (previous !== undefined && !(releases.includes(previous) && compareReleases(previous, current) < 0)) throw new Error(`--previous ${previous} is not a release of ${live} older than ${current}`)
    if (previous === undefined) {
      const left = scenarios.filter(scenario => scenario.installs === 'previous')
      for (const scenario of left) run.warnings.push(`${scenario.id} was left out: ${live} holds no release older than ${current} for it to start from`)
      scenarios = scenarios.filter(scenario => scenario.installs !== 'previous')
      if (scenarios.length === 0) throw new Error(`every selected scenario starts from a release older than ${current}, and ${live} holds none`)
    }
    prepare = (defer, step) => prepareCut({ live, keys: resolve(line.keys!), previous, needsPrevious: scenarios.some(scenario => scenario.installs === 'previous') }, facts.repository, defer, step)
  }
  for (const warning of run.warnings) log(warning)
  const stopListening = interruptOnSignals(run.interrupt, log)
  const report = await shake(scenarios, { commit: facts.commit, sets: line.sets, keep: line.keep }, prepare, run)
  stopListening()
  return finish(line, cache, replays === undefined ? report : { ...report, startedAt: replays.startedAt, scenarios: [...replays.outcomes, ...report.scenarios] })
}

/** The variable naming the file in which the outer process hands the replays' entries to the isolated run. */
export const REPLAYS_ENV = 'DELORUN_SHAKE_REPLAYS'

/** The replays the outer process ran: when the run started, and their entries. */
interface ReplaysRun {
  readonly startedAt: string
  readonly outcomes: readonly ScenarioOutcome[]
}

/**
 * The replays the outer process ran, when it ran them.
 * @returns the run, or `undefined`.
 */
function replaysFromOuter(): ReplaysRun | undefined {
  const file = process.env[REPLAYS_ENV]
  return file === undefined || file === '' ? undefined : JSON.parse(readFileSync(file, 'utf8')) as ReplaysRun
}

/**
 * Print the report's summary, write the report, and say the exit code.
 * @param line - the command line, for `--report`.
 * @param cache - the shake cache, whose `reports/` holds a report `--report` does not place.
 * @param report - the report.
 * @returns the exit code.
 */
function finish(line: ShakeCommandLine, cache: string, report: ShakeReport): number {
  for (const text of summaryLines(report)) process.stdout.write(`${text}\n`)
  const out = line.report ?? join(cache, 'reports', `${report.startedAt.replace(/[:.]/gu, '-')}.json`)
  mkdirSync(dirname(out), { recursive: true })
  writeFileSync(out, `${JSON.stringify(report, undefined, 2)}\n`)
  process.stdout.write(`report: ${resolve(out)}\n`)
  return exitCode(report)
}

/**
 * Run the recorded-session replays from the outer process, outside the isolated network and with no home.
 * @param facts - the repository and commit.
 * @param sets - the run's `--set` values, for a report the replays end.
 * @returns the run; or the report, when the replays ended the run: interrupted, or failed before their report.
 */
async function outerReplays(facts: { readonly repository: string, readonly commit: string }, sets: readonly string[]): Promise<ReplaysRun | { readonly report: ShakeReport }> {
  const startedAt = new Date().toISOString()
  const interrupt = createInterrupt()
  const stopListening = interruptOnSignals(interrupt, log)
  const ended = (status: ShakeReport['status'], error?: ShakeReport['error']): { readonly report: ShakeReport } => ({
    report: { schema: REPORT_SCHEMA, commit: facts.commit, startedAt, sets, status, ...error === undefined ? {} : { error }, warnings: [], scenarios: [] },
  })
  try {
    return { startedAt, outcomes: (await runReplays(facts.repository, interrupt, log)).outcomes }
  } catch (thrown) {
    if (thrown instanceof Interrupted) return ended('interrupted')
    if (thrown instanceof ReplaysStepError) return ended('error', { step: thrown.step, message: thrown.message })
    throw thrown
  } finally {
    stopListening()
  }
}

/**
 * Run the command.
 * @param argv - the arguments after the script.
 * @returns the exit code.
 */
export async function main(argv: readonly string[]): Promise<number> {
  // `pnpm run shake -- faults …` passes the separator through, as it does for the options.
  const command = argv[0] === '--' ? argv.slice(1) : argv
  if (command[0] === 'faults') return await faultsMain(command.slice(1), log)
  let line: ShakeCommandLine
  let selection: ShakeSelection | undefined
  try {
    line = parseShakeArgs(argv)
    if (!line.list && !line.prepare) selection = selectRun(line.sets, SCENARIOS)
  } catch (error) {
    if (!(error instanceof ShakeUsageError)) throw error
    log(`${error.message}\n\n${USAGE}`)
    return 2
  }
  if (line.list) {
    for (const scenario of SCENARIOS) process.stdout.write(`${scenario.id} [${scenario.sets.join(', ')}]: ${scenario.title}\n`)
    process.stdout.write(`${REPLAYS_GROUP} [${REPLAYS_SETS.join(', ')}]: ${REPLAYS_TITLE}\n`)
    return 0
  }
  try {
    const facts = repositoryFacts()
    const cache = join(facts.repository, '.cache', 'delorun-shake')
    // Before anything is served, installed or signed, in the outer run and in the isolated one alike.
    if (line.channel !== undefined) {
      const refusal = cutChannelRefusal(resolve(line.channel), resolve(line.keys!), cutRefusedTrust(facts.repository))
      if (refusal !== undefined) {
        log(`shake: ${refusal}`)
        return 2
      }
    }
    if (process.env[ISOLATED_ENV] === '1') return await runIsolated(line, facts, cache)
    // The replays alone need no closure and no isolated network.
    if (selection !== undefined && selection.scenarios.length === 0) {
      const replays = await outerReplays(facts, line.sets)
      if ('report' in replays) return finish(line, cache, replays.report)
      return finish(line, cache, { schema: REPORT_SCHEMA, commit: facts.commit, startedAt: replays.startedAt, sets: line.sets, status: 'completed', warnings: [], scenarios: [...replays.outcomes] })
    }
    // A channel folder brings its own releases; only the tree's need the closure.
    if (line.channel === undefined && baseClosure(line, cache, facts.commit) === undefined) await buildBase(facts.repository, cache, facts.commit, log)
    if (line.prepare) {
      log('the closure is ready')
      return 0
    }
    let handOver: string | undefined
    if (selection?.replays === true) {
      const replays = await outerReplays(facts, line.sets)
      if ('report' in replays) return finish(line, cache, replays.report)
      handOver = mkdtempSync(join(tmpdir(), 'delorun-shake-replays-'))
      writeFileSync(join(handOver, 'replays.json'), JSON.stringify(replays))
      process.env[REPLAYS_ENV] = join(handOver, 'replays.json')
    }
    // The isolated run handles SIGINT and SIGTERM; this process passes them on and waits for its report.
    try {
      return await rerunIsolated([...process.execArgv, ...process.argv.slice(1)], { forward: INTERRUPT_SIGNALS })
    } finally {
      if (handOver !== undefined) rmSync(handOver, { recursive: true, force: true })
    }
  } catch (error) {
    log(`shake: ${error instanceof Error ? error.message : String(error)}`)
    return 1
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2))
}
