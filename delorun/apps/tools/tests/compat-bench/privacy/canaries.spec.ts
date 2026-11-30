import { readFileSync } from 'node:fs'
import { posix } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveSpec } from '@deepseek-ai/dsh-credentials-local'
import { describe, expect, it } from 'vitest'
import { DEFAULT_LAYOUT, makeCanaries, watchList } from '../../../src/compat-bench/privacy/canaries.ts'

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
    expect(keyStore).toEqual([`${resolveSpec({ dshHome: DEFAULT_LAYOUT.delorunHome }).filename}*`, posix.join(DEFAULT_LAYOUT.delorunHome, '.env'), '/opt/bench/.env'])
  })

  it('match the key store, its writer lock and its rename temporary with the one prefix entry, and nothing else in the home', () => {
    const [entry] = watchList(makeCanaries('run-6'), DEFAULT_LAYOUT).filter(each => each.path.endsWith('*'))
    const prefix = entry?.path.slice(0, -1) ?? ''
    const store = resolveSpec({ dshHome: DEFAULT_LAYOUT.delorunHome }).filename
    for (const path of [store, `${store}.lock`, `${store}.0a1b2c3d4e5f.tmp`]) expect(path.startsWith(prefix)).toBe(true)
    for (const path of [posix.join(DEFAULT_LAYOUT.delorunHome, 'config.yaml'), posix.join(DEFAULT_LAYOUT.delorunHome, '.credentials')]) expect(path.startsWith(prefix)).toBe(false)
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

  it('start Delorun in the image\'s working directory, whose .env the layout watches', () => {
    const dockerfile = readFileSync(fileURLToPath(new URL('../../../src/compat-bench/docker/Dockerfile', import.meta.url)), 'utf8')
    // Both final stages run in the last working directory set before them; neither sets another.
    const workdirs = [...dockerfile.matchAll(/^WORKDIR (\S+)$/gm)].map(match => match[1])
    expect(workdirs.at(-1)).toBe(DEFAULT_LAYOUT.invocationDir)
    const ctl = readFileSync(fileURLToPath(new URL('../../../src/compat-bench/container/ctl.mjs', import.meta.url)), 'utf8')
    expect(ctl).toMatch(/const studio = startDetached\('studio', argv\)/)
  })

  it('honour another layout', () => {
    const layout = { userHome: '/u', workspace: '/w', delorunHome: '/d', profile: 'p', invocationDir: '/i' }
    expect(makeCanaries('r', layout).files.map(file => file.path)).toEqual(expect.arrayContaining(['/w/.env', '/u/.npmrc', '/u/.docker/config.json']))
    expect(watchList(makeCanaries('r', layout), layout).map(entry => entry.path)).toEqual(expect.arrayContaining(['/d/.credentials.yaml*', '/i/.env', '/d/run/p/start-token', '/u/.claude/']))
  })
})
