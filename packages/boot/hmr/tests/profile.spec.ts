/** Profile watches share HMR's queue and readiness barrier without waiting for package installation. */
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Timer from '@deepseek-ai/cordis-plugin-timer'
import { boot, initProfile, loadProfileDirectory, readBootProfilePatches, readProfileManifest, readProfilePatches, type ProfileContext } from '@deepseek-ai/dsh-app-boot'
import { withFileLock } from '@deepseek-ai/dsh-atomic-write'
import { FSWatcher } from 'chokidar'
import { expect, it, onTestFinished, vi } from 'vitest'
import Hmr from '../src/index.ts'

const watchers = vi.hoisted(() => [] as FSWatcher[])
vi.mock('chokidar', async (original) => {
  const native = await original<typeof import('chokidar')>()
  return { ...native, watch: () => {
    const watcher = new native.FSWatcher()
    watchers.push(watcher)
    queueMicrotask(() => watcher.emit('ready'))
    return watcher
  } }
})

/**
 * How a fixture boots: `seeded` hands hot reload what the boot read, as the CLI's launcher does; `homePatch` is the home
 * patch file's text at the boot.
 */
interface FixtureOptions { seeded?: boolean; homePatch?: string }

async function fixture(beforeWatch?: (profile: ProfileContext) => void, options: FixtureOptions = {}) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'hmr-profile-')))
  const dir = join(home, 'profiles', 'test')
  initProfile(dir, [])
  writeFileSync(join(dir, 'cordis.yml'), '[]\n')
  const profile: ProfileContext = {
    name: 'test', dir, patchPath: join(dir, 'cordis.patch.yml'), home, cwd: home,
    installAnchor: join(home, 'package.json'), startedBundles: [], overlays: [], telemetryDisabledEnv: undefined,
  }
  const rows = [{ insert: [
    { id: 'timer', name: 'cordis:timer' },
    { id: 'hmr', name: 'cordis:hmr', config: { root: [] } },
    { id: 'probe', name: 'cordis:probe', config: { value: 'initial' } },
  ] }]
  writeFileSync(profile.patchPath, JSON.stringify(rows))
  if (options.homePatch !== undefined) writeFileSync(join(home, 'cordis.patch.yml'), options.homePatch)
  let commit: (() => void) | undefined
  const start = watchers.length
  const booted = options.seeded === true ? readBootProfilePatches('test', profile, loadProfileDirectory('test', dir, profile.installAnchor)) : undefined
  const context: ProfileContext = booted?.read === undefined ? profile : { ...profile, bootRead: booted.read }
  const ctx = await boot('test', join(dir, 'cordis.yml'), booted?.patches ?? readProfilePatches('test', profile), (host) => {
    // The boot has read its files; a write here lands before hot reload's watchers start.
    beforeWatch?.(context)
    host.provide('profileContext', context)
    host.provide('appReady', { onReady(listener) { commit = listener; return () => { commit = undefined } } })
    host.loader.builtins.timer = Timer
    host.loader.builtins.hmr = Hmr
    host.loader.builtins.probe = { apply(ctx: Context, config: { value: string }) { ctx.provide('profileProbe', config.value) } }
  })
  onTestFinished(async () => { await ctx.fiber.dispose(); rmSync(home, { recursive: true, force: true }) })
  const configWatches = watchers.slice(start, start + 3)
  const emit = (index: number, filename: string) => { configWatches[index]!.emit('change', filename) }
  const report = (index: number, filename: string) => { configWatches[index]!.emit('add', filename) }
  const drain = () => ctx.hmr.runExclusive(async () => {})
  return { ctx, profile: context, dir, home, emit, report, drain, commit: () => commit?.() }
}

it('waits for application readiness and applies profile, home and manifest changes', async () => {
  const f = await fixture()
  const patches = [{ insert: [
    { id: 'timer', name: 'cordis:timer' }, { id: 'hmr', name: 'cordis:hmr', config: { root: [] } },
    { id: 'probe', name: 'cordis:probe', config: { value: 'edited' } },
  ] }]
  writeFileSync(f.profile.patchPath, JSON.stringify(patches))
  f.emit(0, f.profile.patchPath)
  let completed = false
  const drained = f.drain().then(() => { completed = true })
  await Promise.resolve(undefined)
  expect(completed).toBe(false)
  expect(f.ctx.get('profileProbe')).toBe('initial')
  f.commit()
  await drained
  expect(f.ctx.get('profileProbe')).toBe('edited')
  const homePatch = join(f.home, 'cordis.patch.yml')
  writeFileSync(homePatch, '- id: probe\n  config: { value: home }\n')
  f.emit(1, homePatch)
  await f.drain()
  expect(f.ctx.get('profileProbe')).toBe('home')
  rmSync(homePatch)
  const manifest = join(f.dir, 'package.json')
  f.emit(1, homePatch)
  await f.drain()
  expect(f.ctx.get('profileProbe')).toBe('edited')
  f.emit(2, manifest)
  await f.drain()
  expect(f.ctx.get('profileProbe')).toBe('edited')
})

const HOME_PATCH = '- id: probe\n  config: { value: home }\n'

it('recomposes nothing at the watchers\' first report of the files the boot read', async () => {
  const f = await fixture(undefined, { seeded: true, homePatch: HOME_PATCH })
  const reconcile = vi.spyOn(f.ctx.hmr, 'reconcileProfile')
  f.commit()
  // The watchers report each existing file once when they start.
  f.report(0, f.profile.patchPath)
  f.report(1, join(f.home, 'cordis.patch.yml'))
  f.report(2, join(f.dir, 'package.json'))
  await f.drain()
  expect(reconcile).not.toHaveBeenCalled()
  expect(f.ctx.get('profileProbe')).toBe('home')
})

it('recomposes at the manifest\'s first report when its bundles changed after the boot read them', async () => {
  const f = await fixture((profile) => {
    const manifestPath = join(profile.dir, 'package.json')
    const manifest = readProfileManifest('test', profile.dir)
    writeFileSync(manifestPath, JSON.stringify({ ...manifest, dsh: { ...manifest.dsh, profile: { ...manifest.dsh?.profile, bundles: ['@test/missing-bundle'] } } }))
  }, { seeded: true })
  const reconcile = vi.spyOn(f.ctx.hmr, 'reconcileProfile')
  f.commit()
  f.report(2, join(f.dir, 'package.json'))
  await f.drain()
  expect(reconcile).toHaveBeenCalledTimes(1)
})

it.each([
  { change: 'the profile patch edited', homePatch: undefined, probe: 'during-boot', reported: 0,
    edit: (f: ProfileContext) => { writeFileSync(f.patchPath, readFileSync(f.patchPath, 'utf8').replace('initial', 'during-boot')) } },
  { change: 'the home patch created', homePatch: undefined, probe: 'home', reported: 1,
    edit: (f: ProfileContext) => { writeFileSync(join(f.home, 'cordis.patch.yml'), HOME_PATCH) } },
  // A removed file gets no report of its own; with no other patch file left to report, the manifest's carries it.
  { change: 'the home patch removed', homePatch: HOME_PATCH, probe: 'initial', reported: 2,
    edit: (f: ProfileContext) => { rmSync(join(f.home, 'cordis.patch.yml')) } },
])('recomposes at the first report after $change since the boot read it', async ({ homePatch, probe, reported, edit }) => {
  const f = await fixture(edit, { seeded: true, ...(homePatch === undefined ? {} : { homePatch }) })
  const reconcile = vi.spyOn(f.ctx.hmr, 'reconcileProfile')
  expect(f.ctx.get('profileProbe')).toBe(homePatch === undefined ? 'initial' : 'home')
  f.commit()
  const filenames = [f.profile.patchPath, join(f.home, 'cordis.patch.yml'), join(f.dir, 'package.json')]
  f.report(reported, filenames[reported]!)
  await f.drain()
  expect(reconcile).toHaveBeenCalledTimes(1)
  expect(f.ctx.get('profileProbe')).toBe(probe)
})

it('recomposes for an edit after the watchers started, whether the first report or a change carries it', async () => {
  const f = await fixture(undefined, { seeded: true })
  const reconcile = vi.spyOn(f.ctx.hmr, 'reconcileProfile')
  f.commit()
  const original = readFileSync(f.profile.patchPath, 'utf8')
  writeFileSync(f.profile.patchPath, original.replace('initial', 'after-start'))
  f.report(0, f.profile.patchPath)
  await f.drain()
  expect(reconcile).toHaveBeenCalledTimes(1)
  expect(f.ctx.get('profileProbe')).toBe('after-start')
  writeFileSync(f.profile.patchPath, original.replace('initial', 'edited'))
  f.emit(0, f.profile.patchPath)
  await f.drain()
  expect(reconcile).toHaveBeenCalledTimes(2)
  expect(f.ctx.get('profileProbe')).toBe('edited')
})

it('recomposes at the first report when the launcher supplies no reading of the boot\'s files', async () => {
  const f = await fixture()
  const reconcile = vi.spyOn(f.ctx.hmr, 'reconcileProfile')
  f.commit()
  f.report(0, f.profile.patchPath)
  await f.drain()
  expect(reconcile).toHaveBeenCalledTimes(1)
  expect(f.ctx.get('profileProbe')).toBe('initial')
})

it('applies configuration while a CLI operation holds the package writer lock', async () => {
  const f = await fixture()
  f.commit()
  await withFileLock(join(f.dir, 'package.json'), async () => {
    const original = readFileSync(f.profile.patchPath, 'utf8')
    writeFileSync(f.profile.patchPath, original.replace('initial', 'during-install'))
    f.emit(0, f.profile.patchPath)
    await f.drain()
    expect(f.ctx.get('profileProbe')).toBe('during-install')
  })
})

it('ignores dependency-only manifest changes and reloads a changed bundle list', async () => {
  const f = await fixture()
  f.commit()
  const include = [...f.ctx.loader.entries()].find(entry => entry.id === 'include')!
  const update = vi.spyOn(include, 'update')
  onTestFinished(() => { update.mockRestore() })
  const manifestPath = join(f.dir, 'package.json')
  const manifest = readProfileManifest('test', f.dir)
  manifest.dependencies = { added: '1.0.0' }
  delete manifest.dsh!.profile!.bundles
  writeFileSync(manifestPath, JSON.stringify(manifest))
  f.emit(2, manifestPath)
  await f.drain()
  expect(update).not.toHaveBeenCalled()
  const packageDir = join(f.dir, 'node_modules', 'added')
  mkdirSync(packageDir, { recursive: true })
  writeFileSync(join(packageDir, 'package.json'), JSON.stringify({ name: 'added', dsh: { bundle: { patch: './cordis.patch.yml' } } }))
  writeFileSync(join(packageDir, 'cordis.patch.yml'), '- insert:\n    - id: bundled\n      name: cordis:probe\n      disabled: true\n')
  manifest.dsh!.profile!.bundles = ['added']
  writeFileSync(manifestPath, JSON.stringify(manifest))
  f.emit(2, manifestPath)
  await f.drain()
  expect(update).toHaveBeenCalledOnce()
  f.emit(0, f.profile.patchPath)
  await f.drain()
  expect(update).toHaveBeenCalledOnce()
  expect([...f.ctx.loader.entries()].some(entry => entry.id === 'include:bundled')).toBe(true)
})

it('cancels queued reloads when the application exits before readiness', async () => {
  const f = await fixture()
  f.emit(0, f.profile.patchPath)
  await f.ctx.fiber.dispose()
  f.commit()
  expect(f.ctx.get('hmr')).toBeUndefined()
})

it('reports unreadable inputs and recovers after the file is corrected', async () => {
  const f = await fixture()
  f.commit()
  const warn = vi.spyOn(f.ctx.logger, 'warn').mockImplementation(() => {})
  onTestFinished(() => { warn.mockRestore() })
  const original = readFileSync(f.profile.patchPath, 'utf8')
  rmSync(f.profile.patchPath)
  mkdirSync(f.profile.patchPath)
  f.emit(0, f.profile.patchPath)
  await f.drain()
  expect(warn).toHaveBeenCalled()
  rmSync(f.profile.patchPath, { recursive: true })
  writeFileSync(f.profile.patchPath, original)
  f.emit(0, f.profile.patchPath)
  await f.drain()
  expect(readFileSync(f.profile.patchPath, 'utf8')).toBe(original)
})

it('rejects a profile launcher that omits application readiness', async () => {
  const ctx = new Context()
  ctx.baseUrl = pathToFileURL(process.cwd() + '/').href
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(Loader)
  await ctx.plugin(Timer)
  ctx.provide('profileContext', {} as ProfileContext)
  await expect(ctx.plugin(Hmr, { root: [], ignored: [], debounce: 0 })).rejects.toThrow('Profile HMR requires application readiness')
})

it('cancels a queued module notification when startup is interrupted', async () => {
  const f = await fixture()
  const queued = Promise.withResolvers<undefined>()
  const hmr = f.ctx.hmr
  const run = hmr.runExclusive.bind(hmr)
  vi.spyOn(hmr, 'runExclusive').mockImplementation((operation) => { queued.resolve(undefined); return run(operation) })
  watchers.at(-1)!.emit('change', 'pending.mjs')
  await queued.promise
  await f.ctx.fiber.dispose()
  expect(f.ctx.get('hmr')).toBeUndefined()
})

it('logs unchanged inactive entries while applying an unrelated file edit', async () => {
  const f = await fixture()
  f.commit()
  const warn = vi.spyOn(f.ctx.logger, 'warn').mockImplementation(() => {})
  onTestFinished(() => { warn.mockRestore() })
  const initial = readFileSync(f.profile.patchPath, 'utf8')
  const rows = JSON.parse(initial) as { insert: { id: string; name: string }[] }[]
  rows[0]!.insert.push({ id: 'missing', name: './missing.mjs' })
  writeFileSync(f.profile.patchPath, JSON.stringify(rows))
  f.emit(0, f.profile.patchPath)
  await f.drain()
  warn.mockClear()
  writeFileSync(f.profile.patchPath, JSON.stringify(rows).replace('initial', 'edited'))
  f.emit(0, f.profile.patchPath)
  await f.drain()
  expect(f.ctx.get('profileProbe')).toBe('edited')
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('missing ('))
})

it('applies a patch edited after boot parsing but before watcher registration', async () => {
  const f = await fixture((profile) => {
    const original = readFileSync(profile.patchPath, 'utf8')
    writeFileSync(profile.patchPath, original.replace('initial', 'edited-during-boot'))
  })
  expect(f.ctx.get('profileProbe')).toBe('initial')
  f.commit()
  f.emit(0, f.profile.patchPath)
  await f.drain()
  expect(f.ctx.get('profileProbe')).toBe('edited-during-boot')
})
