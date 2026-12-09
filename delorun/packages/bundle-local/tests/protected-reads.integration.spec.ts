/**
 * The protected home and the search tools of a Delorun CLI profile. Every row of the composed profile that mounts
 * `@deepseek-ai/dsh-tool-fs-search`, the rows inside each agent preset included, is mounted with its composed config
 * beside upstream's local sandbox provider configured with the composed `sandbox` row, and `glob` and `grep` run over a
 * temporary Delorun home. A search rooted under the home, or reaching it through a workspace link, is refused with
 * `SEARCH_SANDBOX_DENIED`; a wider search leaves the home's paths out and keeps C1's read exemptions; a search outside
 * the home is unchanged. With upstream's sandbox row, which protects no home, the same rows search the home as
 * upstream's tools do.
 *
 * The sessions run on the host's network with the abstract-socket risk accepted, the widest network a session has,
 * which shares the host's network with the default's file protection. A search asks the provider for no network
 * whatever the session's is (#222): on the default network it runs while an abstract socket listens, as a desktop's
 * X server and session bus do, and a command wrapped as a search reaches no server the session's own network reaches.
 * The socket those specs hold listens in a user and network namespace of their own, since an abstract name in the
 * machine's namespace would refuse the commands of every other run on it.
 */
import { execFile, spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { interpolate, type EntryOptions } from '@deepseek-ai/cordis-plugin-loader'
import { provideWorkingDirectoryFixture } from '@deepseek-ai/dsh-agent-loop-testkit'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { SandboxNetwork } from '@deepseek-ai/dsh-sandbox'
import { LocalSandboxProvider } from '@deepseek-ai/dsh-sandbox-local'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import * as ToolFsSearch from '@deepseek-ai/dsh-tool-fs-search'
import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { LOCAL_ROWS } from '../src/profile.ts'
import { createTestHome, DELORUN_PROFILE, type TestHome } from './profiles.ts'

/** The module whose rows register `glob` and `grep`. */
const SEARCH_MODULE = '@deepseek-ai/dsh-tool-fs-search'

/** One composed row that mounts the search tools. */
interface SearchRow {
  /** The row's place in the composition: the ids from the top level down, such as `preset-standard/tool-fs-search`. */
  readonly path: string
  /** The row's composed config. */
  readonly config: Record<string, unknown>
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** Whether a value is a loader entry: a mapping with a string `id` and `name`, as every composed row carries. */
const isEntry = (value: unknown): value is EntryOptions =>
  isRecord(value) && typeof value['id'] === 'string' && typeof value['name'] === 'string'

/**
 * The rows an entry mounts below it: a group's entries and an agent preset's plugin list.
 * @param entry - a composed entry.
 * @returns its child entries; none for a plain row.
 */
function children(entry: EntryOptions): EntryOptions[] {
  const config: unknown = entry.config
  if (Array.isArray(config)) return config.filter(isEntry)
  if (isRecord(config) && Array.isArray(config['plugins'])) return config['plugins'].filter(isEntry)
  return []
}

/**
 * Every row of a composition that can mount the search tools: each row naming {@link SEARCH_MODULE} under no row whose
 * `disabled` is literally `true`, at any depth.
 * @param entries - a composed entry list.
 * @param parent - the path of the entry that holds the list.
 * @returns the rows, in composition order.
 */
function searchRows(entries: readonly EntryOptions[], parent: string): SearchRow[] {
  return entries.flatMap((entry) => {
    if (entry.disabled === true) return []
    const path = parent === '' ? String(entry.id) : `${parent}/${String(entry.id)}`
    const own = entry.name === SEARCH_MODULE ? [{ path, config: isRecord(entry.config) ? entry.config : {} }] : []
    return [...own, ...searchRows(children(entry), path)]
  })
}

/**
 * The session's network: the host's, with the abstract-socket risk accepted. For the host's network the provider
 * expresses the same file protection and no network arguments, so the searches are confined as on the default network.
 */
const NETWORK: SandboxNetwork = { mode: 'host', abstractSockets: 'accepted' }

/** The temporary Harness home, which is the Delorun home of the composition's `sandbox` row. */
const base = mkdtempSync(join(tmpdir(), 'delorun-protected-reads-'))
const home: TestHome = createTestHome(base)
const workspace = join(base, 'work')
const composed = home.rows(DELORUN_PROFILE)
const rows = searchRows(composed, '')

mkdirSync(join(home.dir, 'secrets'))
writeFileSync(join(home.dir, 'secrets', 'key.txt'), 'needle secret\n')
writeFileSync(join(home.dir, '.credentials.yaml'), 'needle credential\n')
mkdirSync(join(home.dir, 'runtimes'))
writeFileSync(join(home.dir, 'runtimes', 'tool.txt'), 'needle runtime\n')
mkdirSync(workspace)
writeFileSync(join(workspace, 'notes.txt'), 'needle work\n')
symlinkSync(home.dir, join(workspace, 'home-link'), 'dir')
symlinkSync(join(home.dir, 'secrets'), join(workspace, 'secrets-link'), 'dir')

/**
 * The composed `sandbox` row's config, with its `!!js` values evaluated as the loader evaluates them in a runtime
 * process whose harness home is the temporary home.
 * @returns the provider config.
 */
function composedSandboxConfig(): Record<string, unknown> {
  const row = composed.find(entry => entry.id === 'sandbox')
  if (!isRecord(row?.config)) throw new Error('the composed Delorun CLI profile has no configured sandbox row')
  const dshHomePath = (): string => home.dir
  const config: unknown = interpolate({ dshHomePath }, row.config)
  if (!isRecord(config)) throw new Error('the composed sandbox row\'s config is not a mapping')
  return config
}

let ctx: Context | undefined
let calls = 0

afterEach(async () => {
  vi.restoreAllMocks()
  await ctx?.fiber.dispose()
  ctx = undefined
})

afterAll(() => { rmSync(base, { recursive: true, force: true }) })

/**
 * Mount one search row's config beside the local sandbox provider, as the composed profile mounts it.
 * @param config - the search row's composed config.
 * @param sandbox - the sandbox row's config.
 * @param network - the session's network; `undefined` for the default's.
 */
async function mount(config: Record<string, unknown>, sandbox: Record<string, unknown>, network: SandboxNetwork | undefined = NETWORK): Promise<void> {
  ctx = new Context()
  provideWorkingDirectoryFixture(ctx)
  // The search takes its policy from the session's; the workspace falls back to the session's directory. Without a
  // network the policy is the default's, as a workspace on Open that did not accept the risk resolves it.
  ctx.provide('sandboxPolicy', { resolve: () => (network === undefined ? {} : { network }) } as never)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolExecutor)
  await ctx.plugin(LocalSubprocessRuntime)
  await ctx.plugin(LocalSandboxProvider, sandbox)
  await ctx.plugin(ToolFsSearch, interpolate({}, config))
}

/**
 * Whether the local sandbox provider can confine a command on this host under the composed protection, which the
 * search tools need to run ripgrep under the protected home.
 * @returns true when a confined `true` exits 0; false only when no runner can confine on this host.
 * @throws Error when the wrap fails for any other reason, or the confined `true` does not exit 0.
 */
async function confinementUsable(): Promise<boolean> {
  const probe = new Context()
  await probe.plugin(LocalSandboxProvider, composedSandboxConfig())
  let argv: string[]
  try {
    argv = (await probe.sandbox.confine(['true'], { mode: 'read-only', workspaceRoot: workspace, network: NETWORK })).argv
  } catch (error) {
    // Only a host where no runner can confine skips the searches that run ripgrep; any other failure fails the file.
    if ((error as { readonly code?: unknown }).code !== 'SANDBOX_UNAVAILABLE') throw error
    console.warn(`protected-reads: confinement unavailable: ${String(error)}`)
    return false
  } finally {
    await probe.fiber.dispose()
  }
  const [program, ...rest] = argv
  if (program === undefined) throw new Error('protected-reads: the provider wrapped `true` to an empty command')
  const result = spawnSync(program, rest, { encoding: 'utf8', timeout: 30_000 })
  if (result.status !== 0) {
    throw new Error(`protected-reads: a confined \`true\` failed after the provider wrapped it (status ${String(result.status)}, signal ${String(result.signal)}): ${result.stderr}`)
  }
  return true
}

/** Whether searches under the protected home can run here; they fail closed where no runner can confine them. */
const CONFINED = await confinementUsable()

/**
 * Whether the runner chosen here can give a command no network, as bwrap can; Landlock refuses it, and a search then
 * runs on the session's network as before.
 * @returns true when the provider wraps a command with the network `off`.
 */
async function networkOffExpressed(): Promise<boolean> {
  if (!CONFINED) return false
  const probe = new Context()
  await probe.plugin(LocalSandboxProvider, composedSandboxConfig())
  try {
    await probe.sandbox.confine(['true'], { mode: 'read-only', workspaceRoot: workspace, network: { mode: 'off' } })
    return true
  } catch (error) {
    if ((error as { readonly code?: unknown }).code !== 'SANDBOX_UNSUPPORTED_POLICY') throw error
    return false
  } finally {
    await probe.fiber.dispose()
  }
}

/** Whether the search's own network, none, is expressed here. */
const OFF = await networkOffExpressed()

/** Whether this host lets an unprivileged process make a user and network namespace, where a socket can listen unseen. */
const NAMESPACES = process.platform === 'linux'
  && spawnSync('unshare', ['--user', '--map-current-user', '--net', 'true'], { stdio: 'ignore', timeout: 30_000 }).status === 0

/** The abstract name the held socket listens on, without its leading `@`. */
const HELD = 'delorun-protected-reads-x11-stand-in'

/** Listens on the abstract name in `argv[1]` and says `ready`; it runs until it is stopped. */
const HOLD = 'require("node:net").createServer().listen({ path: "\\0" + process.argv[1] }, () => { process.stdout.write("ready\\n") })'

/**
 * Hold a listening abstract Unix socket, as a desktop's X server holds `@/tmp/.X11-unix/X0`, in a user and network
 * namespace of its own, so that no other process on this machine sees it: the issue's reproduction.
 * @returns the holding process, once the socket listens; its `/proc/<pid>/net/unix` is its namespace's socket table.
 */
async function holdAbstractSocket(): Promise<ChildProcess> {
  const holder = spawn('unshare', ['--user', '--map-current-user', '--net', process.execPath, '-e', HOLD, HELD], { stdio: ['ignore', 'pipe', 'inherit'] })
  await new Promise<void>((resolve, reject) => {
    holder.once('error', reject)
    holder.once('exit', (code) => { reject(new Error(`the socket holder exited (${String(code)}) before it listened`)) })
    holder.stdout?.on('data', (chunk: Buffer) => { if (chunk.toString().includes('ready')) resolve() })
  })
  return holder
}

/** Connects to `127.0.0.1` on the port in `argv[1]` and prints what the server sends, `refused` on an error, or `timeout`. */
const CONNECT = 'const s = require("node:net").connect(Number(process.argv[1]), "127.0.0.1"); s.on("data", d => { process.stdout.write(String(d)); process.exit(0) }); s.on("error", () => { process.stdout.write("refused"); process.exit(0) }); setTimeout(() => { process.stdout.write("timeout"); process.exit(0) }, 10_000)'

/**
 * Run a wrapped argv and return what it printed.
 * @param argv - the wrapped argv.
 * @returns its standard output.
 */
async function output(argv: readonly string[]): Promise<string> {
  const [program, ...rest] = argv
  if (program === undefined) throw new Error('protected-reads: the provider wrapped the command to an empty argv')
  return new Promise((resolve) => { execFile(program, rest, { timeout: 30_000 }, (_error, stdout) => { resolve(stdout) }) })
}

/** One finished tool call. */
interface CallResult {
  readonly isError?: boolean
  readonly text: string
  readonly code: unknown
}

/**
 * Call a search tool from a session whose workspace is {@link workspace}.
 * @param name - `glob` or `grep`.
 * @param args - the tool arguments.
 * @returns whether it failed, its text and its error code.
 */
async function call(name: 'glob' | 'grep', args: Record<string, unknown>): Promise<CallResult> {
  if (ctx === undefined) throw new Error('no composition is mounted')
  const result = await executeToolFixture(ctx, {
    signal: new AbortController().signal,
    callId: ToolCallId(`protected-reads-${String(++calls)}`),
    name,
    arguments: args,
    agent: { session: { header: { id: 'session-protected-reads', cwd: workspace } } } as never,
  })
  const text = result.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('')
  return { isError: result.isError, text, code: result.isError === true ? result.error?.info?.['code'] : undefined }
}

/** A search the protected home refuses, through each spelling a model can reach it by. */
const REFUSED: readonly (readonly ['glob' | 'grep', Record<string, unknown>])[] = [
  ['glob', { pattern: '**/*', path: home.dir }],
  ['grep', { pattern: 'needle', path: join(home.dir, 'secrets') }],
  ['glob', { pattern: '**/*', path: 'home-link' }],
  ['grep', { pattern: 'needle', path: 'home-link/secrets' }],
  ['grep', { pattern: 'needle', path: 'secrets-link' }],
  ['glob', { pattern: '*.txt', path: 'secrets-link' }],
]

describe('the composed Delorun CLI profile', () => {
  it('mounts the search tools only from rows inside the agent presets', () => {
    // The web template disables the top-level row and each preset mounts its own, so a setting on the top-level row
    // reaches no model; the protection must hold without any setting on the rows below.
    expect(composed.find(entry => entry.id === 'tool-fs-search')?.disabled).toBe(true)
    expect(rows.length).toBeGreaterThan(0)
    for (const row of rows) expect(row.path).toMatch(/^preset-[^/]+\/tool-fs-search$/)
  })

  it('protects the home on the sandbox row only', () => {
    expect(composedSandboxConfig()).toMatchObject({ protectedHome: home.dir })
    expect(LOCAL_ROWS.map(row => row.id)).not.toContain('tool-fs-search')
  })
})

describe.each(rows)('the search tools of $path', ({ config }) => {
  it.each(REFUSED)('refuse %s over %j with SEARCH_SANDBOX_DENIED', async (name, args) => {
    await mount(config, composedSandboxConfig())
    const result = await call(name, args)
    expect(result).toMatchObject({ isError: true, code: 'SEARCH_SANDBOX_DENIED' })
    expect(result.text).not.toContain('needle secret')
    expect(result.text).not.toContain('key.txt')
  })

  it.skipIf(!CONFINED)('leave the home\'s paths out of a wider search and keep the read exemptions and the workspace', async () => {
    await mount(config, composedSandboxConfig())
    const globbed = await call('glob', { pattern: '**/*', path: base })
    expect(globbed.isError).not.toBe(true)
    expect(globbed.text).toContain('notes.txt')
    expect(globbed.text).toContain(join('runtimes', 'tool.txt'))
    expect(globbed.text).not.toContain('key.txt')
    expect(globbed.text).not.toContain('.credentials.yaml')
    const grepped = await call('grep', { pattern: 'needle', path: base })
    expect(grepped.text).toContain('needle work')
    expect(grepped.text).toContain('needle runtime')
    expect(grepped.text).not.toContain('needle secret')
  })

  it('search their own session\'s spilled output under the home, and refuse another session\'s', async () => {
    await mount(config, composedSandboxConfig())
    if (ctx === undefined) throw new Error('no composition is mounted')
    const spill = join(realpathSync(home.dir), 'spill')
    for (const id of ['session-protected-reads', 'session-other']) {
      mkdirSync(join(spill, id), { recursive: true })
      writeFileSync(join(spill, id, 'grep.txt'), `needle spilled for ${id}\n`)
    }
    // A spill store keeping each session's artifacts in its own directory, as the local store does.
    ctx.provide('spillStore', { sessionDirectory: (id: string) => join(spill, id) } as never)
    const grepped = await call('grep', { pattern: 'needle', path: join(spill, 'session-protected-reads') })
    expect(grepped.isError).not.toBe(true)
    expect(grepped.text).toContain('needle spilled for session-protected-reads')
    expect((await call('glob', { pattern: '**/*.txt', path: join(spill, 'session-protected-reads') })).text).toContain('grep.txt')
    for (const path of [join(spill, 'session-other'), spill]) {
      const refused = await call('grep', { pattern: 'needle', path })
      expect(refused).toMatchObject({ isError: true, code: 'SEARCH_SANDBOX_DENIED' })
      expect(refused.text).not.toContain('needle spilled for session-other')
    }
  })

  it.skipIf(!CONFINED)('search the workspace as before', async () => {
    await mount(config, composedSandboxConfig())
    expect((await call('glob', { pattern: '*.txt' })).text).toContain('notes.txt')
    expect((await call('grep', { pattern: 'needle' })).text).toContain('needle work')
  })

  it.skipIf(!CONFINED)('keep the home unreadable when a workspace directory is replaced by a link to it while the search runs', async () => {
    await mount(config, composedSandboxConfig())
    if (ctx === undefined) throw new Error('no composition is mounted')
    const flip = join(workspace, 'flip')
    mkdirSync(flip)
    // The directory is a link to the home while ripgrep runs and a directory again before the tool checks its root.
    const spawn = ctx.subprocess.spawn.bind(ctx.subprocess)
    vi.spyOn(ctx.subprocess, 'spawn').mockImplementation((spec) => {
      rmSync(flip, { recursive: true })
      symlinkSync(home.dir, flip, 'dir')
      const handle = spawn(spec)
      void handle.done.then(() => {
        rmSync(flip)
        mkdirSync(flip)
      })
      return handle
    })
    try {
      for (const [name, args] of [['grep', { pattern: 'needle', path: 'flip' }], ['glob', { pattern: '**/*', path: 'flip' }]] as const) {
        const result = await call(name, args)
        expect(result.text).not.toContain('needle secret')
        expect(result.text).not.toContain('key.txt')
        expect(result.text).not.toContain('.credentials.yaml')
      }
    } finally {
      rmSync(flip, { recursive: true, force: true })
    }
  })

  it.skipIf(!OFF || !NAMESPACES)('search the workspace on the default network while an abstract socket listens, which refuses a command there (#222)', async () => {
    const holder = await holdAbstractSocket()
    try {
      await mount(config, composedSandboxConfig(), undefined)
      if (ctx === undefined) throw new Error('no composition is mounted')
      const sandbox = ctx.sandbox as LocalSandboxProvider
      // The holder's namespace stands in for the host's: its socket table is the one the provider checks.
      sandbox.internals = { readUnixSockets: () => readFileSync(`/proc/${String(holder.pid)}/net/unix`, 'utf8') }
      await expect(sandbox.confine(['true'], { mode: 'read-only', workspaceRoot: workspace }))
        .rejects.toMatchObject({ code: 'SANDBOX_UNSUPPORTED_POLICY', message: expect.stringContaining(`@${HELD}`) })
      const confine = vi.spyOn(sandbox, 'confine')
      const grepped = await call('grep', { pattern: 'needle' })
      expect(grepped.isError).not.toBe(true)
      expect(grepped.text).toContain('needle work')
      const globbed = await call('glob', { pattern: '*.txt' })
      expect(globbed.isError).not.toBe(true)
      expect(globbed.text).toContain('notes.txt')
      expect(confine.mock.calls.length).toBeGreaterThan(0)
      for (const [, policy] of confine.mock.calls) expect(policy.network).toEqual({ mode: 'off' })
    } finally {
      holder.kill()
    }
  })

  it.skipIf(!OFF)('give ripgrep no network: a command wrapped as a search was cannot reach a server the session\'s network reaches', async () => {
    const server = createServer((socket) => { socket.end('reached') })
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
    try {
      const address = server.address()
      if (address === null || typeof address === 'string') throw new Error('the loopback server has no port')
      await mount(config, composedSandboxConfig())
      if (ctx === undefined) throw new Error('no composition is mounted')
      const sandbox = ctx.sandbox as LocalSandboxProvider
      const confine = vi.spyOn(sandbox, 'confine')
      expect((await call('grep', { pattern: 'needle' })).text).toContain('needle work')
      const searched = confine.mock.calls[0]?.[1]
      if (searched === undefined) throw new Error('the search wrapped nothing')
      const attempt = [process.execPath, '-e', CONNECT, String(address.port)]
      // The session's own network reaches the server, so the search's policy is what keeps it out.
      expect(await output((await sandbox.confine(attempt, { mode: 'read-only', workspaceRoot: workspace, network: NETWORK })).argv)).toBe('reached')
      expect(await output((await sandbox.confine(attempt, searched)).argv)).toBe('refused')
    } finally {
      await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
    }
  })

  it.skipIf(process.platform === 'win32')('fail closed when no runner can confine the search', async () => {
    await mount(config, composedSandboxConfig())
    if (ctx === undefined) throw new Error('no composition is mounted')
    ;(ctx.sandbox as LocalSandboxProvider).internals = { platform: 'linux', probeBwrap: () => false, probeLandlock: () => 'unusable' }
    const result = await call('grep', { pattern: 'needle' })
    expect(result).toMatchObject({ isError: true, code: 'SEARCH_FAILED' })
    expect(result.text).toContain('could not be confined')
  })

  it('search the home as upstream\'s tools do when the sandbox row sets no protected home', async () => {
    // Upstream's sandbox row protects no home.
    await mount(config, {})
    expect((await call('glob', { pattern: '**/*', path: home.dir })).text).toContain(join('secrets', 'key.txt'))
    expect((await call('grep', { pattern: 'needle', path: join(home.dir, 'secrets') })).text).toContain('needle secret')
    expect((await call('grep', { pattern: 'needle', path: 'secrets-link' })).text).toContain('needle secret')
  })
})
