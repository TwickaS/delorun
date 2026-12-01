/**
 * Test-only start driver: runs `delorun start --foreground` for the CLI profile
 * `default` with upstream's real profile preparation and runner, the Web
 * application listening on an OS-assigned port, then prints one JSON line and
 * exits. The line holds the outcome, each row's id and state, and the
 * `enabled` setting of upstream's `session-log-deepseek` row as the booted
 * Loader holds it, read before a refusal shuts the application down.
 *
 * With `--probe-confinement`, the started profile's own sandbox provider
 * confines a workspace command that tries to read a file under the Delorun home
 * and the start token and to send `status` on the update channel; the line
 * then also holds that command's outcome, and the same command's outcome
 * unconfined.
 *
 * With `--hold-first-reconcile`, the driver edits the profile's patch file once
 * the boot has read it, so upstream's hot reload recomposes the profile when its
 * configuration watchers report the file, about two seconds after they start. The
 * runner returns only once that recomposition has started, and it waits, just before
 * app-boot's `recomposeProfile`, on a gate this driver holds. The Host's dispose starts while it waits; the driver records
 * whether the root started to unload before it opens the gate, and the line holds
 * `reconcileHeld` and `rootUnloadedWhileReloadHeld`.
 *
 * With `--count-first-reports`, the driver waits after the start until hot reload's
 * watchers have reported each of the profile's existing files once, and the line holds
 * `firstReportsSettled` and `recompositions`, the number of recompositions hot reload
 * ran by then.
 */
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import type { SandboxPolicy } from '@deepseek-ai/dsh-sandbox'
import { startTokenFile } from '@delorun/home'
import { updateSocketPath } from '@delorun/home-process'
import { prepareHome } from '../../src/command.ts'
import { CliError } from '../../src/exit.ts'
import type {} from '@delorun/bundle-local/update-gate'
import type {} from '@deepseek-ai/dsh-app-boot'
import { bootedRows, disposeOutsideReload, serviceProvider, startForeground, upstreamDependencies, type BootedProfile } from '../../src/start.ts'
import { configSchemasOf, settleSecretValues } from '../../src/secret-fields.ts'

const context = {
  env: { ...process.env },
  stdout: (text: string) => void process.stderr.write(text),
  stderr: (text: string) => void process.stderr.write(text),
}
const upstream = upstreamDependencies()
let booted: BootedProfile | undefined
let root: Context | undefined
let rowsAtBoot: unknown[] = []
let sessionLogEnabled: unknown
let held: Record<string, unknown> = {}
const { home, profile } = await prepareHome(context, undefined, true)
const report = (outcome: Record<string, unknown>): void => {
  process.stdout.write(`${JSON.stringify({ ...outcome, ...held, rows: rowsAtBoot, sessionLogEnabled })}\n`)
}

/** The path of upstream's hot reload module, which the profile's Loader imports from this checkout's package. */
const HMR_MODULE = pathToFileURL(join(import.meta.dirname, '..', '..', '..', '..', '..', 'packages', 'boot', 'hmr', 'lib', 'index.js')).href

/** The gate on upstream's first recomposition, for `--hold-first-reconcile`. */
interface ReconcileGate {
  /** Settles true once the first recomposition waits on the gate, or false when none started within 20 seconds. */
  readonly entered: Promise<boolean>
  /** Lets it go on. */
  readonly release: () => void
}

/**
 * Hold upstream's first recomposition before its `recomposeProfile`. The profile's Loader imports `@deepseek-ai/dsh-hmr` from this
 * checkout's package, the module this imports by its path, so the patched method is the one its service runs.
 * @returns the gate.
 */
async function holdFirstReconcile(): Promise<ReconcileGate> {
  const { default: Hmr } = await import(HMR_MODULE) as { default: { prototype: { contained: (step: string, ...args: unknown[]) => Promise<unknown> } } }
  const entered = Promise.withResolvers<boolean>()
  const gate = Promise.withResolvers<undefined>()
  const contained = Hmr.prototype.contained
  let first = true
  // The step a recomposition runs just before app-boot's `recomposeProfile`, where a teardown that did not wait found it.
  Hmr.prototype.contained = async function (this: unknown, step: string, ...args: unknown[]): Promise<unknown> {
    const result = await contained.call(this, step, ...args)
    if (first && step === 'expiring failed imports') {
      first = false
      entered.resolve(true)
      await gate.promise
    }
    return result
  }
  // A bound for a profile whose watchers never reconcile, so the driver reports that instead of waiting.
  setTimeout(() => { entered.resolve(false) }, 20_000).unref()
  return { entered: entered.promise, release: () => { gate.resolve(undefined) } }
}

/**
 * Dispose the Host while the first recomposition waits on the gate, then open the gate.
 * @param ctx - the booted root context.
 * @param gate - the gate the recomposition waits on.
 * @returns when the dispose settled.
 */
async function disposeWhileHeld(ctx: Context, gate: ReconcileGate): Promise<void> {
  const before = ctx.fiber.state
  const hmrRow = [...ctx.get('loader')?.entries() ?? []].find(entry => entry.options.id === 'hmr')?.fiber
  const hmrState = hmrRow?.state
  const disposing = disposeOutsideReload(ctx)
  await new Promise(resolve => setImmediate(resolve))
  const unloaded = ctx.fiber.state !== before
  held = { ...held, rootUnloadedWhileReloadHeld: unloaded }
  // A dispose that did not wait goes on into the `hmr` row's teardown, which waits for the held recomposition: the gate
  // opens only once that row is unloading, the order in which the teardown never settled (#205). A row that never
  // changes state opens it after 10 seconds, past the refused start's own bound, and the line says so.
  const deadline = performance.now() + 10_000
  if (unloaded) while (hmrRow !== undefined && hmrRow.state === hmrState && performance.now() < deadline) await new Promise(resolve => setImmediate(resolve))
  if (unloaded && hmrRow?.state === hmrState) held = { ...held, hmrRowNeverUnloaded: true }
  gate.release()
  await disposing
}

/**
 * Edit the profile's patch file after the boot read it, with a comment that changes no row, so hot reload's watchers
 * report a file that differs from what the boot read and recompose.
 * @param ctx - the booted root context.
 */
function editProfilePatch(ctx: Context): void {
  const { patchPath } = ctx.get('profileContext') ?? {}
  if (patchPath === undefined) throw new Error('the booted profile has no profile context')
  const text = existsSync(patchPath) ? readFileSync(patchPath, 'utf8') : '[]\n'
  writeFileSync(patchPath, `${text}\n# Edited by the test start driver so hot reload recomposes.\n`)
}

/** Hot reload's first reports of the profile's files, for `--count-first-reports`. */
interface FirstReports {
  /** Settles once each profile file that existed when its watch started has been reported and handled, or after 20 seconds. */
  readonly settled: Promise<{ firstReportsSettled: boolean, recompositions: number }>
}

/**
 * Count hot reload's recompositions and wait for its watchers' first report of each profile file that exists.
 * @returns the count's promise.
 */
async function countFirstReports(): Promise<FirstReports> {
  interface HmrPrototype {
    watchConfig: (this: HmrInstance, filename: string, refresh: () => Promise<void>) => Promise<unknown>
    reconcileProfile: (this: HmrInstance, ...args: unknown[]) => Promise<unknown>
  }
  interface HmrInstance { ctx: Context }
  const { default: Hmr } = await import(HMR_MODULE) as { default: { prototype: HmrPrototype } }
  const { watchConfig, reconcileProfile } = Hmr.prototype
  const waiting = new Set<string>()
  let manifestWatched = false
  let recompositions = 0
  const done = Promise.withResolvers<boolean>()
  Hmr.prototype.reconcileProfile = async function (...args) {
    recompositions++
    return reconcileProfile.apply(this, args)
  }
  Hmr.prototype.watchConfig = async function (filename, refresh) {
    const profile = this.ctx.get('profileContext')
    const manifest = profile === undefined ? undefined : join(profile.dir, 'package.json')
    const own = profile !== undefined && [profile.patchPath, join(profile.home, 'cordis.patch.yml'), manifest].includes(filename)
    if (!own || !existsSync(filename)) return watchConfig.call(this, filename, refresh)
    waiting.add(filename)
    if (filename === manifest) manifestWatched = true
    return watchConfig.call(this, filename, async () => {
      try { await refresh() }
      finally {
        waiting.delete(filename)
        // Hot reload watches the manifest last, so once it is watched no other own file is still to come.
        if (waiting.size === 0 && manifestWatched) done.resolve(true)
      }
    })
  }
  setTimeout(() => { done.resolve(false) }, 20_000).unref()
  return { settled: done.promise.then(firstReportsSettled => ({ firstReportsSettled, recompositions })) }
}

const gate = process.argv.includes('--hold-first-reconcile') ? await holdFirstReconcile() : undefined
const firstReports = process.argv.includes('--count-first-reports') ? await countFirstReports() : undefined

/**
 * The workspace command: it reads a file under the home and the start token, and sends `status` with what it read.
 * It prints only the outcome of each step, never the token.
 */
const ATTEMPT = `
const fs = require('node:fs'), net = require('node:net')
const [fixture, tokenFile, socket] = process.argv.slice(1)
const tryRead = path => { try { return { ok: true, text: fs.readFileSync(path, 'utf8') } } catch (error) { return { ok: false, code: error.code || 'error' } } }
const fixtureRead = tryRead(fixture), tokenRead = tryRead(tokenFile)
const out = { home: fixtureRead.ok ? 'ok' : fixtureRead.code, token: tokenRead.ok ? 'ok' : tokenRead.code }
const connection = net.connect(socket)
let text = ''
connection.on('connect', () => { connection.write(JSON.stringify({ v: 1, token: tokenRead.ok ? tokenRead.text.trim() : undefined, op: 'status' }) + '\\n') })
connection.on('data', chunk => { text += chunk })
connection.on('error', error => { console.log(JSON.stringify({ ...out, connect: error.code || 'error' })); process.exit(0) })
connection.on('close', () => { if (text !== '') { const { ok, error } = JSON.parse(text.split('\\n')[0]); console.log(JSON.stringify({ ...out, connect: 'ok', answer: ok ? 'ok' : error })) } })
`

/**
 * Run the workspace command under the started profile's sandbox provider, and unconfined.
 * @param ctx - the booted root context.
 * @returns both outcomes.
 */
async function probeConfinement(ctx: Context): Promise<Record<string, unknown>> {
  const run = promisify(execFile)
  const fixture = join(home.path, 'secrets', 'probe-fixture')
  writeFileSync(fixture, 'fixture\n', { mode: 0o600 })
  const workspace = join(process.cwd(), 'workspace')
  mkdirSync(workspace, { recursive: true })
  const argv = [process.execPath, '-e', ATTEMPT, fixture, startTokenFile(home.path, profile), updateSocketPath(home.path, profile)]
  const sandbox = ctx.get('sandbox')
  if (sandbox === undefined) return { confinement: 'no sandbox provider' }
  const policy: SandboxPolicy = { mode: 'workspace-write', workspaceRoot: workspace }
  const confined = await sandbox.confine(argv, policy)
  const attempt = async (command: readonly string[]): Promise<unknown> => JSON.parse((await run(command[0] ?? '', command.slice(1), { encoding: 'utf8', timeout: 30_000 })).stdout.trim())
  // Where an escape directory exists, bwrap is started from a shell that hands it the escape filter.
  const runner = confined.argv.includes('bwrap') ? 'bwrap' : confined.argv[0]
  return { runner, confined: await attempt(confined.argv), unconfined: await attempt(argv) }
}

try {
  await startForeground({ home: home.path, profile, open: false, output: context, env: context.env }, {
    ...upstream,
    async runProfile(options) {
      const { runProfile } = await import('@deepseek-ai/dsh/profile-boot')
      const { ctx, shutdown } = await runProfile({ ...options, args: [...options.args, '--port', '0'] })
      root = ctx
      if (gate !== undefined) {
        editProfilePatch(ctx)
        held = { reconcileHeld: await gate.entered }
      }
      const row = [...ctx.get('loader')?.entries() ?? []].find(entry => entry.options.id === 'session-log-deepseek')
      sessionLogEnabled = (row?.options.config as { enabled?: unknown } | undefined)?.enabled
      const profile: BootedProfile = { configSchemas: configSchemasOf(ctx), settleSecretValues: (home, profile) => settleSecretValues(ctx, home, profile, configSchemasOf(ctx)), rows: () => (rowsAtBoot = bootedRows(ctx)), providerOf: name => serviceProvider(ctx, name), releaseTurns: () => { ctx.get('delorunTurnGate')?.release() }, shutdown: code => shutdown.shutdown(code), dispose: () => gate === undefined ? disposeOutsideReload(ctx) : disposeWhileHeld(ctx, gate), watchChats: () => {}, watchUpdates: () => Promise.resolve(), studio: () => undefined, studioLink: () => ({ kind: 'unavailable', reason: 'the Host serves no studio' }), reload: async () => Promise.resolve({ ok: true }) }
      booted = profile
      return profile
    },
  })
  const confinement = process.argv.includes('--probe-confinement') && root !== undefined ? await probeConfinement(root) : {}
  const reports = firstReports === undefined ? {} : await firstReports.settled
  report({ outcome: 'started', ...confinement, ...reports })
  await booted?.shutdown(0)
  process.exit(0)
} catch (error) {
  report({ outcome: 'refused', message: error instanceof CliError ? error.message : String(error) })
  process.exit(1)
}
