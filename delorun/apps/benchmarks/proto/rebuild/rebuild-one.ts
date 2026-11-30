/**
 * Stage 1 `measure`: how long it takes to rebuild ONE changed package of each kind with each candidate compiler, and
 * whether the output loads. Prints, tab-separated: kind, package, method, cold_ms, warm_median_ms, warm_min_ms,
 * warm_max_ms, output_bytes, check; and writes the same rows, with step timings, as JSON to `--out`.
 *
 * ```sh
 * node_modules/.bin/tsx delorun/apps/benchmarks/proto/rebuild/rebuild-one.ts [--runs 5] [--out <file>] [--only A,B,C,D]
 * ```
 *
 * Run it from the worktree root, inside the machine's slot queue (`with-slots.ts`), which this script does not enter itself.
 * Each (kind, method) takes one cold run (a fresh output directory), then `--runs` warm runs, each preceded by a one-line
 * whitespace change to one source file of the package. Scratch output goes to `.rebuild-out/` inside the package and is
 * removed at the end; every source file touched is restored.
 *
 * @module @delorun/benchmarks/proto/rebuild-one
 */
import { spawn, execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { stripTypeScriptTypes } from 'node:module'
import ts from 'typescript'

const ROOT = resolve(import.meta.dirname, '../../../../..')
const BIN = join(ROOT, 'node_modules/.bin')

/** One result row. */
interface Row {
  kind: string
  package: string
  method: string
  cold_ms: number
  warm_median_ms: number
  warm_min_ms: number
  warm_max_ms: number
  output_bytes: number
  check: string
  /** Step timings of every run, for methods that have several steps. */
  steps?: Record<string, number[]>
}

/** What one run of a method reports: its wall time, optional step timings. */
interface RunResult {
  steps?: Record<string, number>
}

/** A method of a kind: its name, its fresh-directory step, one run, and what it measures and checks afterwards. */
interface Method {
  name: string
  /** Remove the method's output and incremental state, so the next run is cold. */
  reset: () => void
  run: () => Promise<RunResult | undefined>
  /** The bytes of the output, counted after the last run. */
  bytes: () => number
  check: () => Promise<string>
}

/** Run a command, wait for it, and return its combined output; reject with the output's tail on a non-zero exit. */
function exec(command: string, args: readonly string[], options: { cwd: string, env?: NodeJS.ProcessEnv }): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, { cwd: options.cwd, env: { ...process.env, ...options.env }, stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    child.stdout.on('data', (chunk: Buffer) => { output += chunk.toString() })
    child.stderr.on('data', (chunk: Buffer) => { output += chunk.toString() })
    child.on('error', reject)
    child.on('close', (code) => {
      if (code === 0) resolvePromise(output)
      else reject(new Error(`exit ${String(code)}: ${output.trim().split('\n').filter(line => line.trim() !== '' && !line.includes('    at ') && !line.startsWith('Node.js v')).slice(-3).join(' / ')}`))
    })
  })
}

async function timed<T>(action: () => Promise<T>): Promise<[number, T]> {
  const start = performance.now()
  const value = await action()
  return [performance.now() - start, value]
}

function filesUnder(directory: string): string[] {
  if (!existsSync(directory)) return []
  const found: string[] = []
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) found.push(...filesUnder(path))
    else if (entry.isFile()) found.push(path)
  }
  return found
}

function directoryBytes(directory: string): number {
  return filesUnder(directory).reduce((sum, path) => sum + statSync(path).size, 0)
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2
}

/** A source file that the benchmark changes by one trailing blank line on odd runs, and restores. */
class Wobble {
  readonly #original: string
  readonly path: string
  constructor(path: string) {
    this.path = path
    this.#original = readFileSync(path, 'utf8')
  }
  /** Make the file differ from the previous run: with a trailing blank line on odd runs, as it was on even ones. */
  set(run: number): void { writeFileSync(this.path, run % 2 === 1 ? `${this.#original}\n` : this.#original) }
  restore(): void { writeFileSync(this.path, this.#original) }
}

const wobbles: Wobble[] = []
function restoreAll(): void { for (const wobble of wobbles) wobble.restore() }
process.on('exit', restoreAll)
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => { restoreAll(); process.exit(130) })

function wobble(path: string): Wobble {
  const made = new Wobble(path)
  wobbles.push(made)
  return made
}

/** Measure one method: a cold run, then `runs` warm runs after a source change each. */
async function measure(kind: string, packageName: string, source: Wobble, method: Method, runs: number): Promise<Row> {
  const steps: Record<string, number[]> = {}
  const record = (result: RunResult | undefined): void => {
    for (const [name, value] of Object.entries(result?.steps ?? {})) (steps[name] ??= []).push(Math.round(value))
  }
  method.reset()
  source.set(0)
  const [cold, coldResult] = await timed(method.run)
  record(coldResult)
  const warm: number[] = []
  for (let run = 1; run <= runs; run += 1) {
    source.set(run)
    const [elapsed, result] = await timed(method.run)
    warm.push(elapsed)
    record(result)
  }
  source.set(0)
  const row: Row = {
    kind,
    package: packageName,
    method: method.name,
    cold_ms: Math.round(cold),
    warm_median_ms: Math.round(median(warm)),
    warm_min_ms: Math.round(Math.min(...warm)),
    warm_max_ms: Math.round(Math.max(...warm)),
    output_bytes: method.bytes(),
    check: await method.check().catch((error: unknown) => `FAILED: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`.slice(0, 300)),
  }
  if (Object.keys(steps).length > 0) row.steps = steps
  return row
}

// ---------------------------------------------------------------------------------------------------------------
// A. The Delorun library: each file transpiled alone, as `delorun/apps/release/src/closure/delorun.ts` does.

/** The release's transpiler options, copied from `closure/delorun.ts`. */
const TRANSPILE_OPTIONS: ts.CompilerOptions = {
  module: ts.ModuleKind.ESNext,
  target: ts.ScriptTarget.ESNext,
  rewriteRelativeImportExtensions: true,
  verbatimModuleSyntax: false,
  sourceMap: false,
  inlineSourceMap: false,
}

const CHANGES = join(ROOT, 'delorun/packages/changes')

function transpileSources(directory: string): string[] {
  return filesUnder(join(directory, 'src')).filter(path => path.endsWith('.ts') && !path.endsWith('.d.ts')).sort()
}

/** The import rewriting the TypeScript transpiler does with `rewriteRelativeImportExtensions`, for the other transpilers. */
function rewriteImports(code: string): string {
  return code
    .replace(/(\b(?:from|import)\s*\(?\s*)(['"])(\.\.?\/[^'"]*)\.ts\2/gu, '$1$2$3.js$2')
}

/** The release's check that no import still names a `.ts` file. */
function assertNoTsImports(local: string, code: string): void {
  const sources = [...code.matchAll(/(?:from|import\()\s*['"]([^'"]+\.ts)['"]/gu)].map(match => match[1]!)
  if (sources.length > 0) throw new Error(`${local} imports ${sources.join(', ')}`)
}

type Transpiler = (code: string, local: string) => string | Promise<string>

function transpileMethod(name: string, transpile: Transpiler, esbuildCheckRoot: string): Method {
  const out = join(CHANGES, '.rebuild-out', name)
  return {
    name,
    reset: () => rmSync(out, { recursive: true, force: true }),
    run: async () => {
      for (const path of transpileSources(CHANGES)) {
        const local = relative(CHANGES, path).split('/').join('/')
        const code = await transpile(readFileSync(path, 'utf8'), local)
        assertNoTsImports(local, code)
        const target = join(out, `${local.slice(0, -'.ts'.length)}.js`)
        mkdirSync(dirname(target), { recursive: true })
        writeFileSync(target, code)
      }
      return undefined
    },
    bytes: () => directoryBytes(out),
    check: () => compareExports(join(out, 'src/index.js'), join(CHANGES, 'src/index.ts'), esbuildCheckRoot),
  }
}

/** Compare the export names of an output with the source it was built from, loading both under `tsx` from the worktree root. */
async function compareExports(output: string, reference: string, root: string): Promise<string> {
  const program = [
    'const names = async path => Object.keys(await import(path)).sort()',
    'const [output, reference] = await Promise.all([names(process.argv[1]), names(process.argv[2])])',
    'if (reference.length === 0) throw new Error("the reference exports nothing")',
    'const missing = reference.filter(name => !output.includes(name))',
    'const extra = output.filter(name => !reference.includes(name))',
    'if (missing.length + extra.length > 0) throw new Error(`export names differ: missing ${missing.join(",")}, extra ${extra.join(",")}`)',
    'console.log(output.length)',
  ].join(';')
  const flags = root === 'tsx' ? ['--import', 'tsx/esm'] : []
  await exec(process.execPath, [...flags, '--input-type=module', '-e', program, pathToFileURL(output).href, pathToFileURL(reference).href], { cwd: ROOT })
  return 'ok'
}

async function importEsbuild(): Promise<typeof import('esbuild')> {
  const store = join(ROOT, 'node_modules/.pnpm')
  const versions = readdirSync(store).filter(name => /^esbuild@\d/u.test(name))
    .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))
  const newest = versions.at(-1)
  if (newest === undefined) throw new Error('no esbuild in node_modules/.pnpm')
  return await import(pathToFileURL(join(store, newest, 'node_modules/esbuild/lib/main.js')).href) as typeof import('esbuild')
}

async function kindA(runs: number): Promise<Row[]> {
  const esbuild = await importEsbuild()
  const source = wobble(join(CHANGES, 'src/paths.ts'))
  const methods: Method[] = [
    transpileMethod('typescript', (code, local) => {
      const output = ts.transpileModule(code, { compilerOptions: TRANSPILE_OPTIONS, fileName: local, reportDiagnostics: true })
      const problems = output.diagnostics!.filter(diagnostic => diagnostic.category === ts.DiagnosticCategory.Error)
      if (problems.length > 0) throw new Error(`${local} does not transpile: ${problems.map(problem => ts.flattenDiagnosticMessageText(problem.messageText, ' ')).join('; ')}`)
      return output.outputText
    }, 'tsx'),
    transpileMethod('node-strip-types', code => rewriteImports(stripTypeScriptTypes(code, { mode: 'transform', sourceMap: false })), 'tsx'),
    transpileMethod('esbuild', async code => rewriteImports((await esbuild.transform(code, { loader: 'ts', format: 'esm', target: 'esnext' })).code), 'tsx'),
  ]
  const rows: Row[] = []
  for (const method of methods) rows.push(await measure('A-delorun-library', '@delorun/changes', source, method, runs))
  return rows
}

// ---------------------------------------------------------------------------------------------------------------
// B and C: upstream packages, built with tsc and a bundler.

/**
 * Write a tsconfig that builds one package into a scratch directory instead of its own `lib/`, from the package's own
 * tsconfig: same options, includes, excludes and references, with absolute paths and the output moved.
 */
function isolatedTsconfig(packageDir: string, configName: string, scratch: string, outDir: string): string {
  const original = join(packageDir, configName)
  const parsed = ts.readConfigFile(original, ts.sys.readFile)
  if (parsed.error !== undefined) throw new Error(ts.flattenDiagnosticMessageText(parsed.error.messageText, ' '))
  const config = parsed.config as {
    extends?: string
    compilerOptions?: Record<string, unknown>
    include?: string[]
    exclude?: string[]
    references?: { path: string }[]
  }
  const resolved = {
    extends: config.extends === undefined ? undefined : resolve(packageDir, config.extends),
    compilerOptions: {
      ...config.compilerOptions,
      rootDir: join(packageDir, 'src'),
      outDir,
      tsBuildInfoFile: join(scratch, 'tsconfig.tsbuildinfo'),
    },
    include: (config.include ?? []).map(entry => resolve(packageDir, entry)),
    exclude: (config.exclude ?? []).map(entry => resolve(packageDir, entry)),
    references: (config.references ?? []).map(reference => ({ path: resolve(packageDir, reference.path) })),
  }
  const target = join(scratch, 'tsconfig.json')
  mkdirSync(scratch, { recursive: true })
  writeFileSync(target, JSON.stringify(resolved, undefined, 2))
  return target
}

/** The tsdown config a method runs: the package's own config, with entry and output directory replaced. */
function writeTsdownConfig(path: string, packageDir: string, env: Record<string, string>, entry: string | Record<string, string> | string[], outDir: string): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, [
    `import base from ${JSON.stringify(join(packageDir, 'tsdown.config.ts'))}`,
    `const configs = [await (typeof base === 'function' ? base({ env: ${JSON.stringify(env)} }) : base)].flat()`,
    `const selected = configs.filter(config => (config.name ?? '').endsWith('/client') || !configs.some(other => (other.name ?? '').endsWith('/client')))`,
    `export default selected.map(config => ({ ...config, entry: ${JSON.stringify(entry)}, outDir: ${JSON.stringify(outDir)} }))`,
    '',
  ].join('\n'))
}

/** Compare the export names of an ESM bundle with the package's built `lib/index.js`, under plain `node`. */
async function compareBundleExports(output: string, reference: string): Promise<string> {
  const program = [
    'const names = async path => Object.keys(await import(path)).sort()',
    'const [output, reference] = await Promise.all([names(process.argv[1]), names(process.argv[2])])',
    'if (reference.length === 0) throw new Error("the reference exports nothing")',
    'const missing = reference.filter(name => !output.includes(name))',
    'const extra = output.filter(name => !reference.includes(name))',
    'if (missing.length + extra.length > 0) throw new Error(`export names differ: missing ${missing.join(",")}, extra ${extra.join(",")}`)',
  ].join(';')
  await exec(process.execPath, ['--input-type=module', '-e', program, pathToFileURL(output).href, pathToFileURL(reference).href], { cwd: dirname(output) })
  return 'ok'
}

async function kindB(runs: number): Promise<Row[]> {
  const esbuild = await importEsbuild()
  const packageDir = join(ROOT, 'packages/core/agent-loop')
  const scratch = join(packageDir, '.rebuild-out')
  const reference = join(packageDir, 'lib/index.js')
  const source = wobble(join(packageDir, 'src/inbox.ts'))
  const bundleOut = (name: string): string => join(scratch, name, 'bundle')

  const todayTsc = join(scratch, 'today/tsc')
  const todayConfig = join(scratch, 'today/tsdown.config.mjs')
  const today: Method = {
    name: 'tsc+tsdown',
    reset: () => rmSync(join(scratch, 'today'), { recursive: true, force: true }),
    run: async () => {
      const tsconfig = existsSync(join(todayTsc, 'tsconfig.json')) ? join(todayTsc, 'tsconfig.json') : isolatedTsconfig(packageDir, 'tsconfig.json', todayTsc, join(todayTsc, 'types'))
      writeTsdownConfig(todayConfig, packageDir, {}, [join(todayTsc, 'types/index.js')], bundleOut('today'))
      const [tscMs] = await timed(() => exec(join(BIN, 'tsc'), ['-b', tsconfig], { cwd: ROOT }))
      const [bundleMs] = await timed(() => exec(join(BIN, 'tsdown'), ['--config-loader', 'native', '--config', todayConfig], { cwd: packageDir }))
      return { steps: { tsc_ms: tscMs, tsdown_ms: bundleMs } }
    },
    bytes: () => directoryBytes(bundleOut('today')),
    check: () => compareBundleExports(join(bundleOut('today'), 'index.js'), reference),
  }

  const directConfig = join(scratch, 'direct/tsdown.config.mjs')
  const direct: Method = {
    name: 'tsdown-direct',
    reset: () => rmSync(join(scratch, 'direct'), { recursive: true, force: true }),
    run: async () => {
      writeTsdownConfig(directConfig, packageDir, {}, [join(packageDir, 'src/index.ts')], bundleOut('direct'))
      await exec(join(BIN, 'tsdown'), ['--config-loader', 'native', '--config', directConfig], { cwd: packageDir })
      return undefined
    },
    bytes: () => directoryBytes(bundleOut('direct')),
    check: () => compareBundleExports(join(bundleOut('direct'), 'index.js'), reference),
  }

  /** esbuild with the brief's options; `withoutPaths` also drops the tsconfig, whose `paths` aliases make esbuild bundle workspace sources. */
  const esbuildMethod = (name: string, withoutPaths: boolean): Method => {
    const out = join(scratch, name)
    return {
      name,
      reset: () => rmSync(out, { recursive: true, force: true }),
      run: async () => {
        await esbuild.build({
          absWorkingDir: packageDir,
          entryPoints: ['src/index.ts'],
          outfile: join(out, 'index.js'),
          bundle: true,
          platform: 'node',
          format: 'esm',
          target: 'es2024',
          packages: 'external',
          logLevel: 'silent',
          ...withoutPaths ? { tsconfigRaw: { compilerOptions: {} } } : {},
        })
        return undefined
      },
      bytes: () => directoryBytes(out),
      check: () => compareBundleExports(join(out, 'index.js'), reference),
    }
  }

  const rows: Row[] = []
  for (const method of [today, direct, esbuildMethod('esbuild', false), esbuildMethod('esbuild-no-tsconfig-paths', true)]) rows.push(await measure('B-upstream-host', '@deepseek-ai/dsh-agent-loop', source, method, runs))
  return rows
}

/** A rolldown plugin hook as the client config's plugins declare it; only the hooks the adapter calls. */
interface RolldownPlugin {
  name: string
  resolveId?: (this: unknown, source: string, importer: string | undefined) => unknown
  load?: (this: unknown, id: string) => unknown
}

async function kindC(runs: number): Promise<Row[]> {
  const esbuild = await importEsbuild()
  const packageDir = join(ROOT, 'packages/client/ui-chat')
  const scratch = join(packageDir, '.rebuild-out')
  const reference = join(packageDir, 'lib/client.js')
  const referenceBytes = statSync(reference).size
  const source = wobble(join(packageDir, 'src/client/stores.ts'))
  const clientOut = (name: string): string => join(scratch, name, 'bundle')

  /** Parse-check an output, and compare its banner and size with `lib/client.js`. */
  const checkClient = (output: string) => async (): Promise<string> => {
    const text = readFileSync(output, 'utf8')
    const banner = 'window.__ModuleLoader__.load('
    if (!text.trimStart().startsWith(banner)) throw new Error(`does not start with ${banner}`)
    const size = statSync(output).size
    if (size > referenceBytes * 2 || size * 2 < referenceBytes) throw new Error(`size ${String(size)} is not within a factor of two of lib/client.js (${String(referenceBytes)})`)
    await exec(process.execPath, ['--check', output], { cwd: packageDir })
    return 'ok'
  }

  // today's: tsc -b of tsconfig.client.json into a scratch lib/types (with a `src` link beside it, because the client
  // config finds a stylesheet's source by replacing the `lib/types` segment of an emitted path with `src`), then tsdown.
  const todayRoot = join(scratch, 'today/tsc')
  const todayConfig = join(scratch, 'today/tsdown.config.mjs')
  const today: Method = {
    name: 'tsc+tsdown',
    reset: () => rmSync(join(scratch, 'today'), { recursive: true, force: true }),
    run: async () => {
      if (!existsSync(join(todayRoot, 'tsconfig.json'))) {
        isolatedTsconfig(packageDir, 'tsconfig.client.json', todayRoot, join(todayRoot, 'lib/types'))
        symlinkSync(join(packageDir, 'src'), join(todayRoot, 'src'))
      }
      writeTsdownConfig(todayConfig, packageDir, { DSH_BUILD_FACE: 'client' }, { client: join(todayRoot, 'lib/types/client/index.js') }, clientOut('today'))
      const [tscMs] = await timed(() => exec(join(BIN, 'tsc'), ['-b', join(todayRoot, 'tsconfig.json')], { cwd: ROOT }))
      const [bundleMs] = await timed(() => exec(join(BIN, 'tsdown'), ['--config-loader', 'native', '--config', todayConfig], { cwd: packageDir }))
      return { steps: { tsc_ms: tscMs, tsdown_ms: bundleMs } }
    },
    bytes: () => directoryBytes(clientOut('today')),
    check: checkClient(join(clientOut('today'), 'client.js')),
  }

  const directConfig = join(scratch, 'direct/tsdown.config.mjs')
  const direct: Method = {
    name: 'tsdown-direct',
    reset: () => rmSync(join(scratch, 'direct'), { recursive: true, force: true }),
    run: async () => {
      writeTsdownConfig(directConfig, packageDir, {}, { client: join(packageDir, 'src/client/index.ts') }, clientOut('direct'))
      await exec(join(BIN, 'tsdown'), ['--config-loader', 'native', '--config', directConfig], { cwd: packageDir })
      return undefined
    },
    bytes: () => directoryBytes(clientOut('direct')),
    check: checkClient(join(clientOut('direct'), 'client.js')),
  }

  // esbuild: the client config's own externals, define, banner, intro, footer, and its resolveId and load hooks, called
  // through a small adapter. Not carried over: chunk splitting (esbuild inlines dynamic imports of the package's own files),
  // the `require.asset` rewrite of rolldown's renderChunk is redone as a text replacement, and the tsc source-map chaining.
  const clientConfig = await loadClientConfig(packageDir)
  const esbuildOut = join(scratch, 'esbuild')
  const bundled: Method = {
    name: 'esbuild',
    reset: () => rmSync(esbuildOut, { recursive: true, force: true }),
    run: async () => {
      const emitted = new Map<string, Uint8Array>()
      const context = {
        addWatchFile: () => undefined,
        emitFile: (file: { fileName: string, source: Uint8Array }) => { emitted.set(file.fileName, file.source); return file.fileName },
        meta: { watchMode: false },
      }
      const plugins = (clientConfig.plugins as RolldownPlugin[]).filter(plugin => plugin.name !== 'dsh-client-input-isolation')
      const bannerText = clientConfig.outputOptions.banner({ isEntry: true, fileName: 'client.js' })
      const result = await esbuild.build({
        absWorkingDir: packageDir,
        entryPoints: { client: 'src/client/index.ts' },
        outdir: esbuildOut,
        write: false,
        bundle: true,
        platform: 'browser',
        format: 'cjs',
        target: 'es2024',
        minifyWhitespace: true,
        sourcemap: 'external',
        sourcesContent: true,
        define: clientConfig.define,
        conditions: ['production', 'browser', 'module'],
        tsconfigRaw: { compilerOptions: { jsx: 'react-jsx' } },
        banner: { js: `${bannerText}${clientConfig.outputOptions.intro}` },
        footer: { js: clientConfig.outputOptions.footer },
        logLevel: 'silent',
        plugins: [rolldownPlugins(plugins, clientConfig.deps.neverBundle, context)],
      })
      mkdirSync(esbuildOut, { recursive: true })
      for (const file of result.outputFiles) {
        const text = file.path.endsWith('.js') ? file.text.replaceAll('__dshPackageAsset_5f8e2c1a9b7d(', 'require.asset(') : undefined
        writeFileSync(file.path, text ?? file.contents)
      }
      for (const [name, bytes] of emitted) {
        const target = join(esbuildOut, name)
        mkdirSync(dirname(target), { recursive: true })
        writeFileSync(target, bytes)
      }
      return undefined
    },
    bytes: () => directoryBytes(esbuildOut),
    check: checkClient(join(esbuildOut, 'client.js')),
  }

  const rows: Row[] = []
  for (const method of [today, direct, bundled]) rows.push(await measure('C-upstream-client', '@deepseek-ai/dsh-client-ui-chat', source, method, runs))
  return rows
}

/** The package's client config, as `tsdown` receives it when it builds the browser half from the TypeScript entry. */
async function loadClientConfig(packageDir: string): Promise<{
  plugins: unknown[]
  define: Record<string, string>
  deps: { neverBundle: (specifier: string) => boolean }
  outputOptions: { banner: (chunk: { isEntry: boolean, fileName: string }) => string, intro: string, footer: string }
}> {
  const module = await import(pathToFileURL(join(packageDir, 'tsdown.config.ts')).href) as { default: (options: { env: Record<string, string> }) => { name?: string }[] }
  const configs = module.default({ env: {} })
  const client = configs.find(config => (config.name ?? '').endsWith('/client'))
  if (client === undefined) throw new Error('the package config has no client config')
  return client as never
}

/** Adapt rolldown plugin `resolveId` and `load` hooks to an esbuild plugin; modules with a `\0` id live in a virtual namespace. */
function rolldownPlugins(plugins: readonly RolldownPlugin[], neverBundle: (specifier: string) => boolean, context: unknown): import('esbuild').Plugin {
  return {
    name: 'rolldown-adapter',
    setup(build) {
      build.onResolve({ filter: /.*/ }, async (args) => {
        if (args.kind === 'entry-point') return undefined
        if (neverBundle(args.path)) return { path: args.path, external: true }
        for (const plugin of plugins) {
          if (plugin.resolveId === undefined) continue
          const found = await plugin.resolveId.call(context, args.path, args.importer === '' ? undefined : args.importer) as string | { id: string, external?: boolean } | null | undefined
          if (found === null || found === undefined) continue
          const id = typeof found === 'string' ? found : found.id
          if (typeof found === 'object' && found.external === true) return { path: id, external: true }
          return id.startsWith('\0') ? { path: id, namespace: 'dsh-virtual' } : { path: id }
        }
        return undefined
      })
      const load = async (id: string, resolveDir: string): Promise<{ contents: string, loader: 'js', resolveDir: string } | undefined> => {
        for (const plugin of plugins) {
          if (plugin.load === undefined) continue
          const found = await plugin.load.call(context, id) as string | { code: string } | null | undefined
          if (found === null || found === undefined) continue
          return { contents: typeof found === 'string' ? found : found.code, loader: 'js', resolveDir }
        }
        return undefined
      }
      build.onLoad({ filter: /.*/, namespace: 'dsh-virtual' }, args => load(args.path, dirname(args.path.replace(/^\0[^:]*:/u, ''))))
      build.onLoad({ filter: /\.(?:png|jpe?g|gif|webp|avif|svg|woff2?)$/, namespace: 'file' }, args => load(args.path, dirname(args.path)))
    },
  }
}

// ---------------------------------------------------------------------------------------------------------------
// D. The shell.

async function kindD(runs: number): Promise<Row[]> {
  const web = join(ROOT, 'apps/web')
  const dist = join(web, 'dist')
  const source = wobble(join(web, 'src/main.ts'))
  const method: Method = {
    name: 'vite',
    reset: () => {
      rmSync(dist, { recursive: true, force: true })
      rmSync(join(web, 'node_modules/.vite'), { recursive: true, force: true })
    },
    run: async () => {
      await exec('pnpm', ['--filter', '@deepseek-ai/dsh-web-frontend', 'run', 'build'], { cwd: ROOT })
      return undefined
    },
    bytes: () => directoryBytes(dist),
    check: async () => {
      const html = readFileSync(join(dist, 'index.html'), 'utf8')
      const named = /assets\/index-[^"'\s]+\.js/u.exec(html)?.[0]
      if (named === undefined) throw new Error('dist/index.html names no assets/index-*.js')
      if (!existsSync(join(dist, named))) throw new Error(`${named} does not exist`)
      return 'ok'
    },
  }
  return [await measure('D-shell', '@deepseek-ai/dsh-web-frontend', source, method, runs)]
}

// ---------------------------------------------------------------------------------------------------------------

function machine(): Record<string, string> {
  const run = (command: string, args: string[]): string => execFileSync(command, args, { encoding: 'utf8' }).trim()
  return {
    node: run(process.execPath, ['--version']),
    nproc: run('nproc', []),
    uptime: run('uptime', []),
    free: run('free', ['-g']).split('\n').slice(0, 2).join(' | '),
  }
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { runs: { type: 'string', default: '5' }, out: { type: 'string' }, only: { type: 'string', default: 'A,B,C,D' }, keep: { type: 'boolean', default: false } } })
  const runs = Number(values.runs)
  if (!Number.isInteger(runs) || runs < 1) throw new Error('--runs must be a positive integer')
  const only = new Set(values.only!.split(','))
  const before = machine()
  console.error(`machine before: ${JSON.stringify(before)}`)
  const rows: Row[] = []
  try {
    if (only.has('A')) rows.push(...await kindA(runs))
    if (only.has('B')) rows.push(...await kindB(runs))
    if (only.has('C')) rows.push(...await kindC(runs))
    if (only.has('D')) rows.push(...await kindD(runs))
  } finally {
    restoreAll()
    if (!values.keep) for (const directory of [join(CHANGES, '.rebuild-out'), join(ROOT, 'packages/core/agent-loop/.rebuild-out'), join(ROOT, 'packages/client/ui-chat/.rebuild-out')]) {
      rmSync(directory, { recursive: true, force: true })
    }
  }
  const after = machine()
  console.error(`machine after: ${JSON.stringify(after)}`)
  const columns = ['kind', 'package', 'method', 'cold_ms', 'warm_median_ms', 'warm_min_ms', 'warm_max_ms', 'output_bytes', 'check'] as const
  console.log(columns.join('\t'))
  for (const row of rows) console.log(columns.map(column => String(row[column])).join('\t'))
  if (values.out !== undefined) {
    mkdirSync(dirname(resolve(values.out)), { recursive: true })
    writeFileSync(values.out, `${JSON.stringify({ runs, before, after, rows }, undefined, 2)}\n`)
  }
}

await main()
