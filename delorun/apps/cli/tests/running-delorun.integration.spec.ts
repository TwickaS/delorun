/**
 * The `delorun` a chat runs is the Delorun that runs the chat: the start puts the CLI's own `bin/delorun` first on
 * `PATH`, ahead of any other `delorun` the person installed, and that command runs this Delorun's entry, from a source
 * checkout through tsx and from an installed release with the runtime's Node.
 */
import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { pathWithRunningDelorun, RUNNING_DELORUN_DIRECTORY } from '../src/running-delorun.ts'

const SHIM = join(RUNNING_DELORUN_DIRECTORY, 'delorun')

let base: string | undefined
afterEach(() => {
  if (base !== undefined) rmSync(base, { recursive: true, force: true })
  base = undefined
})

/**
 * A scratch folder, removed after the test.
 * @returns its real path.
 */
function scratch(): string {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-running-delorun-')))
  return base
}

describe('pathWithRunningDelorun', () => {
  const always = (): boolean => true
  it('puts the folder first, once, ahead of another delorun', () => {
    expect(pathWithRunningDelorun(['/home/me/.local/bin', '/usr/bin'].join(delimiter), '/r/bin', 'linux', always)).toBe(['/r/bin', '/home/me/.local/bin', '/usr/bin'].join(delimiter))
    expect(pathWithRunningDelorun(['/usr/bin', '/r/bin', '', '/bin'].join(delimiter), '/r/bin', 'linux', always)).toBe(['/r/bin', '/usr/bin', '/bin'].join(delimiter))
    expect(pathWithRunningDelorun(undefined, '/r/bin', 'darwin', always)).toBe('/r/bin')
  })

  it('drops the command folder of the release an update left, which the successor inherits (#490)', () => {
    const left = '/h/.delorun/runtimes/0.5.0/app/node_modules/@delorun/cli/bin'
    const running = '/h/.delorun/runtimes/0.5.1/app/node_modules/@delorun/cli/bin'
    expect(pathWithRunningDelorun([left, '/usr/bin', `${left}/`].join(delimiter), running, 'linux', always)).toBe([running, '/usr/bin'].join(delimiter))
    // A folder of a person's own that only looks alike stays.
    expect(pathWithRunningDelorun(['/home/me/cli/bin', '/usr/bin'].join(delimiter), running, 'linux', always)).toBe([running, '/home/me/cli/bin', '/usr/bin'].join(delimiter))
  })

  it('leaves PATH alone on Windows and when the command cannot run', () => {
    expect(pathWithRunningDelorun('C:\\x', 'C:\\r\\bin', 'win32', always)).toBe('C:\\x')
    expect(pathWithRunningDelorun('/usr/bin', '/r/bin', 'linux', () => false)).toBe('/usr/bin')
    expect(pathWithRunningDelorun(undefined, '/r/bin', 'linux', () => false)).toBeUndefined()
  })

  it('finds the CLI\'s own command, which git keeps executable', () => {
    expect(statSync(SHIM).mode & 0o111).toBe(0o111)
    expect(pathWithRunningDelorun('/usr/bin')).toBe([RUNNING_DELORUN_DIRECTORY, '/usr/bin'].join(delimiter))
  })
})

describe.skipIf(process.platform === 'win32')('the running delorun command', { timeout: 120_000 }, () => {
  it('is the delorun a command finds, ahead of another install, and runs this checkout', () => {
    const other = join(scratch(), 'other-bin')
    mkdirSync(other)
    writeFileSync(join(other, 'delorun'), '#!/bin/sh\necho another install\n', { mode: 0o755 })
    const env = { PATH: pathWithRunningDelorun([other, process.env.PATH ?? ''].join(delimiter)), DSH_NODE_EXECUTABLE: process.execPath, NO_COLOR: '1' }
    const found = spawnSync('sh', ['-c', 'command -v delorun'], { encoding: 'utf8', env, timeout: 10_000 })
    expect(found.stdout.trim()).toBe(SHIM)
    const version = spawnSync('sh', ['-c', 'delorun --version'], { encoding: 'utf8', env, timeout: 60_000 })
    expect(version.status, version.stderr).toBe(0)
    expect(version.stdout).toMatch(/^Delorun /u)
  })

  it('runs a release\'s transpiled entry with the runtime\'s own Node', () => {
    const runtime = scratch()
    const cli = join(runtime, 'app', 'node_modules', '@delorun', 'cli')
    mkdirSync(join(cli, 'bin'), { recursive: true })
    mkdirSync(join(cli, 'src'))
    mkdirSync(join(runtime, 'node', 'bin'), { recursive: true })
    copyFileSync(SHIM, join(cli, 'bin', 'delorun'))
    chmodSync(join(cli, 'bin', 'delorun'), 0o755)
    writeFileSync(join(cli, 'src', 'bin.js'), 'console.log(JSON.stringify({ node: process.execPath, args: process.argv.slice(2) }))\n')
    symlinkSync(process.execPath, join(runtime, 'node', 'bin', 'node'))
    // Without DSH_NODE_EXECUTABLE the command takes the runtime's Node, not one on PATH.
    const result = spawnSync(join(cli, 'bin', 'delorun'), ['status', '--json'], { encoding: 'utf8', env: { PATH: '/nonexistent' }, timeout: 30_000 })
    expect(result.status, result.stderr).toBe(0)
    expect(JSON.parse(result.stdout)).toEqual({ node: realpathSync(process.execPath), args: ['status', '--json'] })
  })
})
