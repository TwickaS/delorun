/**
 * A start that fails right after a change starts again without that change: the foreground start of a set-up home,
 * with upstream's profile runner replaced by one that fails while a plugin's active directory holds its newest change,
 * and the child process of the second start replaced by a second start in this process. The child process itself is
 * started for real by {@link relaunchForeground}'s spec at the end.
 */
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RunProfileOptions } from '@deepseek-ai/dsh/profile-boot'
import { createLaunchEnvironmentSnapshot } from '@deepseek-ai/dsh-launch-environment'
import { runDirectory } from '@delorun/home'
import { resolveSurface } from '@delorun/logs'
import { setPatchRow, studioRow } from '@delorun/setup-apply'
import { activeDirectory, applyChange, attestTerminal, enforceApprovedContent, listChanges, readChangeLog, setProtection, type ChangeEntry } from '@delorun/changes'
import { isCarriedPackage } from '../src/changes/start.ts'
import { readBootMarker, recordBootExit, writeBootMarker } from '../src/changes/boot-marker.ts'
import { runChanges, withProfileHost } from '../src/changes/command.ts'
import { CHANGES_RETRY_ENV, relaunchForeground, SECOND_FAILURE_LINE } from '../src/changes/retry.ts'
import type { CommandContext } from '../src/command.ts'
import { NO_APPROVED_CONTENT } from '../src/compose.ts'
import { NO_RELEASE_PACKS } from '../src/release-packs.ts'
import type { BootedRow } from '../src/delorun-bundles.ts'
import { CliError, EXIT } from '../src/exit.ts'
import { main } from '../src/main.ts'
import { requestStudioLink } from '../src/open/studio.ts'
import { realPreStartSteps, startFailure, startForeground, STUDIO_PORT_TAKEN, studioPortTaken, upstreamDependencies, type StartDependencies, type StartRequest } from '../src/start.ts'
import { runtimeOfFile } from '../src/update/runtime.ts'
import { composedBootRows, composedProviders } from './fixtures/composed-rows.ts'

let osHome: string
let delorunHome: string
let context: CommandContext
let stdout: string[]
let stderr: string[]

beforeEach(() => {
  osHome = realpathSync(mkdtempSync(join(tmpdir(), 'delorun-left-out-')))
  delorunHome = join(osHome, '.delorun')
  vi.stubEnv('HOME', osHome)
  vi.stubEnv('USERPROFILE', osHome)
  // prepareHome sets these on the process; stubbing them first restores them afterwards.
  vi.stubEnv('DSH_HOME', join(osHome, '.dsh'))
  vi.stubEnv('DELORUN_HOME', undefined)
  vi.stubEnv('DELORUN_PROFILE', undefined)
  stdout = []
  stderr = []
  context = { env: { HOME: osHome, DSH_HOME: join(osHome, '.dsh'), DEEPSEEK_API_KEY: 'fixture-key' }, stdout: text => void stdout.push(text), stderr: text => void stderr.push(text) }
})

afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(osHome, { recursive: true, force: true })
})

const PROFILE = 'default'

/**
 * @returns the CLI profile's directory.
 */
function profileDir(): string {
  return join(delorunHome, 'profiles', PROFILE)
}

/**
 * Link plugins from folders into the set-up CLI profile, as `delorun plugin add link:` leaves them, turn protection on,
 * and bring them under Changes as the first start does, approving each as it is.
 * @param names - the plugins' package names, each also its folder's name and row id.
 * @returns each plugin's folder, by name.
 */
async function linkedPlugins(...names: string[]): Promise<Record<string, string>> {
  const folders: Record<string, string> = {}
  const path = join(profileDir(), 'package.json')
  const manifest = JSON.parse(readFileSync(path, 'utf8')) as { dependencies?: Record<string, string> }
  for (const name of names) {
    const folder = join(osHome, name)
    mkdirSync(folder)
    writeFileSync(join(folder, 'package.json'), `{"name":"${name}","version":"1.0.0"}\n`)
    writeFileSync(join(folder, 'index.js'), 'export default "one"\n')
    manifest.dependencies = { ...manifest.dependencies, [name]: `link:${folder}` }
    const link = join(profileDir(), 'node_modules', name)
    mkdirSync(dirname(link), { recursive: true })
    symlinkSync(folder, link, 'junction')
    folders[name] = folder
  }
  writeFileSync(path, JSON.stringify(manifest))
  // With protection on, each edit waits for review until the spec applies it.
  await setProtection(delorunHome, 'on', attestTerminal({ stdin: { isTTY: true }, stdout: { isTTY: true } }))
  await enforceApprovedContent({ home: delorunHome, profile: PROFILE, profileDir: profileDir(), harnessLink: isCarriedPackage })
  return folders
}

/**
 * Edit a plugin's folder and apply the change at a terminal while Delorun does not run.
 * @param folder - the plugin's folder.
 * @param at - when the change is applied.
 * @returns the applied change.
 */
async function applyEdit(folder: string, at: Date): Promise<ChangeEntry> {
  writeFileSync(join(folder, 'index.js'), 'export default "two"\n')
  const ctx = { home: delorunHome, profile: PROFILE, profileDir: profileDir(), now: () => at }
  const change = (await listChanges(ctx)).pending.find(candidate => candidate.source === folder)!
  return (await applyChange(ctx, change.id, attestTerminal({ stdin: { isTTY: true }, stdout: { isTTY: true } }), { reload: () => Promise.resolve(undefined) })).entry
}

/**
 * @param name - a plugin's package name.
 * @returns the `index.js` its active directory holds, or undefined when it holds none.
 */
function activeIndex(name: string): string | undefined {
  const path = join(activeDirectory(delorunHome, PROFILE, name), 'index.js')
  return existsSync(path) ? readFileSync(path, 'utf8') : undefined
}

/** What each boot saw, and how many second starts ran. */
interface Runs {
  /** Each boot's `index.js` of the plugins named, by plugin. */
  readonly boots: Record<string, string | undefined>[]
  /** The second starts. */
  readonly relaunches: StartRequest[]
}

/**
 * Start dependencies whose profile runner fails while a plugin's active directory holds `two`, as a change that breaks
 * the start does, and whose second start runs in this process with the retry marker.
 * @param plugins - the plugins whose content each boot reads.
 * @param fails - whether a boot fails for what it saw; by default when any plugin holds `two`.
 * @param rows - the rows a boot reports beside the composed ones.
 * @returns the dependencies and what they saw.
 */
function breakingDependencies(plugins: readonly string[], fails: (seen: Record<string, string | undefined>) => boolean = seen => Object.values(seen).some(text => text?.includes('two') === true), rows: (seen: Record<string, string | undefined>) => readonly BootedRow[] = () => []): { readonly dependencies: StartDependencies, readonly runs: Runs } {
  const runs: Runs = { boots: [], relaunches: [] }
  const dependencies: StartDependencies = {
    approvedPluginContent: NO_APPROVED_CONTENT,
    releasePacks: NO_RELEASE_PACKS,
    preStartSteps: realPreStartSteps(() => Promise.resolve(false), () => Promise.resolve(false)),
    fatalRelease: () => () => undefined,
    prepareProfile: upstreamDependencies().prepareProfile,
    runProfile: (options: RunProfileOptions) => {
      const seen = Object.fromEntries(plugins.map(name => [name, activeIndex(name)]))
      runs.boots.push(seen)
      if (fails(seen)) return Promise.reject(new Error(`SyntaxError: Unexpected token in ${plugins.join(', ')}`))
      const booted = (): BootedRow[] => composedBootRows(delorunHome, options, rows(seen))
      return Promise.resolve({ configSchemas: () => [], settleSecretValues: () => Promise.resolve({ moved: [], notices: [] }), rows: booted, providerOf: composedProviders(booted), releaseTurns: () => {}, shutdown: () => Promise.resolve(), dispose: () => Promise.resolve(), watchChats: () => {}, watchUpdates: () => Promise.resolve(), studio: () => undefined, studioLink: () => ({ kind: 'unavailable', reason: 'the Host serves no studio' }), reload: () => Promise.resolve({ ok: true }) })
    },
    loadEnvironment: () => createLaunchEnvironmentSnapshot([{ source: 'process', values: {} }]),
    probe: () => () => Promise.resolve('answered'),
    onSignal: () => () => undefined,
    onExit: () => undefined,
    exit: () => undefined,
    captureOutput: () => () => undefined,
    runtime: home => runtimeOfFile(home, join(home, 'not-a-runtime')),
    updates: () => { throw new Error('a start outside the store has no update support') },
    checkRuntime: () => Promise.reject(new Error('a start outside the store checks no stored runtime')),
    successorStartCheck: () => Promise.reject(new Error('a start outside the store has no successor')),
    handover: () => Promise.resolve(undefined),
    handOff: () => Promise.resolve(undefined),
    opener: { canOpen: () => true, link: requestStudioLink, open: () => Promise.reject(new Error('no link reaches the browser here')) },
    studioPortTaken: () => Promise.resolve(false),
    diskRefuses: () => Promise.resolve(false),
    relaunch: (request) => {
      runs.relaunches.push({ ...request, home: delorunHome })
      return startForeground({ home: delorunHome, profile: request.profile, open: request.open, output: request.output, env: { ...request.env, [CHANGES_RETRY_ENV]: '1' } }, dependencies)
    },
  }
  return { dependencies, runs }
}

/**
 * @returns a foreground start of the CLI profile.
 */
function request(): StartRequest {
  return { home: delorunHome, profile: PROFILE, open: false, output: context, env: context.env }
}

describe('a start that fails right after a change', { timeout: 120_000 }, () => {
  it('a start that fails on a new plugin starts without it and names it', async () => {
    expect(await main(['setup', '--yes'], context)).toBe(EXIT.ok)
    const { plug } = await linkedPlugins('plug')
    const change = await applyEdit(plug!, new Date(Date.now() + 60_000))
    stdout.length = 0
    stderr.length = 0
    const { dependencies, runs } = breakingDependencies(['plug'])
    expect(await startForeground(request(), dependencies)).toBeUndefined()
    expect(runs.boots).toEqual([{ plug: 'export default "two"\n' }, { plug: 'export default "one"\n' }])
    expect(runs.relaunches).toHaveLength(1)
    const words = [
      `Delorun did not start with your latest change to plug (${change.id}): SyntaxError: Unexpected token in plug.`,
      'It starts without it now; your files are unchanged.',
      `To try it again: delorun changes apply ${change.id}. To undo it: delorun changes undo ${change.id}.`,
    ].join('\n')
    expect(stderr.join('')).toBe(`${words}\n`)
    // The second start's own notice names it too, as every later start does.
    expect(stdout.join('')).toContain(words)
    expect((await readChangeLog(delorunHome, PROFILE)).entries.find(entry => entry.id === change.id)).toMatchObject({ state: 'left-out-at-start', decidedFrom: 'start', leftOut: { failure: 'SyntaxError: Unexpected token in plug' } })
    expect(readFileSync(join(plug!, 'index.js'), 'utf8')).toBe('export default "two"\n')
  })

  it('a second failure stops with the safe-mode command and does not retry again', async () => {
    expect(await main(['setup', '--yes'], context)).toBe(EXIT.ok)
    const { plug, plug2 } = await linkedPlugins('plug', 'plug2')
    const older = await applyEdit(plug!, new Date(Date.now() + 60_000))
    const newer = await applyEdit(plug2!, new Date(Date.now() + 120_000))
    stderr.length = 0
    // Both changes break the start, so leaving out the newer one is not enough.
    const { dependencies, runs } = breakingDependencies(['plug', 'plug2'])
    const refusal = await startForeground(request(), dependencies).then(() => undefined, (error: unknown) => error)
    expect(refusal).toBeInstanceOf(CliError)
    expect(refusal).toMatchObject({ exit: EXIT.failed, message: 'delorun: the CLI profile default failed to start: SyntaxError: Unexpected token in plug, plug2' })
    expect(runs.relaunches).toHaveLength(1)
    expect(runs.boots).toEqual([{ plug: 'export default "two"\n', plug2: 'export default "two"\n' }, { plug: 'export default "two"\n', plug2: 'export default "one"\n' }])
    expect(stderr.join('')).toContain(`Delorun did not start with your latest change to plug2 (${newer.id})`)
    expect(stderr.join('')).toContain(`${SECOND_FAILURE_LINE}\n`)
    expect(stderr.join('').split(SECOND_FAILURE_LINE)).toHaveLength(2)
    const entries = (await readChangeLog(delorunHome, PROFILE)).entries
    expect(entries.find(entry => entry.id === newer.id)?.state).toBe('left-out-at-start')
    expect(entries.find(entry => entry.id === older.id)?.state).toBe('applied')
  })

  it('leaves the change out when a row of its plugin did not activate, and starts as before when no change can be left out', async () => {
    expect(await main(['setup', '--yes'], context)).toBe(EXIT.ok)
    const { plug } = await linkedPlugins('plug')
    const change = await applyEdit(plug!, new Date(Date.now() + 60_000))
    const failedRow = (seen: Record<string, string | undefined>): readonly BootedRow[] => seen.plug?.includes('two') === true ? [{ id: 'plug', name: 'plug', disabled: false, state: 'failed' }] : []
    const { dependencies, runs } = breakingDependencies(['plug'], () => false, failedRow)
    expect(await startForeground(request(), dependencies)).toBeUndefined()
    expect(runs.relaunches).toHaveLength(1)
    expect(stderr.join('')).toContain(`Delorun did not start with your latest change to plug (${change.id}): plug did not load: row plug is failed.`)
    rmSync(join(delorunHome, 'run', PROFILE, 'home.lock'), { force: true })

    // The change is left out already, so a failed start leaves nothing more out and fails as before.
    const failing = breakingDependencies(['plug'], () => true)
    await expect(startForeground(request(), failing.dependencies)).rejects.toThrow('failed to start: SyntaxError')
    expect(failing.runs.relaunches).toHaveLength(0)
  })
})

/** The repository's root, where `tsx` resolves. */
const REPOSITORY = join(import.meta.dirname, '../../../..')

/** A real foreground start of the CLI profile, in its own process, whose process ends while its Host loads. */
const START_ENDS_WHILE_LOADING = join(import.meta.dirname, 'fixtures/start-ends-while-loading.ts')

/** What a start that ended while its Host loaded showed. */
interface EndedStart {
  /** Its process. */
  readonly pid: number
  /** The code it exited with, or null when a signal ended it. */
  readonly code: number | null
  /** The record that its Host loads, as its profile runner read it while the Host loaded. */
  readonly seen: unknown
}

/**
 * Run a real foreground start of the CLI profile in its own process, whose process ends while its Host loads.
 * @param mode - `exit:<code>`, as a plugin that calls `process.exit(<code>)` when it is imported, or `stop`, Delorun's
 *   own answer to an interrupt.
 * @returns the process, its exit code and the record its profile runner saw.
 */
async function startEndingWhileLoading(mode: string): Promise<EndedStart> {
  const child = spawn(process.execPath, ['--import', 'tsx/esm', START_ENDS_WHILE_LOADING, delorunHome, PROFILE, mode], { cwd: REPOSITORY, env: { ...process.env, DEEPSEEK_API_KEY: 'fixture-key' }, stdio: ['ignore', 'pipe', 'pipe'] })
  let output = ''
  child.stdout.on('data', (chunk: Buffer) => { output += chunk.toString('utf8') })
  child.stderr.on('data', (chunk: Buffer) => { output += chunk.toString('utf8') })
  const [code] = await once(child, 'exit') as [number | null]
  const line = output.split('\n').find(text => text.startsWith('record '))
  expect(line, output).toBeDefined()
  const seen: unknown = JSON.parse(line!.slice('record '.length))
  return { pid: child.pid!, code, seen }
}

/**
 * Start dependencies that record, as the first start's profile runner begins, the record that its Host loads.
 * @param dependencies - the dependencies to watch.
 * @param seen - where each record read is kept.
 * @returns the watched dependencies.
 */
function watchingRecord(dependencies: StartDependencies, seen: unknown[]): StartDependencies {
  return { ...dependencies, runProfile: async (options) => {
    seen.push(await readBootMarker(delorunHome, PROFILE))
    return dependencies.runProfile(options)
  } }
}

/** A process id no process has: above Linux's and macOS's largest. */
const NO_PROCESS = 999_999_999

describe('a start whose process ended while its Host loaded (#276, stage 1 breakages fault plugin-exit-linked)', { timeout: 120_000 }, () => {
  it.each([1, 0])('a plugin that ends the process with %i as it is imported is left out by the next start, which names it and loads without it', async (code) => {
    // Plant: a linked plugin whose new content ends the process as it is imported.
    expect(await main(['setup', '--yes'], context)).toBe(EXIT.ok)
    const { exits } = await linkedPlugins('exits')
    const change = await applyEdit(exits!, new Date())
    stdout.length = 0
    stderr.length = 0
    const ended = await startEndingWhileLoading(`exit:${String(code)}`)
    expect(ended.code).toBe(code)
    // Check: while the Host loaded, the real start's record named its own process and held no code; its exit listener
    // then added the code the process ended with.
    expect(ended.seen).toMatchObject({ schema: 'delorun.changes-booting/1', pid: ended.pid })
    expect(ended.seen).not.toHaveProperty('exit')
    expect(await readBootMarker(delorunHome, PROFILE)).toMatchObject({ pid: ended.pid, exit: code })
    expect((await readChangeLog(delorunHome, PROFILE)).entries.find(entry => entry.id === change.id)?.state).toBe('applied')

    // The next start judges it before its pre-start steps, so its Host loads the content from before the change.
    const { dependencies, runs } = breakingDependencies(['exits'])
    expect(await startForeground(request(), dependencies)).toBeUndefined()
    expect(runs.boots).toEqual([{ exits: 'export default "one"\n' }])
    expect(runs.relaunches).toHaveLength(0)
    const failure = `Delorun ended with exit code ${String(code)} while it loaded its plugins`
    expect(stderr.join('')).toContain(`Delorun did not start with your latest change to exits (${change.id}): ${failure}.\nIt starts without it now; your files are unchanged.\n`)
    expect((await readChangeLog(delorunHome, PROFILE)).entries.find(entry => entry.id === change.id)).toMatchObject({ state: 'left-out-at-start', decidedFrom: 'start', leftOut: { failure } })
    await expect(readBootMarker(delorunHome, PROFILE)).resolves.toBeUndefined()
    // Undo: the person's folder still holds the change.
    expect(readFileSync(join(exits!, 'index.js'), 'utf8')).toBe('export default "two"\n')
  })

  it('records no code when Delorun itself ends the start while its Host loads, so the next start leaves nothing out', async () => {
    expect(await main(['setup', '--yes'], context)).toBe(EXIT.ok)
    const { exits } = await linkedPlugins('exits')
    await applyEdit(exits!, new Date())
    stderr.length = 0
    // The home process answers an interrupt with its own stop and exit, 130.
    const ended = await startEndingWhileLoading('stop')
    expect(ended.code).toBe(130)
    expect(ended.seen).toMatchObject({ pid: ended.pid })
    const record = await readBootMarker(delorunHome, PROFILE)
    expect(record).toMatchObject({ pid: ended.pid })
    expect(record).not.toHaveProperty('exit')
    const plain = breakingDependencies(['exits'], () => false)
    expect(await startForeground(request(), plain.dependencies)).toBeUndefined()
    expect(plain.runs.boots).toEqual([{ exits: 'export default "two"\n' }])
    expect(stderr.join('')).not.toContain('Delorun did not start with')
  })

  it('records no code when the CLI\'s last-resort handler ends the start for the runtime store\'s refusal, so the next start leaves nothing out', async () => {
    expect(await main(['setup', '--yes'], context)).toBe(EXIT.ok)
    const { exits } = await linkedPlugins('exits')
    await applyEdit(exits!, new Date())
    stderr.length = 0
    // The real start's wiring: the handler that ends the process, the failure it remembers, the exit listener's check.
    const ended = await startEndingWhileLoading('throw:store')
    expect(ended.code).toBe(1)
    const record = await readBootMarker(delorunHome, PROFILE)
    expect(record).toMatchObject({ pid: ended.pid })
    expect(record).not.toHaveProperty('exit')
    const plain = breakingDependencies(['exits'], () => false)
    expect(await startForeground(request(), plain.dependencies)).toBeUndefined()
    expect(plain.runs.boots).toEqual([{ exits: 'export default "two"\n' }])
    expect(stderr.join('')).not.toContain('Delorun did not start with')
  })

  it('records the code when the last-resort handler ends the start for a full disk the real probe write does not find, so the next start leaves the change out', async () => {
    expect(await main(['setup', '--yes'], context)).toBe(EXIT.ok)
    const { exits } = await linkedPlugins('exits')
    const change = await applyEdit(exits!, new Date())
    stderr.length = 0
    const ended = await startEndingWhileLoading('throw:disk')
    expect(ended.code).toBe(1)
    expect(await readBootMarker(delorunHome, PROFILE)).toMatchObject({ pid: ended.pid, exit: 1 })
    expect(readdirSync(runDirectory(delorunHome, PROFILE)).filter(name => name.startsWith('.write-probe-'))).toEqual([])
    const { dependencies, runs } = breakingDependencies(['exits'])
    expect(await startForeground(request(), dependencies)).toBeUndefined()
    expect(runs.boots).toEqual([{ exits: 'export default "one"\n' }])
    expect(stderr.join('')).toContain(`Delorun did not start with your latest change to exits (${change.id}): Delorun ended with exit code 1 while it loaded its plugins.\n`)
  })

  it('names the start\'s own process while its Host loads, and is gone after a boot that succeeds, fails or is refused', async () => {
    expect(await main(['setup', '--yes'], context)).toBe(EXIT.ok)
    const { plug, plug2 } = await linkedPlugins('plug', 'plug2')
    const seen: unknown[] = []
    const started = async (dependencies: StartDependencies): Promise<void> => {
      await startForeground(request(), watchingRecord(dependencies, seen)).catch(() => undefined)
      await expect(readBootMarker(delorunHome, PROFILE)).resolves.toBeUndefined()
      rmSync(join(delorunHome, 'run', PROFILE, 'home.lock'), { force: true })
    }
    // A boot that succeeds.
    await applyEdit(plug!, new Date(Date.now() + 60_000))
    await started(breakingDependencies(['plug', 'plug2'], () => false).dependencies)
    // A boot that fails: its change is left out and the second start boots without it.
    const failing = breakingDependencies(['plug', 'plug2'])
    await started(failing.dependencies)
    expect(failing.runs.relaunches).toHaveLength(1)
    // A booted Host that is refused: a row of the newest change's plugin did not activate.
    await applyEdit(plug2!, new Date(Date.now() + 120_000))
    const failedRow = (boot: Record<string, string | undefined>): readonly BootedRow[] => boot.plug2?.includes('two') === true ? [{ id: 'plug2', name: 'plug2', disabled: false, state: 'failed' }] : []
    const refused = breakingDependencies(['plug', 'plug2'], () => false, failedRow)
    await started(refused.dependencies)
    expect(refused.runs.relaunches).toHaveLength(1)
    expect(seen).toHaveLength(3)
    for (const record of seen) {
      expect(record).toMatchObject({ schema: 'delorun.changes-booting/1', pid: process.pid, parent: process.ppid })
      expect(record).not.toHaveProperty('exit')
    }
  })

  it('leaves nothing more out for a forged record, or for one naming a process that runs', async () => {
    expect(await main(['setup', '--yes'], context)).toBe(EXIT.ok)
    const { exits } = await linkedPlugins('exits')
    const change = await applyEdit(exits!, new Date())
    stderr.length = 0
    // A record naming this process, which runs, is not a start that ended.
    await writeBootMarker(delorunHome, PROFILE, { pid: process.pid, parent: process.ppid }, new Date())
    recordBootExit(delorunHome, PROFILE, process.pid, 1)
    const plain = breakingDependencies(['exits'], () => false)
    expect(await startForeground(request(), plain.dependencies)).toBeUndefined()
    expect(plain.runs.boots).toEqual([{ exits: 'export default "two"\n' }])
    rmSync(join(delorunHome, 'run', PROFILE, 'home.lock'), { force: true })
    expect(stderr.join('')).not.toContain('Delorun did not start with')

    // A plugin forges the record of an ended start, at every start: the newest change is left out once, and named.
    for (let start = 0; start < 3; start += 1) {
      await writeBootMarker(delorunHome, PROFILE, { pid: NO_PROCESS, parent: 1 }, new Date())
      recordBootExit(delorunHome, PROFILE, NO_PROCESS, 1)
      const forged = breakingDependencies(['exits'], () => false)
      expect(await startForeground(request(), forged.dependencies)).toBeUndefined()
      expect(forged.runs.boots).toEqual([{ exits: 'export default "one"\n' }])
      rmSync(join(delorunHome, 'run', PROFILE, 'home.lock'), { force: true })
    }
    expect(stderr.join('').split(`Delorun did not start with your latest change to exits (${change.id})`)).toHaveLength(2)
    expect((await readChangeLog(delorunHome, PROFILE)).entries.filter(entry => entry.state === 'left-out-at-start').map(entry => entry.id)).toEqual([change.id])
  })
})

/** What upstream's runner throws for a required plugin whose own listen found its port taken. */
const TAKEN = 'dsh: startup failed: 2 required plugins did not activate Failed plugins (1): webserver (required) Package: @deepseek-ai/dsh-host-webserver Error: listen EADDRINUSE: address already in use 127.0.0.1:20201'

/** What upstream's runner throws for a required plugin whose write found the disk full. */
const FULL_DISK = 'dsh: startup failed: 1 required plugin did not activate Failed plugins (1): store (required) Error: ENOSPC: no space left on device, write'

/**
 * Set the studio's port in the CLI profile's patch, as `delorun setup profile` writes it.
 * @param port - the port.
 */
function studioPort(port: number): void {
  setPatchRow(join(profileDir(), 'cordis.patch.yml'), studioRow(port))
}

/**
 * Hold a port on the loopback address, as another program does.
 * @param port - the port.
 * @returns the listening server.
 */
async function holdPort(port: number): Promise<Server> {
  const server = createServer()
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen({ host: '127.0.0.1', port }, resolve)
  })
  return server
}

describe('a start that fails for a cause no change makes (#266, stage 1 breakages fault taken-port-with-change)', { timeout: 120_000 }, () => {
  it('fails before its Host loads when another program holds the studio\'s port, and leaves the change applied', async () => {
    // Plant: a healthy linked plugin's change, then another program holds the studio's port.
    expect(await main(['setup', '--yes'], context)).toBe(EXIT.ok)
    const { healthy } = await linkedPlugins('healthy')
    const change = await applyEdit(healthy!, new Date(Date.now() + 60_000))
    studioPort(20_203)
    const held = await holdPort(20_203)
    try {
      stderr.length = 0
      const { dependencies, runs } = breakingDependencies(['healthy'], () => true)
      await expect(startForeground(request(), { ...dependencies, studioPortTaken })).rejects.toThrow("did not start: the studio's port 20203 is in use by another process, so the studio cannot listen on it.")
      // Check: no Host loaded, so no change ran; the change stays applied and its plugin's content stays the change's.
      expect(runs.boots).toEqual([])
      expect(runs.relaunches).toHaveLength(0)
      expect(stderr.join('')).not.toContain('Delorun did not start with')
      expect((await readChangeLog(delorunHome, PROFILE)).entries.find(entry => entry.id === change.id)?.state).toBe('applied')
      expect(activeIndex('healthy')).toBe('export default "two"\n')
      expect(readFileSync(resolveSurface({ kind: 'home', home: delorunHome, profile: PROFILE }).file, 'utf8')).toContain(`${STUDIO_PORT_TAKEN} 20203`)
    } finally {
      await new Promise(resolve => held.close(resolve))
    }
  })

  it('leaves out a change whose own failure names a taken port while the studio\'s port is free', async () => {
    expect(await main(['setup', '--yes'], context)).toBe(EXIT.ok)
    const { healthy } = await linkedPlugins('healthy')
    const change = await applyEdit(healthy!, new Date(Date.now() + 60_000))
    studioPort(20_204)
    const { dependencies, runs } = breakingDependencies(['healthy'])
    const ownPort = { ...dependencies, studioPortTaken, runProfile: (options: RunProfileOptions) => dependencies.runProfile(options).catch(() => Promise.reject(new Error(TAKEN))) }
    // The second start runs with the fixture's own dependencies, which boot once the change is left out.
    expect(await startForeground(request(), ownPort)).toBeUndefined()
    expect(runs.relaunches).toHaveLength(1)
    expect(runs.boots).toEqual([{ healthy: 'export default "two"\n' }, { healthy: 'export default "one"\n' }])
    // The terminal wraps the long failure, so the log holds it whole.
    expect(stderr.join('')).toContain(`Delorun did not start with your latest change to healthy (${change.id}): dsh: startup failed`)
    expect((await readChangeLog(delorunHome, PROFILE)).entries.find(entry => entry.id === change.id)).toMatchObject({ state: 'left-out-at-start', leftOut: { failure: TAKEN } })
  })

  it('keeps the change for a full disk a probe write confirms, names the command that leaves it out, which works while Delorun is stopped', async () => {
    expect(await main(['setup', '--yes'], context)).toBe(EXIT.ok)
    const { healthy } = await linkedPlugins('healthy')
    const change = await applyEdit(healthy!, new Date(Date.now() + 60_000))
    stderr.length = 0
    const { dependencies, runs } = breakingDependencies(['healthy'])
    const full = { ...dependencies, diskRefuses: () => Promise.resolve(true), runProfile: (options: RunProfileOptions) => dependencies.runProfile(options).catch(() => Promise.reject(new Error(FULL_DISK))) }
    await expect(startForeground(request(), full)).rejects.toThrow(`failed to start: ${FULL_DISK}`)
    expect(runs.relaunches).toHaveLength(0)
    const kept = `Delorun kept your latest change to healthy (${change.id}), since a disk Delorun writes to is full, which no change causes. If the change is the cause, leave it out: delorun changes undo ${change.id}.`
    expect(stderr.join('')).toContain(kept)
    // A start in the background has no terminal: its report reads the line in the home log.
    expect(startFailure(PROFILE, 'Delorun stopped with exit code 1 before it was running', resolveSurface({ kind: 'home', home: delorunHome, profile: PROFILE }).file)).toContain(kept)
    expect((await readChangeLog(delorunHome, PROFILE)).entries.find(entry => entry.id === change.id)?.state).toBe('applied')
    rmSync(join(delorunHome, 'run', PROFILE, 'home.lock'), { force: true })

    // The command the line names, with no Delorun running: the change is undone under the profile's home lock.
    const undo = await runChanges(['undo', change.id], context, {
      streams: { stdin: { isTTY: true }, stdout: { isTTY: true } },
      ask: () => Promise.resolve('y'),
      withHost: withProfileHost,
      pluginOperation: () => () => Promise.reject(new Error('undoing an edit runs no plugin operation')),
      harness: () => undefined,
    })
    expect(undo).toBe(EXIT.ok)
    expect(stdout.join('')).toContain(`Undid ${change.id}`)
    expect(activeIndex('healthy')).toBe('export default "one"\n')
    // The next start boots without the change.
    const next = breakingDependencies(['healthy'])
    expect(await startForeground(request(), next.dependencies)).toBeUndefined()
    expect(next.runs.boots).toEqual([{ healthy: 'export default "one"\n' }])
  })
})

describe('the second start in its own process', { timeout: 60_000 }, () => {
  it('runs delorun start --foreground with the retry marker, and exits with its code', async () => {
    const script = join(osHome, 'entry.mjs')
    const record = join(osHome, 'record.json')
    writeFileSync(script, `import { writeFileSync } from 'node:fs'\nwriteFileSync(${JSON.stringify(record)}, JSON.stringify({ argv: process.argv.slice(2), retry: process.env.${CHANGES_RETRY_ENV} ?? null, home: process.env.HOME }))\nprocess.exit(3)\n`)
    const previous = process.exitCode
    try {
      expect(await relaunchForeground({ profile: 'work', open: true, output: context, env: { HOME: osHome, PATH: process.env.PATH } }, { entry: script, execArgv: [] })).toBeUndefined()
      expect(process.exitCode).toBe(3)
    } finally {
      process.exitCode = previous
    }
    expect(JSON.parse(readFileSync(record, 'utf8'))).toEqual({ argv: ['start', '--foreground', '--profile', 'work', '--open'], retry: '1', home: osHome })
    await expect(relaunchForeground({ profile: 'work', open: false, output: context, env: {} }, { entry: undefined, execArgv: [] })).rejects.toThrow('entry point is unknown')
  })

  it('passes SIGTERM and SIGHUP to the second start, waits through SIGINT, and stops passing them once it ends', async () => {
    const script = join(osHome, 'entry.mjs')
    const ready = join(osHome, 'ready')
    const hup = join(osHome, 'hup')
    writeFileSync(script, `import { writeFileSync } from 'node:fs'\nlet hups = 0\nprocess.on('SIGINT', () => {})\nprocess.on('SIGHUP', () => { hups += 1; writeFileSync(${JSON.stringify(hup)}, '') })\nprocess.on('SIGTERM', () => process.exit(10 + hups))\nwriteFileSync(${JSON.stringify(ready)}, '')\nsetInterval(() => {}, 1000)\n`)
    const previous = process.exitCode
    const listeners = process.listenerCount('SIGTERM')
    try {
      const ended = relaunchForeground({ profile: 'default', open: false, output: context, env: { PATH: process.env.PATH } }, { entry: script, execArgv: [] })
      await vi.waitFor(() => { expect(existsSync(ready)).toBe(true) }, { timeout: 30_000, interval: 50 })
      process.emit('SIGINT')
      process.emit('SIGHUP')
      await vi.waitFor(() => { expect(existsSync(hup)).toBe(true) }, { timeout: 30_000, interval: 50 })
      await vi.waitFor(async () => {
        process.emit('SIGTERM')
        expect(await Promise.race([ended.then(() => 'ended'), new Promise(resolve => { setTimeout(resolve, 100, 'waiting') })])).toBe('ended')
      }, { timeout: 30_000, interval: 50 })
      expect(process.exitCode).toBe(11)
    } finally {
      process.exitCode = previous
    }
    expect(process.listenerCount('SIGTERM')).toBe(listeners)
  })

  it('exits failed when a signal ended the second start', async () => {
    const script = join(osHome, 'entry.mjs')
    writeFileSync(script, 'process.kill(process.pid, \'SIGKILL\')\n')
    const previous = process.exitCode
    try {
      expect(await relaunchForeground({ profile: 'default', open: false, output: context, env: { PATH: process.env.PATH } }, { entry: script, execArgv: [] })).toBeUndefined()
      expect(process.exitCode).toBe(EXIT.failed)
    } finally {
      process.exitCode = previous
    }
  })

  it('refuses when the child cannot be started', async () => {
    const original = process.execPath
    Object.defineProperty(process, 'execPath', { value: join(osHome, 'no-node'), configurable: true })
    try {
      await expect(relaunchForeground({ profile: 'default', open: false, output: context, env: {} }, { entry: join(osHome, 'entry.mjs'), execArgv: [] })).rejects.toThrow(/could not start again without the change: spawn .*ENOENT/)
    } finally {
      Object.defineProperty(process, 'execPath', { value: original, configurable: true })
    }
  })
})
