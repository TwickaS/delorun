/** Load the POSIX flock entry on first use so packaging entry scripts start on a checkout that has not built `native/system`. */

import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { pnpmInvocation } from '../../../scripts/pnpm-invocation.ts'

type FlockEntry = typeof import('@deepseek-ai/node-addon-system/flock')

const REPOSITORY_ROOT = resolve(import.meta.dirname, '..', '..', '..')
/** Root package script that compiles the host addon, then the `native/system` script that emits the entry's JavaScript. */
const BUILD_COMMANDS: readonly (readonly string[])[] = [
  ['run', 'build:native-system'],
  ['--dir', 'native/system', 'run', 'build:ts'],
]
const BUILD_COMMAND_TEXT = BUILD_COMMANDS.map(args => `pnpm ${args.join(' ')}`).join(' && ')

/** Loader steps; tests replace the module import, the addon probe, and the build. */
export interface FlockEntryLoaderSteps {
  /** Import `@deepseek-ai/node-addon-system/flock`; rejects with `ERR_MODULE_NOT_FOUND` while its `lib/` is unbuilt. */
  readonly importEntry: () => Promise<FlockEntry>
  /** Whether the node-api addon the entry loads on this host exists. */
  readonly hostAddonBuilt: () => boolean
  /** Compile the host addon and emit the entry's JavaScript; rejects when a build fails. */
  readonly build: () => Promise<void>
}

function isModuleNotFound(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === 'ERR_MODULE_NOT_FOUND'
}

/**
 * Create a memoized loader that imports the flock entry, building `native/system` once when its entry or host addon is missing.
 * @param steps - Module import, addon probe, and build used by the loader.
 * @returns Loader that resolves the same entry on every call; a failed load is retried by the next call.
 */
export function createFlockEntryLoader(steps: FlockEntryLoaderSteps): () => Promise<FlockEntry> {
  let loading: Promise<FlockEntry> | undefined
  const load = async (): Promise<FlockEntry> => {
    let entry: FlockEntry | undefined
    try {
      entry = await steps.importEntry()
    } catch (error) {
      if (!isModuleNotFound(error)) throw error
    }
    if (entry !== undefined && steps.hostAddonBuilt()) return entry
    process.stderr.write(`desktop package: flock addon is not built; running ${BUILD_COMMAND_TEXT}\n`)
    await steps.build()
    return steps.importEntry()
  }
  return () => {
    loading ??= load().catch((error: unknown) => { loading = undefined; throw error })
    return loading
  }
}

/** What the flock entry reads to choose its addon (`native/system/packages/entry/src/flock.ts`). */
export interface AddonHost {
  readonly platform: NodeJS.Platform
  readonly arch: string
  /** Whether Node's report names a glibc runtime; read on Linux only. */
  readonly glibc: boolean
}

/**
 * Name the addon the flock entry loads on a host: one Linux build per libc, one macOS build.
 * @param host - Platform, architecture and libc of the host.
 * @returns The addon's path inside the host's platform package, as `prebuilds.json` writes it.
 */
export function hostAddonPath(host: AddonHost): string {
  return host.platform === 'linux' ? `bin/${host.glibc ? 'glibc' : 'musl'}/system.node` : 'bin/system.node'
}

function runningHost(): AddonHost {
  const { platform, arch } = process
  if (platform !== 'linux') return { platform, arch, glibc: false }
  // Node's report types omit the libc field supplied by Linux reports.
  const report = process.report.getReport() as { header: { glibcVersionRuntime?: string } }
  return { platform, arch, glibc: Boolean(report.header.glibcVersionRuntime) }
}

function platformPackageDirectory(host: AddonHost): string | undefined {
  const entryManifest = createRequire(import.meta.url).resolve('@deepseek-ai/node-addon-system/package.json')
  try {
    return dirname(createRequire(entryManifest).resolve(`@deepseek-ai/node-addon-system-${host.platform}-${host.arch}/package.json`))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'MODULE_NOT_FOUND') throw error
    return undefined
  }
}

/**
 * Report whether the addon the flock entry would load here exists.
 * The platform's other prebuilds, such as the Landlock launcher or the other libc's addon, do not count.
 * @param host - Host to probe; defaults to the running process.
 * @param packageDirectory - Resolves the host's platform package as the entry resolves it; undefined when it is not installed.
 * @returns True when the addon exists, or on a platform flock itself rejects.
 */
export function hostAddonBuilt(
  host: AddonHost = runningHost(),
  packageDirectory: (host: AddonHost) => string | undefined = platformPackageDirectory,
): boolean {
  // flock itself rejects other platforms; the probe only reports missing builds for supported ones.
  if (host.platform !== 'darwin' && host.platform !== 'linux') return true
  const directory = packageDirectory(host)
  return directory !== undefined && existsSync(join(directory, hostAddonPath(host)))
}

/**
 * Compile the host addon and emit the entry's JavaScript through the pnpm that runs this script.
 * Node runs a JavaScript `npm_execpath`; an executable one, such as `@pnpm/exe`, runs directly.
 * @param environment - Environment of the build; its `npm_execpath` names pnpm.
 * @returns Resolves when both builds succeed; rejects when `npm_execpath` is missing or cannot be started, or a build fails.
 */
export async function buildNativeSystem(environment: NodeJS.ProcessEnv = process.env): Promise<void> {
  const pnpmEntry = environment.npm_execpath
  if (pnpmEntry === undefined || pnpmEntry === '') {
    throw new Error(`desktop package: flock addon is not built; run ${BUILD_COMMAND_TEXT} or invoke this script through a pnpm package command`)
  }
  for (const args of BUILD_COMMANDS) {
    const invocation = pnpmInvocation(args, environment)
    const child = spawn(invocation.command, invocation.args, { cwd: REPOSITORY_ROOT, env: environment, stdio: 'inherit' })
    let code: number | null
    let signal: NodeJS.Signals | null
    try {
      [code, signal] = await once(child, 'close') as [number | null, NodeJS.Signals | null]
    } catch (error) {
      const reason = (error as NodeJS.ErrnoException).code ?? String(error)
      throw new Error(`desktop package: cannot start pnpm from npm_execpath ${pnpmEntry} (${reason}): it is neither a .js, .cjs or .mjs file nor an executable; run ${BUILD_COMMAND_TEXT}`, { cause: error })
    }
    if (code !== 0) throw new Error(`desktop package: pnpm ${args.join(' ')} exited with ${String(code ?? signal)}`)
  }
}

/**
 * Load `@deepseek-ai/node-addon-system/flock`, building the host addon and the entry's JavaScript through pnpm when either is missing.
 * @returns The flock entry; rejects when a build fails or the script did not run under pnpm.
 */
export const loadFlockEntry = createFlockEntryLoader({
  importEntry: () => import('@deepseek-ai/node-addon-system/flock'),
  hostAddonBuilt: () => hostAddonBuilt(),
  build: () => buildNativeSystem(),
})
