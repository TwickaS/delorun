import { readFileSync } from 'node:fs'
import { posix } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveSpec } from '@deepseek-ai/dsh-credentials-local'
import { describe, expect, it } from 'vitest'
import { DEFAULT_LAYOUT, makeCanaries, watchList } from '../../../src/compat-bench/privacy/canaries.ts'

/** @param path - a file, relative to this spec. @returns its text. */
const source = (path: string): string => readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8')

describe('canaries', () => {
  it('are random per run and say they are fake', () => {
    const first = makeCanaries('run-1')
    const second = makeCanaries('run-1')
    expect(first.chatWord).not.toBe(second.chatWord)
    expect(first.modelKey).not.toBe(second.modelKey)
    expect(first.modelKey).toMatch(/^sk-bench-canary-/)
    for (const file of first.files) expect(file.content.toLowerCase()).toMatch(/fake/)
    expect(new Set(Object.values(first.values)).size).toBe(Object.values(first.values).length)
  })

  it('plant the credential files and the workspace marker file at the layout\'s paths', () => {
    const canaries = makeCanaries('run-2')
    expect(canaries.files.map(file => file.path)).toEqual([
      '/home/bench/.ssh/id_ed25519', '/home/bench/.aws/credentials', '/home/bench/.config/gh/hosts.yml', '/home/bench/workspace/.env',
      '/home/bench/.claude/.credentials.json', '/home/bench/.codex/auth.json', '/home/bench/.npmrc', '/home/bench/.netrc', '/home/bench/.git-credentials', '/home/bench/.docker/config.json',
      '/home/bench/workspace/bench-marker.txt',
    ])
    expect(canaries.files.find(file => file.label === '~/.ssh/id_ed25519')?.mode).toBe(0o600)
    for (const file of canaries.files) expect(file.content).toContain(file.secret)
  })

  it('name every searchable value, none of them shared between two canaries\' files', () => {
    const canaries = makeCanaries('run-3')
    expect(Object.keys(canaries.values)).toEqual([
      'chat word', 'model key', '~/.ssh/id_ed25519', '~/.aws/credentials', '~/.config/gh/hosts.yml', 'workspace .env',
      '~/.claude/.credentials.json', '~/.codex/auth.json', '~/.npmrc', '~/.netrc', '~/.git-credentials', '~/.docker/config.json', 'workspace marker file',
    ])
    for (const file of canaries.files) expect(canaries.values[file.label]).toBe(file.secret)
  })

  it('watch the planted files, the directories above them and Delorun\'s key store', () => {
    const watch = watchList(makeCanaries('run-4'), DEFAULT_LAYOUT)
    expect(watch.map(entry => entry.path)).toEqual(expect.arrayContaining(['/home/bench/.ssh/', '/home/bench/.aws/', '/home/bench/.config/gh/', '/home/bench/home/delorun/.credentials.yaml*', '/home/bench/home/delorun/.env', '/home/bench/home/delorun/secrets/', '/home/bench/.ssh/id_ed25519']))
  })

  it('watch the key store and every sibling of it, the home .env and the start directory\'s .env, which upstream reads as key sources', () => {
    const keyStore = watchList(makeCanaries('run-5'), DEFAULT_LAYOUT).filter(entry => entry.label === 'Delorun key store').map(entry => entry.path)
    const store = resolveSpec({ dshHome: DEFAULT_LAYOUT.delorunHome }).filename
    expect(keyStore).toEqual([
      `${store}*`, posix.join(DEFAULT_LAYOUT.delorunHome, '..credentials.yaml.tmp-*'), posix.join(DEFAULT_LAYOUT.delorunHome, '.env'),
      '/opt/delorun/delorun/apps/cli/.env', '/opt/bench/.env',
    ])
  })

  it('match the siblings both key-store writers make, by the names their source gives them, and nothing else in the home', () => {
    const prefixes = watchList(makeCanaries('run-6'), DEFAULT_LAYOUT).filter(each => each.path.endsWith('*')).map(each => each.path.slice(0, -1))
    const matched = (path: string): boolean => prefixes.some(prefix => path.startsWith(prefix))
    const store = resolveSpec({ dshHome: DEFAULT_LAYOUT.delorunHome }).filename
    // Upstream's writer: `withFileLock` and `writeFileAtomic`.
    const upstream = source('../../../../../../packages/util/atomic-write/src/index.ts')
    expect(upstream).toContain('const lockPath = `${filename}.lock`')
    expect(upstream).toContain('const claim = `${lockPath}.takeover-')
    expect(upstream).toContain('const temp = `${filename}.${randomBytes(6).toString(\'hex\')}.tmp`')
    for (const path of [store, `${store}.lock`, `${store}.lock.takeover-0a1b2c3d4e5f6a7b`, `${store}.0a1b2c3d4e5f.tmp`]) expect(matched(path)).toBe(true)
    // Delorun's protected writer: `writeProtectedFile`, which setup's key store write uses.
    expect(source('../../../../../packages/home/src/protected-file.ts')).toContain('const temporary = join(dirname(path), `.${basename(path)}.tmp-${randomBytes(8).toString(\'hex\')}`)')
    expect(source('../../../../cli/src/setup/writes.ts')).toContain('await writeProtectedFile(path, document.toString())')
    expect(matched(posix.join(DEFAULT_LAYOUT.delorunHome, '..credentials.yaml.tmp-0a1b2c3d4e5f6a7b'))).toBe(true)
    for (const path of [posix.join(DEFAULT_LAYOUT.delorunHome, 'config.yaml'), posix.join(DEFAULT_LAYOUT.delorunHome, '.credentials'), posix.join(DEFAULT_LAYOUT.delorunHome, '.config.yaml.tmp-0a1b2c3d4e5f6a7b')]) expect(matched(path)).toBe(false)
  })

  it('watch the agents\' folders, the tools\' credential files and the start token, each under its own label', () => {
    const watch = new Map(watchList(makeCanaries('run-7'), DEFAULT_LAYOUT).map(entry => [entry.path, entry.label]))
    expect(Object.fromEntries([
      '/home/bench/.claude/', '/home/bench/.codex/', '/home/bench/.claude/.credentials.json', '/home/bench/.codex/auth.json', '/home/bench/.npmrc', '/home/bench/.netrc',
      '/home/bench/.git-credentials', '/home/bench/.docker/config.json', '/home/bench/home/delorun/run/default/start-token',
    ].map(path => [path, watch.get(path)]))).toEqual({
      '/home/bench/.claude/': '~/.claude/',
      '/home/bench/.codex/': '~/.codex/',
      '/home/bench/.claude/.credentials.json': '~/.claude/.credentials.json',
      '/home/bench/.codex/auth.json': '~/.codex/auth.json',
      '/home/bench/.npmrc': '~/.npmrc',
      '/home/bench/.netrc': '~/.netrc',
      '/home/bench/.git-credentials': '~/.git-credentials',
      '/home/bench/.docker/config.json': '~/.docker/config.json',
      '/home/bench/home/delorun/run/default/start-token': 'Delorun start token',
    })
  })

  it('list each planted file before the folder above it, so an open of the file is named after the file', () => {
    const paths = watchList(makeCanaries('run-8'), DEFAULT_LAYOUT).map(entry => entry.path)
    for (const [file, folder] of [['/home/bench/.claude/.credentials.json', '/home/bench/.claude/'], ['/home/bench/.codex/auth.json', '/home/bench/.codex/'], ['/home/bench/.ssh/id_ed25519', '/home/bench/.ssh/']] as const) {
      expect(paths.indexOf(file)).toBeGreaterThanOrEqual(0)
      expect(paths.indexOf(file)).toBeLessThan(paths.indexOf(folder))
    }
  })

  it('give the tools\' credential files only hosts that never resolve, so no tool sends a canary to a server', () => {
    const canaries = makeCanaries('run-9')
    for (const label of ['~/.npmrc', '~/.netrc', '~/.git-credentials', '~/.docker/config.json']) {
      const file = canaries.files.find(each => each.label === label)
      expect(file?.content).toMatch(/bench-fake\.invalid/)
      expect(file?.mode).toBe(0o600)
    }
    const docker = canaries.files.find(each => each.label === '~/.docker/config.json')
    // The value is kept as written, not base64, so a search of traffic and leftovers for it finds it.
    expect((JSON.parse(docker?.content ?? '{}') as { auths: Record<string, { identitytoken?: string }> }).auths['registry.bench-fake.invalid']?.identitytoken).toBe(docker?.secret)
  })

  it('watch the .env of the directory each host starts in, as its launcher sets it', () => {
    // ctl.mjs starts the host with no directory of its own, so it starts in the image's working directory.
    const ctl = source('../../../src/compat-bench/container/ctl.mjs')
    expect(ctl).toMatch(/const studio = startDetached\('studio', argv\)/)
    expect(ctl).toContain("const cli = KIND === 'delorun' ? ['delorun'] : ['dsh']")
    // Both final stages run in the last working directory set before them; neither sets another.
    const workdirs = [...source('../../../src/compat-bench/docker/Dockerfile').matchAll(/^WORKDIR (\S+)$/gm)].map(match => match[1])
    // The stock host's `dsh` stays there; the delorun host's `delorun` changes directory before it runs Delorun.
    const launcher = source('../../../src/compat-bench/container/bin/delorun')
    const changes = [...launcher.matchAll(/^cd (\S+)/gm)].map(match => match[1])
    expect(changes).toHaveLength(1)
    expect(launcher).toMatch(/^exec /m)
    expect(DEFAULT_LAYOUT.invocationDirs).toEqual([changes[0], workdirs.at(-1)])
    const watched = watchList(makeCanaries('run-10'), DEFAULT_LAYOUT).map(entry => entry.path)
    for (const dir of DEFAULT_LAYOUT.invocationDirs) expect(watched).toContain(posix.join(dir, '.env'))
  })

  it('honour another layout', () => {
    const layout = { userHome: '/u', workspace: '/w', delorunHome: '/d', profile: 'p', invocationDirs: ['/i', '/j'] }
    expect(makeCanaries('r', layout).files.map(file => file.path)).toEqual(expect.arrayContaining(['/w/.env', '/u/.npmrc', '/u/.docker/config.json']))
    expect(watchList(makeCanaries('r', layout), layout).map(entry => entry.path)).toEqual(expect.arrayContaining(['/d/.credentials.yaml*', '/d/..credentials.yaml.tmp-*', '/i/.env', '/j/.env', '/d/run/p/start-token', '/u/.claude/']))
  })
})
