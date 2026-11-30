/**
 * Stage 1 `swap` prototype (proto/swap, never main). Starts `delorun start --foreground` for the CLI profile `default`
 * in-process with upstream's real runner against a loopback model stub that can hold a reply open, runs the swap
 * experiment named on the command line, and prints one JSON line per measurement. The home is the throwaway one `HOME`
 * names; the caller sets it up first (`delorun setup --yes --port <port>`) and runs this inside `unshare -rn`.
 *
 * Usage: `node --import tsx/esm proto-swap-driver.ts <experiment> [--runs N] [--patch <overlay>]...`, with `HOME` set.
 *
 * @module @delorun/cli/tests/fixtures/proto-swap-driver
 */
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-app-boot'
import type {} from '@delorun/bundle-local/update-gate'
import { prepareHome } from '../../src/command.ts'
import { bootedRows, disposeOutsideReload, serviceProvider, startForeground, upstreamDependencies, type BootedProfile } from '../../src/start.ts'
import { configSchemasOf, settleSecretValues } from '../../src/secret-fields.ts'
import { isTurnRequest, replyEvents, sseFrame, type ScriptedReply } from '../../../benchmarks/src/suites/turn/model-stub.ts'

const REPO = join(import.meta.dirname, '..', '..', '..', '..', '..')
const TOOL_DIR = 'packages/session/tool-working-directory'
const TOOL_SOURCE = `${TOOL_DIR}/src/index.ts`
const LLM_DIR = 'packages/llm/llm'
const run = promisify(execFile)
const output = {
  env: { ...process.env },
  stdout: (text: string) => void process.stderr.write(text),
  stderr: (text: string) => void process.stderr.write(text),
}
const emit = (record: Record<string, unknown>): void => { process.stdout.write(`${JSON.stringify(record)}\n`) }
const now = (): number => performance.now()
const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

/** The value given after a flag, every time it is given. */
function flagValues(flag: string): string[] {
  const values: string[] = []
  for (let index = 0; index < process.argv.length; index++) if (process.argv[index] === flag) values.push(process.argv[++index] ?? '')
  return values
}
const RUNS = Number(flagValues('--runs')[0] ?? '6')
/** `source`: packages load from src/*.ts and an edit is the whole change; `built`: they load from lib/ and need a build. */
const MODE = process.env.PROTO_MODE === 'built' ? 'built' : 'source'

/**
 * Wait until a condition holds, polling every 5 ms.
 * @returns the milliseconds it took, or undefined after the timeout.
 */
async function until(check: () => boolean, timeoutMs: number): Promise<number | undefined> {
  const start = now()
  while (now() - start < timeoutMs) {
    if (check()) return now() - start
    await sleep(5)
  }
  return undefined
}

// ── the model stub ────────────────────────────────────────────────────────────

/** One scripted reply, held open after its first event for `holdMs`. */
interface HeldReply { readonly reply: ScriptedReply, readonly holdMs?: number }
/** What the stub saw of one turn request. */
interface SeenRequest { readonly at: number, readonly toolDescription: string | undefined, ended: boolean, aborted: boolean }

/** A loopback Messages stub whose replies can hold their stream open, so a swap lands while a turn is running. */
async function startHoldingStub() {
  const queue: HeldReply[] = []
  const seen: SeenRequest[] = []
  const read = async (request: IncomingMessage): Promise<unknown> => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(chunk as Buffer)
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { return undefined }
  }
  const server = createServer((request, response) => {
    void (async () => {
      const body = await read(request)
      const turn = isTurnRequest(body)
      const held = turn ? queue.shift() : { reply: { kind: 'text', chunks: ['Swap chat'] } as const }
      const tools = (body as { tools?: { name?: string, description?: string }[] } | undefined)?.tools ?? []
      const entry: SeenRequest = { at: now(), toolDescription: tools.find(tool => tool.name === 'working_directory')?.description, ended: false, aborted: false }
      if (turn) seen.push(entry)
      if (held === undefined) {
        response.writeHead(500, { 'content-type': 'application/json' }).end('{"error":{"type":"api_error","message":"no reply scripted"}}')
        return
      }
      response.on('close', () => { if (!entry.ended) entry.aborted = true })
      response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' })
      const events = replyEvents(held.reply)
      response.write(sseFrame(events[0]!))
      if (held.holdMs !== undefined) await sleep(held.holdMs)
      for (const event of events.slice(1)) response.write(sseFrame(event))
      entry.ended = true
      response.end()
    })().catch((error: unknown) => { response.destroy(error instanceof Error ? error : new Error(String(error))) })
  })
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => { resolve() }) })
  const { port } = server.address() as AddressInfo
  return {
    baseURL: `http://127.0.0.1:${String(port)}`,
    seen,
    script(...replies: HeldReply[]) { queue.push(...replies) },
    close: () => new Promise<void>((resolve) => { server.close(() => { resolve() }); server.closeAllConnections() }),
  }
}
type HoldingStub = Awaited<ReturnType<typeof startHoldingStub>>

// ── the Host ──────────────────────────────────────────────────────────────────

/** The parts of the session controller the driver calls. */
interface Sessions {
  create(request: { cwd: string }): Promise<{ sessionId: string }>
  prompt(request: { requestId: string, sessionId: string, mode: 'queue', content: { type: 'text', text: string }[] }, signal: AbortSignal): Promise<unknown>
  wait(request: { sessionId: string, timeoutMs?: number }, signal: AbortSignal): Promise<{ reason: string, state: unknown }>
}
const sessionsOf = (ctx: Context): Sessions => ctx.get('sessionController') as Sessions

/** A registered tool's description, as the Host's tool registry holds it. */
function toolDescription(ctx: Context): string | undefined {
  const tools = ctx.get('tools') as { get(name: string): { description?: string } | undefined } | undefined
  return tools?.get('working_directory')?.description
}

let requestIds = 0
/**
 * Send a prompt and wait for the turn to end.
 * @returns how the wait ended and how long the turn took.
 */
async function turn(ctx: Context, sessionId: string, text: string): Promise<{ reason: string, ms: number, error?: string }> {
  const start = now()
  const signal = AbortSignal.timeout(120_000)
  try {
    await sessionsOf(ctx).prompt({ requestId: `swap-${String(++requestIds)}`, sessionId, mode: 'queue', content: [{ type: 'text', text }] }, signal)
    const waited = await sessionsOf(ctx).wait({ sessionId, timeoutMs: 110_000 }, signal)
    return { reason: waited.reason, ms: now() - start }
  } catch (error) {
    return { reason: 'error', ms: now() - start, error: error instanceof Error ? error.message : String(error) }
  }
}

/** The text of the session's last stored events, for checking a turn's outcome. */
async function lastEvents(ctx: Context, sessionId: string): Promise<string[]> {
  const controller = ctx.get('sessionController') as { events(request: { sessionId: string, limit?: number }, signal: AbortSignal): Promise<{ events: { type: string, data?: unknown }[] }> }
  const page = await controller.events({ sessionId, limit: 40 }, AbortSignal.timeout(10_000))
  return page.events.slice(-12).map(event => `${event.type}${JSON.stringify(event.data ?? '').slice(0, 160)}`)
}

// ── building and placing ──────────────────────────────────────────────────────

/**
 * Rebuild one host package from its sources: its TypeScript project, then tsdown for that workspace member.
 * @returns the milliseconds of each step.
 */
async function rebuildHost(dir: string): Promise<{ tscMs: number, bundleMs: number }> {
  const t0 = now()
  await run(join(REPO, 'node_modules/.bin/tsc'), ['-b', join(REPO, dir, 'tsconfig.json')], { cwd: REPO })
  const t1 = now()
  await run(join(REPO, 'node_modules/.bin/tsdown'), ['--config-loader', 'native', '--filter', dir], { cwd: REPO })
  return { tscMs: t1 - t0, bundleMs: now() - t1 }
}

/**
 * Make a package's change loadable: in built mode rebuild it; in source mode its source file is what runs, so rewrite it
 * unchanged, which is what an editor's save does to a file it did not change.
 * @returns the milliseconds of each step.
 */
async function rebuild(dir: string): Promise<{ tscMs: number, bundleMs: number }> {
  if (MODE === 'built') return rebuildHost(dir)
  if (dir !== TOOL_DIR) writeFileSync(join(REPO, dir, 'src', 'index.ts'), readFileSync(join(REPO, dir, 'src', 'index.ts')))
  return { tscMs: 0, bundleMs: 0 }
}

/** Put a marker at the end of the working-directory tool's description, in its source. */
function markDescription(marker: string): void {
  const path = join(REPO, TOOL_SOURCE)
  const text = readFileSync(path, 'utf8').replace(/ \[swap [^\]]*\]'/, '\'')
  writeFileSync(path, text.replace(/(description: 'Read the current working directory[^']*)'/, `$1 [swap ${marker}]'`))
}

/**
 * Copy a package's built entry beside its `lib/`, under `built/<sha256 of the file>/`, as plan §3.2's `built/` proposes.
 * Inside the package's own folder the copy resolves its imports from the same `node_modules`, so it loads no second
 * copy of a shared package.
 * @returns the copy's file URL.
 */
function placeByHash(dir: string): string {
  const source = join(REPO, dir, 'lib', 'index.js')
  const sha = createHash('sha256').update(readFileSync(source)).digest('hex').slice(0, 16)
  const target = join(REPO, dir, 'built', sha)
  mkdirSync(target, { recursive: true })
  copyFileSync(source, join(target, 'index.js'))
  return pathToFileURL(join(target, 'index.js')).href
}

/** Point a row at a module URL through the profile's own patch, which hot reload reads again on change. */
function pointRow(home: string, row: string, url: string): void {
  const patch = join(home, '.delorun', 'profiles', 'default', 'cordis.patch.yml')
  const text = readFileSync(patch, 'utf8').replace(/\n# swap-row-start[\s\S]*# swap-row-end\n/, '\n')
  writeFileSync(patch, `${text.trimEnd()}\n# swap-row-start\n- id: ${row}\n  name: '${url}'\n# swap-row-end\n`)
}

// ── the experiments ───────────────────────────────────────────────────────────

type Experiment = (ctx: Context, stub: HoldingStub, home: string) => Promise<void>

/** Rebuild the tool with a new marker and wait until the registry shows it. */
async function toolSwap(ctx: Context, label: string, index: number): Promise<{ marker: string, live: number | undefined }> {
  const marker = `${label}-${String(Date.now())}-${String(index)}`
  const t0 = now()
  markDescription(marker)
  const build = await rebuild(TOOL_DIR)
  const built = now()
  const live = await until(() => toolDescription(ctx)?.includes(marker) === true, 30_000)
  emit({ experiment: label, mode: MODE, run: index, ...build, swapMs: live, editToLiveMs: live === undefined ? undefined : built - t0 + live })
  return { marker, live }
}

const EXPERIMENTS: Record<string, Experiment> = {
  /** E1: the tool package rebuilt in place, swapped by hot reload's watch of its `lib/` (overlay hmr-root-tool.yml). */
  async 'tool-in-place'(ctx) {
    for (let index = 0; index < RUNS; index++) await toolSwap(ctx, 'tool-in-place', index)
  },

  /** E2: the same swap while a turn is streaming; the held reply then calls the tool. Does the turn finish, and which code ran? */
  async 'tool-during-turn'(ctx, stub, home) {
    for (let index = 0; index < RUNS; index++) {
      const { sessionId } = await sessionsOf(ctx).create({ cwd: home })
      const before = stub.seen.length
      stub.script(
        { reply: { kind: 'tool', id: `toolu_swap_${String(index)}`, name: 'working_directory', input: '{}' }, holdMs: 6000 },
        { reply: { kind: 'text', chunks: ['done'] } },
      )
      const running = turn(ctx, sessionId, `swap turn ${String(index)}`)
      await until(() => stub.seen.length > before, 10_000)
      const { marker, live } = await toolSwap(ctx, 'tool-during-turn', index)
      const ended = await running
      const requests = stub.seen.slice(before)
      emit({
        experiment: 'tool-during-turn', mode: MODE, run: index, swapMs: live, turn: ended,
        heldStreamAborted: requests[0]?.aborted, followUpRequests: requests.length - 1,
        followUpCarriesNewDescription: requests[1]?.toolDescription?.includes(marker),
        tail: ended.reason === 'idle' ? undefined : await lastEvents(ctx, sessionId),
      })
    }
  },

  /** E3: the tool's built entry copied under built/<sha>/ and its row pointed at it through the profile patch. */
  async 'tool-by-hash'(ctx, _stub, home) {
    for (let index = 0; index < RUNS; index++) {
      const marker = `tool-by-hash-${String(Date.now())}-${String(index)}`
      const t0 = now()
      markDescription(marker)
      const build = await rebuild(TOOL_DIR)
      const t1 = now()
      const url = placeByHash(TOOL_DIR)
      const t2 = now()
      pointRow(home, 'tool-working-directory', url)
      const live = await until(() => toolDescription(ctx)?.includes(marker) === true, 30_000)
      emit({ experiment: 'tool-by-hash', mode: MODE, run: index, ...build, placeMs: t2 - t1, swapMs: live, editToLiveMs: live === undefined ? undefined : t2 - t0 + live, url: url.slice(-40) })
    }
  },

  /** E4: the `llm` service package rebuilt in place while a turn streams (overlay hmr-root-llm.yml). */
  async 'llm-during-turn'(ctx, stub, home) {
    for (let index = 0; index < RUNS; index++) {
      const service = ctx.get('llm')
      const { sessionId } = await sessionsOf(ctx).create({ cwd: home })
      const before = stub.seen.length
      stub.script({ reply: { kind: 'text', chunks: ['held answer'] }, holdMs: 6000 }, { reply: { kind: 'text', chunks: ['retried answer'] } })
      const running = turn(ctx, sessionId, `llm swap turn ${String(index)}`)
      await until(() => stub.seen.length > before, 10_000)
      const t0 = now()
      const build = await rebuild(LLM_DIR)
      const built = now()
      const live = await until(() => ctx.get('llm') !== undefined && ctx.get('llm') !== service, 30_000)
      const ended = await running
      const requests = stub.seen.slice(before)
      emit({
        experiment: 'llm-during-turn', mode: MODE, run: index, ...build, swapMs: live, editToLiveMs: live === undefined ? undefined : built - t0 + live,
        serviceReplaced: ctx.get('llm') !== service, turn: ended, heldStreamAborted: requests[0]?.aborted, requests: requests.length,
        tail: await lastEvents(ctx, sessionId),
      })
      await sleep(1000)
    }
  },
}

// ── main ──────────────────────────────────────────────────────────────────────

const experiment = process.argv[2] ?? ''
const body = EXPERIMENTS[experiment]
if (body === undefined) throw new Error(`unknown experiment ${experiment}; one of ${Object.keys(EXPERIMENTS).join(', ')}`)
const original = readFileSync(join(REPO, TOOL_SOURCE), 'utf8')
const stub = await startHoldingStub()
const upstream = upstreamDependencies()
let root: Context | undefined
let booted: BootedProfile | undefined
const { home, profile } = await prepareHome(output, undefined, true)
const startedAt = now()
try {
  await startForeground({ home: home.path, profile, open: false, output, env: { ...output.env, DEEPSEEK_BASE_URL: stub.baseURL }, patchFiles: flagValues('--patch') }, {
    ...upstream,
    async runProfile(options) {
      const { runProfile } = await import('@deepseek-ai/dsh/profile-boot')
      const { ctx, shutdown } = await runProfile(options)
      root = ctx
      booted = { configSchemas: configSchemasOf(ctx), settleSecretValues: (home, profile) => settleSecretValues(ctx, home, profile, configSchemasOf(ctx)), rows: () => bootedRows(ctx), providerOf: name => serviceProvider(ctx, name), releaseTurns: () => { ctx.get('delorunTurnGate')?.release() }, shutdown: code => shutdown.shutdown(code), dispose: () => disposeOutsideReload(ctx), watchChats: () => {}, watchUpdates: () => Promise.resolve(), studio: () => undefined, studioLink: () => ({ kind: 'unavailable', reason: 'the Host serves no studio' }), reload: async () => Promise.resolve({ ok: true }) }
      return booted
    },
  })
  emit({ experiment, mode: MODE, started: true, startMs: now() - startedAt })
  if (root === undefined) throw new Error('the Host did not boot')
  // Let hot reload's watchers report the files they found, so the first measurement is not a boot-window one.
  await sleep(4000)
  // Which URLs Node's module cache holds for the swapped packages: hot reload matches a changed file by its real path.
  const hmr = root.get('hmr') as { internal?: { loadCache?: Map<string, unknown> } } | undefined
  const cached = [...Map.prototype.keys.call(hmr?.internal?.loadCache ?? new Map<string, unknown>()) as Iterable<string>]
  emit({ experiment, cachedModules: cached.filter(url => /tool-working-directory|\/llm\/llm\/|dsh-llm\//.test(url)) })
  await body(root, stub, process.env.HOME ?? '')
} catch (error) {
  emit({ experiment, failed: error instanceof Error ? error.stack : String(error) })
} finally {
  writeFileSync(join(REPO, TOOL_SOURCE), original)
  await booted?.shutdown(0)
  // Leave lib/ built from the restored source.
  if (MODE === 'built') await rebuildHost(TOOL_DIR)
  await stub.close()
  process.exit(0)
}
