/**
 * `profile-settings-readable`: a command confined by the sandbox Delorun's start configures reads the profile's
 * settings files (`profiles/<profile>/cordis.patch.yml`, `cordis.yml` and `package.json`), so a chat under
 * workspace-write can read the settings it is asked to change. It cannot write, replace, remove or add a file there,
 * and every other file stays hidden: the credentials store, the home's `.env`, `secrets/`, the rest of the profile
 * (its history, plugin records, setup answers and packages) and another profile's settings. The in-process read tools
 * get the same three files and nothing more. Each case runs on bwrap, where this machine has it.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { SandboxPolicy } from '@deepseek-ai/dsh-sandbox'
import { LocalSandboxProvider } from '@deepseek-ai/dsh-sandbox-local'
import { PROFILE_READABLE_FILES, profileReadableEntries } from '@delorun/contract-home-layout'
import { sandboxProtection } from '../src/sandbox-protection.ts'

const bwrapUsable = spawnSync('bwrap', ['--ro-bind', '/', '/', '--dev', '/dev', '--unshare-pid', '--proc', '/proc', '--', 'true'], { timeout: 5_000, stdio: 'ignore' }).status === 0

/** The files the cases look for. */
const READABLE = ['cordis.patch.yml', 'cordis.yml', 'package.json'] as const
const HIDDEN = {
  credentials: '.credentials.yaml',
  homeEnv: '.env',
  homePatch: 'cordis.patch.yml',
  secret: join('secrets', 'canary'),
  history: join('profiles', 'default', '.plugin-manager', 'history', 'version.yml'),
  installTrust: join('profiles', 'default', 'delorun-plugin-installs', 'trust.json'),
  setupAnswers: join('profiles', 'default', 'setup-answers.json'),
  packages: join('profiles', 'default', 'node_modules', 'some-plugin', 'package.json'),
  otherProfile: join('profiles', 'other', 'cordis.patch.yml'),
} as const

let base: string | undefined
let ctx: Context | undefined
afterEach(async () => {
  await ctx?.fiber.dispose()
  ctx = undefined
  if (base !== undefined) rmSync(base, { recursive: true, force: true })
  base = undefined
})

/** A home holding every file, and the provider as Delorun's start configures it for the `default` profile. */
interface Fixture {
  readonly home: string
  readonly profile: string
  readonly sandbox: LocalSandboxProvider
  readonly confined: (command: string) => Promise<{ readonly status: number | null, readonly stdout: string }>
}

/**
 * Build the fixture.
 * @returns the home, the profile directory, the provider and a confined shell runner.
 */
async function setUp(): Promise<Fixture> {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-profile-readable-')))
  const home = join(base, 'home')
  const workspace = join(base, 'workspace')
  const profile = join(home, 'profiles', 'default')
  for (const file of READABLE) {
    mkdirSync(profile, { recursive: true })
    writeFileSync(join(profile, file), `${file}\n`)
  }
  for (const file of Object.values(HIDDEN)) {
    mkdirSync(join(home, file, '..'), { recursive: true })
    writeFileSync(join(home, file), 'hidden\n')
  }
  mkdirSync(join(home, 'run', 'default'), { recursive: true })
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
    profile,
    sandbox,
    confined: async (command) => {
      const { argv } = await sandbox.confine(['sh', '-c', `echo started; ${command}`], policy)
      const result = spawnSync(argv[0] as string, argv.slice(1), { encoding: 'utf8', timeout: 60_000, cwd: workspace })
      expect(result.stdout.startsWith('started\n'), `the sandbox did not start the command: ${result.stderr}`).toBe(true)
      return { status: result.status, stdout: result.stdout.slice('started\n'.length) }
    },
  }
}

describe('the profile settings entries', () => {
  it('name the three settings files of the profile, and refuse a name that could leave profiles/', () => {
    expect(PROFILE_READABLE_FILES).toEqual(READABLE)
    expect(profileReadableEntries('default')).toEqual(READABLE.map(file => `profiles/default/${file}`))
    for (const name of ['..', '../secrets', 'a/b', '']) expect(() => profileReadableEntries(name), name).toThrow('is not a profile name')
  })
})

describe.skipIf(!bwrapUsable)('profile-settings-readable under bwrap', { timeout: 120_000 }, () => {
  it('reads each settings file of the profile', async () => {
    const fixture = await setUp()
    for (const file of READABLE) expect(await fixture.confined(`cat '${join(fixture.profile, file)}'`), file).toEqual({ status: 0, stdout: `${file}\n` })
    expect((await fixture.confined(`ls -A '${fixture.profile}'`)).stdout.split('\n').filter(Boolean).sort()).toEqual([...READABLE].sort())
  })

  it('refuses to write, replace, remove or add a settings file, and leaves them as they were', async () => {
    const fixture = await setUp()
    const patch = join(fixture.profile, 'cordis.patch.yml')
    for (const command of [`echo changed > '${patch}'`, `echo more >> '${patch}'`, `rm '${patch}'`, `mv '${patch}' '${patch}.old'`, `echo new > '${join(fixture.profile, 'new.yml')}'`, `touch '${patch}'`]) {
      expect((await fixture.confined(command)).status, command).not.toBe(0)
    }
    expect(readFileSync(patch, 'utf8')).toBe('cordis.patch.yml\n')
    expect(existsSync(join(fixture.profile, 'new.yml'))).toBe(false)
    expect(readdirSync(fixture.profile).sort()).toEqual([...READABLE, '.plugin-manager', 'delorun-plugin-installs', 'node_modules', 'setup-answers.json'].sort())
  })

  it('reads no key, grant or other file of the home or the profile', async () => {
    const fixture = await setUp()
    for (const [name, file] of Object.entries(HIDDEN)) {
      const result = await fixture.confined(`cat '${join(fixture.home, file)}'`)
      expect(result.status, name).not.toBe(0)
      expect(result.stdout, name).toBe('')
    }
    expect((await fixture.confined(`ls -A '${join(fixture.home, 'profiles')}'`)).stdout).toBe('default\n')
  })

  it('gives the in-process read tools the same three files and nothing else under profiles/', async () => {
    const fixture = await setUp()
    const readable = fixture.sandbox.protectedReads?.readable ?? []
    const profiles = join(fixture.home, 'profiles')
    expect(readable.filter(path => path.startsWith(`${profiles}/`)).sort()).toEqual(READABLE.map(file => join(fixture.profile, file)).sort())
  })
})
