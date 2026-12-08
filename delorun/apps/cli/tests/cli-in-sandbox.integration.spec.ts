/**
 * `delorun` run by a chat, inside the bubblewrap sandbox Delorun's start configures for the profile's commands: the home
 * is an empty read-only tmpfs there. The commands that never touch the home run as anywhere else; every command that
 * needs it is refused with the honest message, which names neither `chmod` nor the home's mode, and never claims that
 * Delorun is not running. Runs where this machine has bwrap.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { SandboxPolicy } from '@deepseek-ai/dsh-sandbox'
import { LocalSandboxProvider } from '@deepseek-ai/dsh-sandbox-local'
import { SANDBOX_HOME_MESSAGE } from '../src/sandbox-home.ts'
import { sandboxProtection } from '../src/sandbox-protection.ts'

const bwrapUsable = spawnSync('bwrap', ['--ro-bind', '/', '/', '--dev', '/dev', '--unshare-pid', '--proc', '/proc', '--', 'true'], { timeout: 5_000, stdio: 'ignore' }).status === 0

/** The CLI's entry and the tsx loader that runs it from source, as `pnpm --filter @delorun/cli run delorun` does. */
const BIN = fileURLToPath(new URL('../src/bin.ts', import.meta.url))
const TSX = fileURLToPath(new URL('../../../../node_modules/tsx/dist/esm/index.mjs', import.meta.url))

let base: string | undefined
let ctx: Context | undefined
afterEach(async () => {
  await ctx?.fiber.dispose()
  ctx = undefined
  if (base !== undefined) rmSync(base, { recursive: true, force: true })
  base = undefined
})

/** A protected home with its tree, a workspace, and a way to run `delorun` confined as a chat's command. */
interface Fixture {
  readonly home: string
  readonly workspace: string
  readonly delorun: (args: readonly string[]) => Promise<{ readonly status: number | null, readonly stdout: string, readonly stderr: string }>
}

/**
 * Build the fixture.
 * @returns the home, the workspace and the confined runner.
 */
async function setUp(): Promise<Fixture> {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-cli-sandbox-')))
  const home = join(base, 'home')
  const workspace = join(base, 'workspace')
  for (const directory of [home, join(home, 'secrets'), join(home, 'run', 'default'), join(home, 'profiles', 'default'), join(home, 'runtimes')]) mkdirSync(directory, { recursive: true, mode: 0o700 })
  mkdirSync(workspace)
  const protection = await sandboxProtection(home, 'default', { DOCKER_HOST: 'tcp://127.0.0.1:2375', DOCKER_CONFIG: join(base, 'no-config') }, join(base, 'os-home'), process.getuid?.())
  ctx = new Context()
  await ctx.plugin(LocalSandboxProvider, {
    protectedHome: protection.protectedHome,
    protectedHomeReadable: [...protection.protectedHomeReadable],
    deniedSockets: [...protection.deniedSockets],
    escapeSocketDirectories: [...protection.escapeSocketDirectories],
    privateTmp: protection.privateTmp,
  })
  const sandbox = ctx.sandbox as LocalSandboxProvider
  const policy: SandboxPolicy = { mode: 'workspace-write', workspaceRoot: workspace, network: { mode: 'host', abstractSockets: 'accepted' } }
  return {
    home,
    workspace,
    delorun: async (args) => {
      const { argv } = await sandbox.confine([process.execPath, '--import', TSX, BIN, ...args], policy)
      const env = { PATH: process.env.PATH ?? '', HOME: join(base!, 'os-home'), DELORUN_HOME: home, NO_COLOR: '1' }
      const result = spawnSync(argv[0] as string, argv.slice(1), { encoding: 'utf8', timeout: 120_000, cwd: workspace, env })
      return { status: result.status, stdout: result.stdout, stderr: result.stderr }
    },
  }
}

describe.skipIf(!bwrapUsable)('delorun inside the chat sandbox', { timeout: 300_000 }, () => {
  it('prints its version, and makes and checks a plugin in the workspace', async () => {
    const fixture = await setUp()
    const version = await fixture.delorun(['--version'])
    expect(version.status, version.stderr).toBe(0)
    expect(version.stdout).toMatch(/^Delorun /u)
    const folder = join(fixture.workspace, 'plugins', 'sandboxed')
    const created = await fixture.delorun(['plugin', 'new', '@you/sandboxed', '--dir', folder])
    expect(created.status, created.stderr).toBe(0)
    expect(existsSync(join(folder, 'package.json'))).toBe(true)
    const checked = await fixture.delorun(['plugin', 'check', folder])
    expect(checked.status, checked.stderr).toBe(0)
  })

  it('refuses each command that needs the home with the honest message, and never says Delorun is not running', async () => {
    const fixture = await setUp()
    for (const args of [['status'], ['changes', 'list'], ['doctor'], []]) {
      const result = await fixture.delorun(args)
      const label = args.join(' ') || '(bare)'
      expect(result.status, label).not.toBe(0)
      expect(result.stderr, label).toContain(SANDBOX_HOME_MESSAGE)
      expect(result.stderr, label).not.toMatch(/chmod|HOME_MODE|0755|EROFS|read-only file system/iu)
      expect(result.stdout, label).not.toMatch(/not running/iu)
    }
  })
})
