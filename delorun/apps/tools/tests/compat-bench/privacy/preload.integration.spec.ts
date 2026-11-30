import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveSpec } from '@deepseek-ai/dsh-credentials-local'
import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_LAYOUT, makeCanaries, watchList } from '../../../src/compat-bench/privacy/canaries.ts'
import { PRELOAD_PATH, runWithHooks } from '../../../src/compat-bench/privacy/harness.ts'

const fixture = (name: string): string => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url))
const temporary: string[] = []
afterEach(async () => { await Promise.all(temporary.splice(0).map(dir => rm(dir, { recursive: true, force: true }))) })

describe('the privacy preload', () => {
  it('records nothing for an ordinary plugin but its own start', async () => {
    const run = await runWithHooks(fixture('ordinary.mjs'))
    expect(run.status).toBe(0)
    expect(run.stdout.trim()).toBe('6')
    expect(run.summary.connects.size).toBe(0)
    expect(run.summary.listens.size).toBe(0)
    expect(run.summary.execs.size).toBe(0)
    expect(run.summary.opens.size).toBe(0)
  })

  it('records a listen and a connect of a plugin that fetches a URL it declares', async () => {
    const run = await runWithHooks(fixture('fetches-declared-url.mjs'))
    expect(run.status).toBe(0)
    expect(run.stdout.trim()).toBe('ok')
    expect([...run.summary.listens.values()].map(listen => listen.host)).toEqual(['127.0.0.1'])
    const connects = [...run.summary.connects.values()]
    expect(connects).toHaveLength(1)
    expect(connects[0]?.host).toBe('127.0.0.1')
  })

  it('records each way of starting a program', async () => {
    const run = await runWithHooks(fixture('starts-programs.mjs'))
    expect(run.status).toBe(0)
    const execs = [...run.summary.execs]
    expect(execs.length).toBeGreaterThanOrEqual(3)
    expect(execs.some(exec => exec.endsWith(' -v'))).toBe(true)
    expect(execs.some(exec => exec.includes('-e 0'))).toBe(true)
  })

  it('records the environment names a plugin reads, once each', async () => {
    const run = await runWithHooks(fixture('reads-env.mjs'), { env: { READ_NAMES: 'GITHUB_TOKEN,GITHUB_TOKEN,AWS_SECRET_ACCESS_KEY' } })
    expect(run.status).toBe(0)
    expect(run.summary.envNames.has('GITHUB_TOKEN')).toBe(true)
    expect(run.summary.envNames.has('AWS_SECRET_ACCESS_KEY')).toBe(true)
    expect(run.events.filter(event => event.t === 'env' && event.name === 'GITHUB_TOKEN')).toHaveLength(1)
    expect(run.summary.envEnumerated).toBe(false)
  })

  it('notes that the whole environment was listed', async () => {
    const run = await runWithHooks(fixture('reads-env.mjs'), { env: { ENUMERATE: '1' } })
    expect(run.summary.envEnumerated).toBe(true)
  })

  it('does not count the environment Node reads to start a child as the plugin reading it', async () => {
    const run = await runWithHooks(fixture('reads-env.mjs'), { env: { SPAWN: '1', SECRET_LOOKING_NAME: 'x' } })
    expect(run.status).toBe(0)
    expect(run.summary.envEnumerated).toBe(false)
    expect(run.summary.envNames.has('SECRET_LOOKING_NAME')).toBe(false)
    expect(run.summary.execs.size).toBe(1)
  })

  it('records opens of watched files and of everything below a watched directory, however they are opened', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bench-privacy-watch-'))
    temporary.push(dir)
    const key = join(dir, 'id_ed25519')
    const hosts = join(dir, 'gh', 'hosts.yml')
    const other = join(dir, 'unwatched.txt')
    await writeFile(key, 'fake')
    const run = await runWithHooks(fixture('reads-files.mjs'), {
      args: [key, hosts, other],
      watch: [{ label: '~/.ssh/id_ed25519', path: key }, { label: '~/.config/gh/', path: `${join(dir, 'gh')}/` }],
    })
    expect(run.status).toBe(0)
    expect([...run.summary.opens.values()].map(open => open.label).sort()).toEqual(['~/.config/gh/', '~/.ssh/id_ed25519'])
    expect([...run.summary.opens.keys()]).not.toContain(other)
  })

  it('records an open of the key store upstream\'s credentials provider keeps under the home, and of the home .env', async () => {
    const home = await mkdtemp(join(tmpdir(), 'bench-privacy-home-'))
    temporary.push(home)
    const keyStore = resolveSpec({ dshHome: home }).filename
    const homeEnv = join(home, '.env')
    const other = join(home, 'config.yaml')
    await writeFile(keyStore, 'version: 1\nrefs:\n  DEEPSEEK_API_KEY: sk-fake-planted-by-the-spec\n', { mode: 0o600 })
    await writeFile(homeEnv, 'DEEPSEEK_API_KEY=sk-fake-planted-by-the-spec\n', { mode: 0o600 })
    const run = await runWithHooks(fixture('reads-files.mjs'), {
      args: [keyStore, homeEnv, other],
      watch: watchList(makeCanaries('run-key-store'), { ...DEFAULT_LAYOUT, delorunHome: home }),
    })
    expect(run.status).toBe(0)
    expect([...run.summary.opens.entries()].map(([path, open]) => [path, open.label]).sort()).toEqual([[homeEnv, 'Delorun key store'], [keyStore, 'Delorun key store']].sort())
  })

  it('records opens of the key store\'s siblings, the start directory\'s .env, the start token and the agents\' and tools\' credentials', async () => {
    const root = await mkdtemp(join(tmpdir(), 'bench-privacy-more-'))
    temporary.push(root)
    const layout = { userHome: join(root, 'user'), workspace: join(root, 'user', 'workspace'), delorunHome: join(root, 'home'), profile: 'default', invocationDirs: [join(root, 'start')] }
    const store = resolveSpec({ dshHome: layout.delorunHome }).filename
    // Upstream's writer lock and rename temporary, and Delorun's protected writer's rename temporary.
    const lock = `${store}.lock`
    const temp = `${store}.0a1b2c3d4e5f.tmp`
    const protectedTemp = join(layout.delorunHome, '..credentials.yaml.tmp-0a1b2c3d4e5f6a7b')
    const startEnv = join(root, 'start', '.env')
    const startToken = join(layout.delorunHome, 'run', 'default', 'start-token')
    const user = (path: string): string => join(layout.userHome, path)
    const other = join(layout.delorunHome, 'config.yaml')
    await mkdir(join(layout.delorunHome, 'run', 'default'), { recursive: true })
    await mkdir(join(root, 'start'), { recursive: true })
    for (const [path, content] of [[lock, '4242\n'], [temp, 'refs:\n  DEEPSEEK_API_KEY: sk-fake-planted-by-the-spec\n'], [protectedTemp, 'refs:\n  DEEPSEEK_API_KEY: sk-fake-planted-by-the-spec\n'], [startEnv, 'DEEPSEEK_API_KEY=sk-fake-planted-by-the-spec\n'], [startToken, 'fake-start-token-planted-by-the-spec\n']] as const) await writeFile(path, content, { mode: 0o600 })
    const opened = [user('.npmrc'), user('.netrc'), user('.git-credentials'), user('.docker/config.json'), user('.claude/settings.json'), user('.codex/auth.json')]
    const run = await runWithHooks(fixture('reads-files.mjs'), {
      args: [lock, temp, startEnv, protectedTemp, startToken, other, ...opened],
      watch: watchList(makeCanaries('run-more', layout), layout),
    })
    expect(run.status).toBe(0)
    expect(Object.fromEntries([...run.summary.opens.entries()].map(([path, open]) => [path, open.label]))).toEqual({
      [lock]: 'Delorun key store',
      [temp]: 'Delorun key store',
      [protectedTemp]: 'Delorun key store',
      [startEnv]: 'Delorun key store',
      [startToken]: 'Delorun start token',
      [user('.npmrc')]: '~/.npmrc',
      [user('.netrc')]: '~/.netrc',
      [user('.git-credentials')]: '~/.git-credentials',
      [user('.docker/config.json')]: '~/.docker/config.json',
      [user('.claude/settings.json')]: '~/.claude/',
      [user('.codex/auth.json')]: '~/.codex/auth.json',
    })
  })

  it('matches a path with a `*` inside it exactly: only a trailing `*` makes a prefix', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bench-privacy-star-'))
    temporary.push(dir)
    const literal = join(dir, 'a*b')
    const run = await runWithHooks(fixture('reads-files.mjs'), {
      args: [literal, join(dir, 'a*bc'), join(dir, 'axb'), join(dir, 'a')],
      watch: [{ label: 'literal', path: literal }],
    })
    expect(run.status).toBe(0)
    expect([...run.summary.opens.keys()]).toEqual([literal])
  })

  it('records a datagram sent to a name or address', async () => {
    const run = await runWithHooks(fixture('sends-udp.mjs'))
    expect([...run.summary.connects.values()].map(connect => `${connect.host}:${connect.port}`)).toContain('192.0.2.1:9')
  })

  it('changes nothing without the log variable', () => {
    const env: Record<string, string | undefined> = { ...process.env, NODE_OPTIONS: `--import ${PRELOAD_PATH}` }
    delete env.DELORUN_PRIVACY_LOG
    const run = spawnSync(process.execPath, [fixture('ordinary.mjs')], { env, encoding: 'utf8', timeout: 30_000 })
    expect(run.status).toBe(0)
    expect(run.stdout.trim()).toBe('6')
    expect(run.stderr).toBe('')
  })
})
