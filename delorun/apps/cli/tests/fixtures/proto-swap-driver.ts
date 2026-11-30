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
import { appendFileSync, copyFileSync, cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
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
import { isTurnRequest, replyEvents, sseFrame, toolResultsOf, type ScriptedReply } from '../../../benchmarks/src/suites/turn/model-stub.ts'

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
interface SeenRequest { readonly at: number, readonly toolDescription: string | undefined, readonly toolErrors: readonly boolean[], readonly toolText: string, ended: boolean, aborted: boolean }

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
      const entry: SeenRequest = { at: now(), toolDescription: tools.find(tool => tool.name === 'working_directory')?.description, toolErrors: toolResultsOf(body).map(result => result.isError), toolText: JSON.stringify((body as { messages?: { content?: unknown }[] } | undefined)?.messages?.at(-1)?.content ?? '').slice(0, 300), ended: false, aborted: false }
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
  wait(request: { sessionId: string, timeoutMs?: number }, signal: AbortSignal): Promise<{ reason: string, state: unknown, output: unknown }>
}
const sessionsOf = (ctx: Context): Sessions => ctx.get('sessionController') as Sessions

/** The fiber running a row: a restart of the row replaces it. */
function rowFiber(ctx: Context, id: string): unknown {
  return [...ctx.loader.entries()].find(entry => entry.options.id === id)?.fiber
}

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
async function turn(ctx: Context, sessionId: string, text: string): Promise<{ reason: string, ms: number, output?: string, error?: string }> {
  const start = now()
  const signal = AbortSignal.timeout(120_000)
  try {
    await sessionsOf(ctx).prompt({ requestId: `swap-${String(++requestIds)}`, sessionId, mode: 'queue', content: [{ type: 'text', text }] }, signal)
    const waited = await sessionsOf(ctx).wait({ sessionId, timeoutMs: 110_000 }, signal)
    return { reason: waited.reason, ms: now() - start, output: JSON.stringify(waited.output).slice(0, 400) }
  } catch (error) {
    return { reason: 'error', ms: now() - start, error: error instanceof Error ? error.message : String(error) }
  }
}

/** The session's state after a turn, shortened, for checking how the turn ended. */
async function stateOf(ctx: Context, sessionId: string): Promise<string> {
  const controller = ctx.get('sessionController') as { state(request: { sessionId: string }, signal: AbortSignal): Promise<unknown> }
  try { return JSON.stringify(await controller.state({ sessionId }, AbortSignal.timeout(10_000))).slice(0, 600) } catch (error) { return `state failed: ${error instanceof Error ? error.message : String(error)}` }
}

/** The types and failure text of a session's history records, for comparing how a turn failed. */
async function eventsOf(ctx: Context, sessionId: string): Promise<string[]> {
  const controller = ctx.get('sessionController') as { events(request: { address: { kind: 'session', sessionId: string } }, signal: AbortSignal): Promise<{ records: { type: string, event?: { type: string, data?: unknown } }[] }> }
  try {
    const page = await controller.events({ address: { kind: 'session', sessionId } }, AbortSignal.timeout(10_000))
    return page.records.map(record => record.event).filter(event => event !== undefined)
      .filter(event => /error|fail|turn\/end|retry|notice/i.test(event.type) || /error/i.test(JSON.stringify(event.data ?? '')))
      .map(event => `${event.type} ${JSON.stringify(event.data ?? '').slice(0, 300)}`)
  } catch (error) { return [`events failed: ${error instanceof Error ? error.message : String(error)}`] }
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
function placeByHash(dir: string): { url: string, sha: string } {
  const source = join(REPO, dir, 'lib', 'index.js')
  const sha = createHash('sha256').update(readFileSync(source)).digest('hex').slice(0, 16)
  const target = join(REPO, dir, 'built', sha)
  mkdirSync(target, { recursive: true })
  copyFileSync(source, join(target, 'index.js'))
  return { url: pathToFileURL(join(target, 'index.js')).href, sha }
}

/**
 * Copy a package's whole built `lib/` under `built/<sha>/lib/`, with a marker comment so each swap gets a new hash. Relative
 * imports between its files keep working, and bare imports resolve from the package's own `node_modules`.
 * @returns the copied entry's file URL and the hash.
 */
function placeLibByHash(dir: string, marker: string): { url: string, sha: string } {
  const stage = join(REPO, dir, 'built', 'stage')
  cpSync(join(REPO, dir, 'lib'), stage, { recursive: true, filter: source => !source.endsWith('.tsbuildinfo') })
  appendFileSync(join(stage, 'index.js'), `\n// swap ${marker}\n`)
  const sha = createHash('sha256').update(readFileSync(join(stage, 'index.js'))).digest('hex').slice(0, 16)
  const target = join(REPO, dir, 'built', sha, 'lib')
  cpSync(stage, target, { recursive: true })
  // The build reads its own manifest (`../package.json`), so the copy is a package: manifest beside lib/.
  copyFileSync(join(REPO, dir, 'package.json'), join(REPO, dir, 'built', sha, 'package.json'))
  return { url: pathToFileURL(join(target, 'index.js')).href, sha }
}

/**
 * Swap a row for one that loads a module URL, through the profile's own patch, which hot reload reads again on change.
 * A patch cannot change a row's `name` (the Loader skips it with "name mismatch"), so the old row is switched off and a
 * new row, named by the hash, is inserted; the previous swap's inserted row is replaced by the new one.
 */
function swapRow(home: string, row: string, url: string, sha: string): void {
  const patch = join(home, '.delorun', 'profiles', 'default', 'cordis.patch.yml')
  const text = readFileSync(patch, 'utf8').replace(/\n# swap-row-start[\s\S]*# swap-row-end\n/, '\n')
  writeFileSync(patch, `${text.trimEnd()}\n# swap-row-start\n- id: ${row}\n  disabled: true\n- insert:\n  - id: ${row}-${sha}\n    name: '${url}'\n# swap-row-end\n`)
}

/** Remove the swap rows from the profile's patch. */
function unswapRows(home: string): void {
  const patch = join(home, '.delorun', 'profiles', 'default', 'cordis.patch.yml')
  writeFileSync(patch, readFileSync(patch, 'utf8').replace(/\n# swap-row-start[\s\S]*# swap-row-end\n/, '\n'))
}

// ── the experiments ───────────────────────────────────────────────────────────

/** One experiment: the root context, the stub, and the folder its chats work in. */
type Experiment = (ctx: Context, stub: HoldingStub, project: string) => Promise<void>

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


/**
 * Swap the row providing a service to a hashed copy of its package while a turn is held open, recording the
 * recomposition's answer (hot reload's `reconcileProfile` result), whether the row was replaced and how the turn ended.
 * @param callTool - whether the held reply then calls `working_directory`, which injects `workingDirectory`.
 */
async function serviceByHash(ctx: Context, stub: HoldingStub, project: string, service: string, dir: string, callTool: boolean): Promise<void> {
  const home = process.env.HOME ?? ''
  const hmr = ctx.get('hmr') as { reconcileProfile: (...args: unknown[]) => Promise<{ restartReason?: string, pending?: unknown[], warnings?: unknown[] }> }
  const answers: unknown[] = []
  const reconcile = hmr.reconcileProfile.bind(hmr)
  hmr.reconcileProfile = async (...args: unknown[]) => {
    const result = await reconcile(...args)
    answers.push({ restartReason: result.restartReason, pending: result.pending?.length, warnings: result.warnings?.map(String).slice(0, 3) })
    return result
  }
  const provider = () => [...ctx.loader.entries()].find(row => [...row.fiber?.provisions ?? []].some(impl => impl.name === service))
  for (let index = 0; index < RUNS; index++) {
    if (ctx.get('sessionController') === undefined) { emit({ experiment: service, run: index, stopped: 'no session controller' }); return }
    const before = provider()
    const rowId = before?.options.id ?? ''
    const fiber = before?.fiber
    const { sessionId } = await sessionsOf(ctx).create({ cwd: project })
    const seen = stub.seen.length
    stub.script(
      callTool
        ? { reply: { kind: 'tool', id: `toolu_svc_${String(index)}`, name: 'working_directory', input: '{}' }, holdMs: 6000 }
        : { reply: { kind: 'text', chunks: ['held answer'] }, holdMs: 6000 },
      ...callTool ? [{ reply: { kind: 'text', chunks: ['done'] } } as const] : [],
    )
    const running = turn(ctx, sessionId, `${service} swap turn ${String(index)}`)
    await until(() => stub.seen.length > seen, 10_000)
    answers.length = 0
    const t0 = now()
    const { url, sha } = placeLibByHash(dir, `${String(Date.now())}-${String(index)}`)
    swapRow(home, rowId.replace(/-[0-9a-f]{16}$/, ''), url, sha)
    const live = await until(() => answers.length > 0 && provider() !== undefined, 30_000)
    const replaced = provider()?.fiber !== fiber
    const ended = await running
    const requests = stub.seen.slice(seen)
    emit({
      experiment: `${service}-by-hash`, mode: MODE, run: index, row: rowId, answeredMs: live, editToLiveMs: replaced && live !== undefined ? live : undefined,
      answers: [...answers], rowReplaced: replaced, newRow: provider()?.options.id, turn: ended, heldStreamAborted: requests[0]?.aborted,
      toolResultErrors: requests[1]?.toolErrors, toolResultText: requests[1]?.toolText?.slice(0, 160), elapsedMs: now() - t0,
    })
    unswapRows(home)
    await until(() => answers.length > 1, 15_000)
    await sleep(1500)
  }
}

const EXPERIMENTS: Record<string, Experiment> = {
  /** E1: the tool package rebuilt in place, swapped by hot reload's watch of its `lib/` (overlay hmr-root-tool.yml). */
  async 'tool-in-place'(ctx) {
    for (let index = 0; index < RUNS; index++) await toolSwap(ctx, 'tool-in-place', index)
  },

  /** E2: the same swap while a turn is streaming; the held reply then calls the tool. Does the turn finish, and which code ran? */
  async 'tool-during-turn'(ctx, stub, project) {
    for (let index = 0; index < RUNS; index++) {
      const { sessionId } = await sessionsOf(ctx).create({ cwd: project })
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
        followUpCarriesNewDescription: requests[1]?.toolDescription?.includes(marker), toolResultErrors: requests[1]?.toolErrors, toolResultText: requests[1]?.toolText,
        state: await stateOf(ctx, sessionId),
      })
    }
  },

  /** E2 baseline: the same held turn calling the tool, with no swap, to tell a swap's effect from the tool's own result. */
  async 'tool-turn-baseline'(ctx, stub, project) {
    for (let index = 0; index < 2; index++) {
      const { sessionId } = await sessionsOf(ctx).create({ cwd: project })
      const before = stub.seen.length
      stub.script(
        { reply: { kind: 'tool', id: `toolu_base_${String(index)}`, name: 'working_directory', input: '{}' }, holdMs: 1000 },
        { reply: { kind: 'text', chunks: ['done'] } },
      )
      const ended = await turn(ctx, sessionId, `baseline turn ${String(index)}`)
      const requests = stub.seen.slice(before)
      emit({ experiment: 'tool-turn-baseline', mode: MODE, run: index, turn: ended, toolResultErrors: requests[1]?.toolErrors, toolResultText: requests[1]?.toolText })
    }
  },

  /** The packages in the process entry's static import graph: a change to any of them takes hot reload's restart path. */
  async 'host-graph'(ctx) {
    const hmr = ctx.get('hmr') as { externals?: Set<string> } | undefined
    const packages = new Map<string, number>()
    for (const url of hmr?.externals ?? []) {
      const match = /\/(packages\/[^/]+\/[^/]+|vendor\/[^/]+|delorun\/(?:packages|apps)\/[^/]+|apps\/[^/]+)\//.exec(url) ?? /node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(url)
      const key = match?.[1] ?? 'other'
      packages.set(key, (packages.get(key) ?? 0) + 1)
    }
    const rows = [...ctx.loader.entries()].map(entry => entry.options.name)
    emit({ experiment: 'host-graph', mode: MODE, modules: hmr?.externals?.size, packages: Object.fromEntries([...packages].sort()), loaderRows: rows.length })
  },

  /**
   * The host graph from the CLI's real entry: imports `bin.ts` (it runs `main` only as the entry, `import.meta.main`) and
   * walks its module job the way hot reload does: with `node_modules`, as `hostModules()` (the `host-module` reason),
   * and without, as `externals` (the source watch's full-restart set).
   */
  async 'host-graph-real'(ctx) {
    const bin = pathToFileURL(join(REPO, 'delorun/apps/cli/src/bin.ts')).href
    await import(bin)
    // Node's LoadCache answers `get(url)` with the module job itself, as hot reload's `esmJob` reads it.
    const hmr = ctx.get('hmr') as { internal?: { loadCache?: { get(url: string): Job | undefined } } } | undefined
    type Job = { url?: string, linked?: unknown }
    const jobOf = (url: string): Job | undefined => hmr?.internal?.loadCache?.get(url)
    const walk = async (root: Job, nodeModules: boolean): Promise<Set<string>> => {
      const seen = new Set<string>()
      const visit = async (job: Job | undefined): Promise<void> => {
        if (job?.url === undefined) return
        if (seen.has(job.url) || job.url.startsWith('node:') || (!nodeModules && job.url.includes('/node_modules/'))) return
        seen.add(job.url)
        const linked = await Promise.resolve(job.linked).catch(() => [])
        await Promise.all(Array.from(linked as Iterable<Job | undefined>).map(visit))
      }
      await visit(root)
      return seen
    }
    const root = jobOf(bin)
    if (root === undefined) throw new Error('bin.ts is not in the module cache')
    const packageOf = (url: string): string => (/\/node_modules\/\.pnpm\/[^/]+\/node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(url)
      ?? /\/node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(url)
      ?? /\/(packages\/[^/]+\/[^/]+|vendor\/[^/]+|delorun\/(?:packages|apps)\/[^/]+|apps\/[^/]+)\//.exec(url))?.[1] ?? 'other'
    const summary = (urls: Set<string>) => {
      const packages = [...new Set([...urls].map(packageOf))].sort()
      return { modules: urls.size, packageCount: packages.length, packages }
    }
    const hostModules = await walk(root, true)
    const externals = await walk(root, false)
    const probe = ['packages/session/tool-working-directory', 'packages/session/working-directory', 'packages/api/session-controller', 'packages/llm/llm', 'packages/client/ui-chat']
    emit({
      experiment: 'host-graph-real', mode: MODE, hostModules: summary(hostModules), externals: summary(externals),
      inHostModules: Object.fromEntries(probe.map(dir => [dir, [...hostModules].some(url => url.includes(`/${dir}/`))])),
    })
  },

  /**
   * The services a running turn holds: from the rows providing `sessionController`, `agents` and `sessions`, every service
   * they inject, then every service those services' providers inject, and so on. Compared with CORE_SERVICES.
   */
  async 'held-services'(ctx) {
    const rows = [...ctx.loader.entries()]
    type Row = (typeof rows)[number]
    const provides = (row: Row): string[] => [...row.fiber?.provisions ?? []].map(impl => impl.name)
    // A fiber's inject is a dictionary keyed by service name.
    const injects = (row: Row): string[] => Object.keys(row.fiber?.inject ?? {})
    const providerOf = new Map<string, Row>()
    for (const row of rows) for (const name of provides(row)) providerOf.set(name, row)
    const held = new Set<string>()
    const queue = ['sessionController', 'agents', 'sessions']
    while (queue.length > 0) {
      const service = queue.shift() ?? ''
      if (held.has(service)) continue
      held.add(service)
      const row = providerOf.get(service)
      if (row !== undefined) queue.push(...injects(row).filter(name => !held.has(name)))
    }
    const list = [...held].sort().map(service => ({ service, row: providerOf.get(service)?.options.id, package: providerOf.get(service)?.options.name }))
    emit({ experiment: 'held-services', mode: MODE, count: list.length, services: list, providersWithAnyService: [...providerOf.keys()].length })
  },

  /** E7: the row providing `sessionController` swapped by hash during a held turn: what the recomposition answers. */
  async 'controller-by-hash'(ctx, stub, project) {
    await serviceByHash(ctx, stub, project, 'sessionController', 'packages/api/session-controller', false)
  },

  /** E8: a small service a tool injects (`workingDirectory`) swapped by hash during a turn that then calls the tool. */
  async 'service-leaf-by-hash'(ctx, stub, project) {
    await serviceByHash(ctx, stub, project, 'workingDirectory', 'packages/session/working-directory', true)
  },

  /** E3: the tool's built entry copied under built/<sha>/ and its row pointed at it through the profile patch. */
  async 'tool-by-hash'(ctx) {
    const home = process.env.HOME ?? ''
    for (let index = 0; index < RUNS; index++) {
      const marker = `tool-by-hash-${String(Date.now())}-${String(index)}`
      const t0 = now()
      markDescription(marker)
      const build = await rebuild(TOOL_DIR)
      const t1 = now()
      const { url, sha } = placeByHash(TOOL_DIR)
      const t2 = now()
      swapRow(home, 'tool-working-directory', url, sha)
      const live = await until(() => toolDescription(ctx)?.includes(marker) === true, 30_000)
      emit({ experiment: 'tool-by-hash', mode: MODE, run: index, ...build, placeMs: t2 - t1, swapMs: live, editToLiveMs: live === undefined ? undefined : t2 - t0 + live, url: url.slice(-40) })
    }
  },

  /** E4: the `llm` service package rebuilt in place while a turn streams (overlay hmr-root-llm.yml). */
  async 'llm-during-turn'(ctx, stub, project) {
    for (let index = 0; index < RUNS; index++) {
      const service = rowFiber(ctx, 'llm')
      const { sessionId } = await sessionsOf(ctx).create({ cwd: project })
      const before = stub.seen.length
      stub.script({ reply: { kind: 'text', chunks: ['held answer'] }, holdMs: 6000 }, { reply: { kind: 'text', chunks: ['retried answer'] } })
      const running = turn(ctx, sessionId, `llm swap turn ${String(index)}`)
      await until(() => stub.seen.length > before, 10_000)
      const t0 = now()
      const build = await rebuild(LLM_DIR)
      const built = now()
      const live = await until(() => rowFiber(ctx, 'llm') !== undefined && rowFiber(ctx, 'llm') !== service, 30_000)
      const ended = await running
      const requests = stub.seen.slice(before)
      emit({
        experiment: 'llm-during-turn', mode: MODE, run: index, ...build, swapMs: live, editToLiveMs: live === undefined ? undefined : built - t0 + live,
        serviceReplaced: rowFiber(ctx, 'llm') !== service, turn: ended, heldStreamAborted: requests[0]?.aborted, requests: requests.length,
        state: await stateOf(ctx, sessionId),
      })
      await sleep(1000)
    }
  },

  /**
   * E5: the `llm` service package swapped by a hashed path while a turn streams: its row switched off, a row loading
   * built/<sha>/lib/index.js inserted. The process already imported @deepseek-ai/dsh-llm statically, so this loads a
   * second copy of it. Then a second turn on the new service.
   */
  async 'llm-by-hash'(ctx, stub, project) {
    const home = process.env.HOME ?? ''
    let previous = 'llm'
    for (let index = 0; index < RUNS; index++) {
      if (ctx.get('sessionController') === undefined) { emit({ experiment: 'llm-by-hash', run: index, stopped: 'no session controller' }); return }
      const fiber = rowFiber(ctx, previous)
      const before = ctx.get('llm') as object | undefined
      const constructorBefore = before?.constructor
      const { sessionId } = await sessionsOf(ctx).create({ cwd: project })
      const seen = stub.seen.length
      stub.script({ reply: { kind: 'text', chunks: ['held answer'] }, holdMs: 6000 })
      const running = turn(ctx, sessionId, `llm hash turn ${String(index)}`)
      await until(() => stub.seen.length > seen, 10_000)
      const t0 = now()
      const { url, sha } = placeLibByHash(LLM_DIR, `${String(Date.now())}-${String(index)}`)
      const t1 = now()
      swapRow(home, 'llm', url, sha)
      const live = await until(() => rowFiber(ctx, `llm-${sha}`) !== undefined && ctx.get('llm') !== undefined, 30_000)
      const ended = await running
      const requests = stub.seen.slice(seen)
      const after = ctx.get('llm') as object | undefined
      stub.script({ reply: { kind: 'text', chunks: ['answer on the swapped service'] } })
      const second = await turn(ctx, sessionId, `llm hash second turn ${String(index)}`)
      const hmr = ctx.get('hmr') as { internal?: { loadCache?: Map<string, unknown> } } | undefined
      const copies = [...Map.prototype.keys.call(hmr?.internal?.loadCache ?? new Map<string, unknown>()) as Iterable<string>]
        .filter(entry => /\/llm\/llm\/(lib|built\/[0-9a-f]+\/lib)\/index\.js$/.test(entry)).map(entry => entry.replace(/.*\/llm\/llm\//, ''))
      emit({
        experiment: 'llm-by-hash', mode: MODE, run: index, placeMs: t1 - t0, swapMs: live, editToLiveMs: live === undefined ? undefined : t1 - t0 + live,
        oldRowStopped: rowFiber(ctx, previous) === undefined || rowFiber(ctx, previous) !== fiber,
        serviceAfter: after !== undefined, newClass: after !== undefined && after.constructor !== constructorBefore, llmCopiesLoaded: copies,
        turn: ended, heldStreamAborted: requests[0]?.aborted, secondTurn: second, state: await stateOf(ctx, sessionId),
      })
      previous = `llm-${sha}`
      await sleep(1000)
    }
  },

  /**
   * E6: module identity across copies. A turn whose model request fails (the stub answers HTTP 500 when nothing is
   * scripted), before and after the `llm` row is swapped to a hashed copy, comparing how the failure is recorded.
   */
  async 'llm-error-identity'(ctx, _stub, project) {
    const home = process.env.HOME ?? ''
    const failure = async (label: string): Promise<Record<string, unknown>> => {
      const { sessionId } = await sessionsOf(ctx).create({ cwd: project })
      const ended = await turn(ctx, sessionId, `failing turn ${label}`)
      return { label, reason: ended.reason, ms: Math.round(ended.ms), events: await eventsOf(ctx, sessionId) }
    }
    const before = await failure('before')
    const { url, sha } = placeLibByHash(LLM_DIR, `${String(Date.now())}-identity`)
    swapRow(home, 'llm', url, sha)
    const live = await until(() => rowFiber(ctx, `llm-${sha}`) !== undefined && ctx.get('sessionController') !== undefined, 30_000)
    await sleep(500)
    const after = await failure('after')
    emit({ experiment: 'llm-error-identity', mode: MODE, swapMs: live, before, after })
  },
}

// ── main ──────────────────────────────────────────────────────────────────────

const experiment = process.argv[2] ?? ''
const body = EXPERIMENTS[experiment]
if (body === undefined) throw new Error(`unknown experiment ${experiment}; one of ${Object.keys(EXPERIMENTS).join(', ')}`)
const original = readFileSync(join(REPO, TOOL_SOURCE), 'utf8')
const stub = await startHoldingStub()
// The DeepSeek adapter reads its endpoint from the process environment, so the in-process Host needs it here.
process.env.DEEPSEEK_BASE_URL = stub.baseURL
// PROTO_ENTRY=bin: hot reload takes the process entry from argv[1], so point it at the CLI's real entry and load that
// first; its host graph and `externals` are then the ones `delorun start` has, not the driver's.
if (process.env.PROTO_ENTRY === 'bin') {
  const bin = join(REPO, 'delorun/apps/cli/src/bin.ts')
  process.argv[1] = bin
  await import(pathToFileURL(bin).href)
}
const upstream = upstreamDependencies()
let root: Context | undefined
let booted: BootedProfile | undefined
const { home, profile } = await prepareHome({ ...output, env: { ...process.env } }, undefined, true)
const startedAt = now()
try {
  await startForeground({ home: home.path, profile, open: false, output, env: { ...process.env }, patchFiles: flagValues('--patch') }, {
    ...upstream,
    async runProfile(options) {
      const { runProfile } = await import('@deepseek-ai/dsh/profile-boot')
      const { ctx, shutdown } = await runProfile(options)
      root = ctx
      booted = { configSchemas: configSchemasOf(ctx), settleSecretValues: (home, profile) => settleSecretValues(ctx, home, profile, configSchemasOf(ctx)), rows: () => bootedRows(ctx), providerOf: name => serviceProvider(ctx, name), releaseTurns: () => { ctx.get('delorunTurnGate')?.release() }, shutdown: code => shutdown.shutdown(code), dispose: () => disposeOutsideReload(ctx), watchChats: () => {}, watchUpdates: () => Promise.resolve(), studio: () => undefined, studioLink: () => ({ kind: 'unavailable', reason: 'the Host serves no studio' }), reload: async () => Promise.resolve({ ok: true }) }
      return booted
    },
  })
  emit({ experiment, mode: MODE, entry: process.env.PROTO_ENTRY ?? 'driver', started: true, startMs: now() - startedAt })
  if (root === undefined) throw new Error('the Host did not boot')
  // Let hot reload's watchers report the files they found, so the first measurement is not a boot-window one.
  await sleep(4000)
  // Which URLs Node's module cache holds for the swapped packages: hot reload matches a changed file by its real path.
  const hmr = root.get('hmr') as { internal?: { loadCache?: Map<string, unknown> }, externals?: Set<string> } | undefined
  const cached = [...Map.prototype.keys.call(hmr?.internal?.loadCache ?? new Map<string, unknown>()) as Iterable<string>]
  const swapped = cached.filter(url => /tool-working-directory|\/llm\/llm\//.test(url))
  // A changed file in the entry's static import graph ("externals") takes hot reload's full-restart path, loader.exit().
  emit({ experiment, cachedModules: swapped, inHostGraph: swapped.filter(url => hmr?.externals?.has(url) === true), hostGraphSize: hmr?.externals?.size })
  const loader = root.loader as { exit?: (...args: unknown[]) => unknown }
  const exit = loader.exit?.bind(loader)
  loader.exit = (...args: unknown[]) => { emit({ experiment, loaderExit: true, at: now() }); return exit?.(...args) }
  const project = join(process.env.HOME ?? '', 'project')
  mkdirSync(project, { recursive: true })
  await body(root, stub, project)
} catch (error) {
  emit({ experiment, failed: error instanceof Error ? error.stack : String(error) })
} finally {
  writeFileSync(join(REPO, TOOL_SOURCE), original)
  unswapRows(process.env.HOME ?? '')
  await booted?.shutdown(0)
  // Leave lib/ built from the restored source.
  if (MODE === 'built') await rebuildHost(TOOL_DIR)
  await stub.close()
  process.exit(0)
}
