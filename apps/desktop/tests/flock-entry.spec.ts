import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { readdirSync, readFileSync, realpathSync } from 'node:fs'
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import { type AddonHost, buildNativeSystem, createFlockEntryLoader, hostAddonBuilt, hostAddonPath } from '../scripts/flock-entry.ts'

type Entry = Awaited<ReturnType<ReturnType<typeof createFlockEntryLoader>>>

const entry = { tryLockExclusive: vi.fn() } as Entry
const BUILD_TEXT = 'pnpm run build:native-system && pnpm --dir native/system run build:ts'

function notFound(): NodeJS.ErrnoException {
  return Object.assign(new Error("Cannot find module 'lib/flock.js'"), { code: 'ERR_MODULE_NOT_FOUND' })
}

function steps(overrides: Partial<Parameters<typeof createFlockEntryLoader>[0]> = {}) {
  return {
    importEntry: vi.fn(overrides.importEntry ?? (async () => entry)),
    hostAddonBuilt: vi.fn(overrides.hostAddonBuilt ?? (() => true)),
    build: vi.fn(overrides.build ?? (async () => {})),
  }
}

function quietStderr(): () => void {
  const spy = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
  return () => { spy.mockRestore() }
}

it('returns the imported entry without building and memoizes it', async () => {
  const used = steps()
  const load = createFlockEntryLoader(used)
  expect(await load()).toBe(entry)
  expect(await load()).toBe(entry)
  expect(used.importEntry).toHaveBeenCalledTimes(1)
  expect(used.hostAddonBuilt).toHaveBeenCalledTimes(1)
  expect(used.build).not.toHaveBeenCalled()
})

it('builds once and imports again when the JavaScript entry is missing', async () => {
  const order: string[] = []
  const used = steps({
    importEntry: async () => {
      order.push('import')
      if (order.length === 1) throw notFound()
      return entry
    },
    build: async () => { order.push('build') },
  })
  const written: string[] = []
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => { written.push(String(chunk)); return true })
  try {
    const load = createFlockEntryLoader(used)
    expect(await load()).toBe(entry)
    expect(await load()).toBe(entry)
  } finally { stderr.mockRestore() }
  expect(order).toEqual(['import', 'build', 'import'])
  expect(written).toEqual([expect.stringContaining(BUILD_TEXT)])
})

it('builds when the entry imports but the host addon binary is missing', async () => {
  const used = steps({ hostAddonBuilt: () => false })
  const restore = quietStderr()
  try {
    expect(await createFlockEntryLoader(used)()).toBe(entry)
  } finally { restore() }
  expect(used.build).toHaveBeenCalledTimes(1)
  expect(used.importEntry).toHaveBeenCalledTimes(2)
})

it('propagates other import errors without building', async () => {
  const used = steps({ importEntry: async () => { throw new Error('addon binding failed') } })
  await expect(createFlockEntryLoader(used)()).rejects.toThrow('addon binding failed')
  expect(used.build).not.toHaveBeenCalled()
})

it('propagates a build failure, does not import again, and retries on the next call', async () => {
  const used = steps({
    importEntry: async () => { throw notFound() },
    build: async () => { throw new Error('tsc exited with 2') },
  })
  const restore = quietStderr()
  try {
    const load = createFlockEntryLoader(used)
    await expect(load()).rejects.toThrow('tsc exited with 2')
    expect(used.importEntry).toHaveBeenCalledTimes(1)
    used.importEntry.mockResolvedValueOnce(entry)
    expect(await load()).toBe(entry)
  } finally { restore() }
  expect(used.build).toHaveBeenCalledTimes(1)
})

it('loads the proxy module where the addon package cannot be resolved', async () => {
  // A directory outside every node_modules tree stands in for a checkout whose native/system is unbuilt.
  const root = await mkdtemp(join(tmpdir(), 'flock-entry-test-'))
  try {
    const scripts = join(root, 'apps', 'desktop', 'scripts')
    await mkdir(scripts, { recursive: true })
    await mkdir(join(root, 'scripts'))
    for (const name of ['macos-notarization-proxy.ts', 'flock-entry.ts']) {
      await copyFile(new URL(`../scripts/${name}`, import.meta.url), join(scripts, name))
    }
    await copyFile(new URL('../../../scripts/pnpm-invocation.ts', import.meta.url), join(root, 'scripts', 'pnpm-invocation.ts'))
    const child = spawn(process.execPath, ['--input-type=module', '-e', `
      const module = await import(${JSON.stringify(pathToFileURL(join(scripts, 'macos-notarization-proxy.ts')).href)});
      process.stdout.write(Object.keys(module).sort().join(','));
    `], { stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: process.env.PATH } })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk })
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-8192) })
    const [code] = await once(child, 'close') as [number | null]
    expect(code, stderr).toBe(0)
    expect(stdout).toBe('restoreMacOSNotarizationProxy,withMacOSNotarizationProxy')
  } finally { await rm(root, { recursive: true, force: true }) }
})

const REPOSITORY_ROOT = resolve(import.meta.dirname, '..', '..', '..')
const LINUX_GLIBC: AddonHost = { platform: 'linux', arch: 'x64', glibc: true }
const LINUX_MUSL: AddonHost = { platform: 'linux', arch: 'x64', glibc: false }

async function withDirectory<T>(use: (directory: string) => Promise<T>): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), 'flock-entry-test-'))
  try { return await use(directory) } finally { await rm(directory, { recursive: true, force: true }) }
}

/** Write a stand-in platform package holding the given files. */
async function platformPackage(directory: string, files: readonly string[]): Promise<string> {
  for (const file of files) {
    await mkdir(dirname(join(directory, file)), { recursive: true })
    await writeFile(join(directory, file), '')
  }
  return directory
}

describe('host addon probe', () => {
  it('counts a Linux host as built when only its own libc addon exists', async () => {
    await withDirectory(async (directory) => {
      const installed = await platformPackage(directory, ['bin/glibc/system.node'])
      const resolved: AddonHost[] = []
      expect(hostAddonBuilt(LINUX_GLIBC, (host) => { resolved.push(host); return installed })).toBe(true)
      expect(resolved).toEqual([LINUX_GLIBC])
    })
  })

  it('does not count the other libc\'s addon or the Landlock launcher', async () => {
    await withDirectory(async (directory) => {
      const installed = await platformPackage(directory, ['bin/glibc/system.node', 'bin/landlock-run'])
      expect(hostAddonBuilt(LINUX_MUSL, () => installed)).toBe(false)
      await rm(join(installed, 'bin', 'glibc'), { recursive: true })
      await platformPackage(directory, ['bin/musl/system.node'])
      expect(hostAddonBuilt(LINUX_GLIBC, () => installed)).toBe(false)
    })
  })

  it('reports a missing addon on macOS and a missing platform package', async () => {
    await withDirectory(async (directory) => {
      const host: AddonHost = { platform: 'darwin', arch: 'arm64', glibc: false }
      expect(hostAddonBuilt(host, () => directory)).toBe(false)
      await platformPackage(directory, ['bin/system.node'])
      expect(hostAddonBuilt(host, () => directory)).toBe(true)
      expect(hostAddonBuilt(LINUX_GLIBC, () => undefined)).toBe(false)
    })
  })

  it('reports platforms flock rejects as built without resolving a package', () => {
    const resolvePackage = vi.fn(() => undefined)
    expect(hostAddonBuilt({ platform: 'win32', arch: 'x64', glibc: false }, resolvePackage)).toBe(true)
    expect(resolvePackage).not.toHaveBeenCalled()
  })

  it('names an addon every platform package declares for that host', () => {
    const packages = join(REPOSITORY_ROOT, 'native', 'system', 'packages')
    const checked: string[] = []
    for (const name of readdirSync(packages).filter(name => name !== 'entry')) {
      const manifest = JSON.parse(readFileSync(join(packages, name, 'prebuilds.json'), 'utf8')) as {
        readonly platform: string
        readonly binaries: readonly { readonly tool: string; readonly kind: string; readonly libc?: string; readonly path: string }[]
      }
      const [platform, arch] = manifest.platform.split('-') as [NodeJS.Platform, string]
      for (const glibc of platform === 'linux' ? [true, false] : [false]) {
        const path = hostAddonPath({ platform, arch, glibc })
        const libc = platform === 'linux' ? (glibc ? 'glibc' : 'musl') : undefined
        expect(manifest.binaries, `${name} ${path}`).toContainEqual(expect.objectContaining({ tool: 'flock', kind: 'node-api', path, ...(libc === undefined ? {} : { libc }) }))
        checked.push(`${name}:${path}`)
      }
    }
    expect(checked).toEqual(expect.arrayContaining(['linux-x64:bin/glibc/system.node', 'linux-x64:bin/musl/system.node', 'darwin-arm64:bin/system.node']))
  })
})

/** Read the stand-in pnpm's log: per run, its working directory and arguments. */
async function invocations(log: string): Promise<{ cwd: string; args: string[] }[]> {
  const runs = (await readFile(log, 'utf8')).split('--\n').filter(run => run !== '')
  return runs.map((run) => {
    const [cwd = '', ...args] = run.slice(0, -1).split('\n')
    return { cwd, args }
  })
}

const BUILD_RUNS = [
  ['run', 'build:native-system'],
  ['--dir', 'native/system', 'run', 'build:ts'],
]

describe('build fallback', () => {
  it('runs a JavaScript npm_execpath through Node', async () => {
    await withDirectory(async (directory) => {
      const log = join(directory, 'log')
      const entry = join(directory, 'pnpm.mjs')
      // Not executable, so only Node can run it.
      await writeFile(entry, `import { appendFileSync } from 'node:fs'
appendFileSync(process.env.FAKE_PNPM_LOG, [process.cwd(), ...process.argv.slice(2), '--'].join('\\n') + '\\n')
if (process.execPath !== ${JSON.stringify(process.execPath)}) process.exit(9)
`, { mode: 0o644 })
      await buildNativeSystem({ PATH: process.env.PATH, npm_execpath: entry, FAKE_PNPM_LOG: log })
      expect(await invocations(log)).toEqual(BUILD_RUNS.map(args => ({ cwd: realpathSync(REPOSITORY_ROOT), args })))
    })
  })

  it.skipIf(process.platform === 'win32')('runs an executable npm_execpath directly', async () => {
    await withDirectory(async (directory) => {
      const log = join(directory, 'log')
      const entry = join(directory, 'pnpm')
      // A shell script stands in for @pnpm/exe's native binary: Node cannot parse either.
      await writeFile(entry, '#!/bin/sh\n{ pwd -P; printf \'%s\\n\' "$@"; echo --; } >> "$FAKE_PNPM_LOG"\n')
      await chmod(entry, 0o755)
      await buildNativeSystem({ PATH: process.env.PATH, npm_execpath: entry, FAKE_PNPM_LOG: log })
      expect(await invocations(log)).toEqual(BUILD_RUNS.map(args => ({ cwd: realpathSync(REPOSITORY_ROOT), args })))
    })
  })

  it.skipIf(process.platform === 'win32')('names npm_execpath when it is neither a JavaScript file nor an executable', async () => {
    await withDirectory(async (directory) => {
      const entry = join(directory, 'pnpm')
      await writeFile(entry, 'not a program\n', { mode: 0o644 })
      for (const [path, code] of [[entry, 'EACCES'], [join(directory, 'missing'), 'ENOENT']] as const) {
        await expect(buildNativeSystem({ PATH: process.env.PATH, npm_execpath: path })).rejects.toThrow(
          `desktop package: cannot start pnpm from npm_execpath ${path} (${code}): it is neither a .js, .cjs or .mjs file nor an executable; run ${BUILD_TEXT}`)
      }
    })
  })

  it.each([undefined, ''])('asks for a pnpm package command when npm_execpath is %j', async (entry) => {
    await expect(buildNativeSystem({ PATH: process.env.PATH, npm_execpath: entry })).rejects.toThrow(
      `desktop package: flock addon is not built; run ${BUILD_TEXT} or invoke this script through a pnpm package command`)
  })

  it('reports a failing build with its command and exit code', async () => {
    await withDirectory(async (directory) => {
      const entry = join(directory, 'pnpm.cjs')
      await writeFile(entry, 'process.exit(3)\n')
      await expect(buildNativeSystem({ PATH: process.env.PATH, npm_execpath: entry })).rejects.toThrow(
        'desktop package: pnpm run build:native-system exited with 3')
    })
  })
})
