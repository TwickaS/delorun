/** A Host booted from a subset of the profile's bundles recomposes from the same subset (#237). */
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import Timer from '@deepseek-ai/cordis-plugin-timer'
import { boot, initProfile, loadProfileDirectory, readBootProfilePatches, type ProfileContext } from '@deepseek-ai/dsh-app-boot'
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

const KEPT = '@test/kept'
const LEFT_OUT = '@test/third-party'

/**
 * Stage a bundle whose patch inserts one row, in the installation the profile resolves bundles from.
 * @param root - the test's home.
 * @param name - the bundle's package name.
 * @param row - the row id it inserts; its plugin is the builtin of the same name.
 */
function stageBundle(root: string, name: string, row: string): void {
  const dir = join(root, 'app', 'node_modules', name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({
    name, version: '0.0.0', type: 'module', main: './index.js', dsh: { bundle: { patch: './cordis.patch.yml' } },
  }))
  writeFileSync(join(dir, 'index.js'), 'export {}\n')
  writeFileSync(join(dir, 'cordis.patch.yml'), `- insert:\n  - id: ${row}\n    name: cordis:${row}\n`)
}

/**
 * Boot a profile listing both bundles, from every layer or, as a safe-mode start does, from the kept bundle's only.
 * @param onlyBundles - the bundles the launcher keeps; omitted boots every layer.
 * @param listed - the bundles the profile's manifest lists at the boot; both are installed either way.
 * @returns the booted root, what each row's plugin provides, an edit to the profile patch that recomposes, and an edit
 *   to the bundles the manifest lists.
 */
async function fixture(onlyBundles?: readonly string[], listed: readonly string[] = [KEPT, LEFT_OUT]) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'hmr-only-bundles-')))
  stageBundle(home, KEPT, 'kept-row')
  stageBundle(home, LEFT_OUT, 'third-party-row')
  const installAnchor = join(home, 'app', 'package.json')
  writeFileSync(installAnchor, JSON.stringify({ name: 'app', version: '0.0.0', dependencies: { [KEPT]: '0.0.0', [LEFT_OUT]: '0.0.0' } }))
  const dir = join(home, 'profiles', 'test')
  initProfile(dir, listed)
  writeFileSync(join(dir, 'cordis.yml'), '[]\n')
  const patchPath = join(dir, 'cordis.patch.yml')
  writeFileSync(patchPath, JSON.stringify([{ insert: [{ id: 'timer', name: 'cordis:timer' }, { id: 'hmr', name: 'cordis:hmr', config: { root: [] } }] }]))
  const loaded = loadProfileDirectory('test', dir, installAnchor)
  const profile = onlyBundles === undefined
    ? loaded
    : { ...loaded, layers: loaded.layers.filter(layer => onlyBundles.includes(layer.packageName)) }
  const launch: ProfileContext = {
    name: 'test', dir, patchPath, home, cwd: home, installAnchor,
    startedBundles: profile.layers.map(layer => layer.packageName), overlays: [], telemetryDisabledEnv: undefined,
    ...(onlyBundles === undefined ? {} : { onlyBundles }),
  }
  const { patches, read } = readBootProfilePatches('test', launch, profile)
  const context: ProfileContext = read === undefined ? launch : { ...launch, bootRead: read }
  let commit: (() => void) | undefined
  const start = watchers.length
  const ctx = await boot('test', join(dir, 'cordis.yml'), patches, (host) => {
    host.provide('profileContext', context)
    host.provide('appReady', { onReady(listener) { commit = listener; return () => { commit = undefined } } })
    host.loader.builtins.timer = Timer
    host.loader.builtins.hmr = Hmr
    host.loader.builtins['kept-row'] = { apply(row: Context) { row.provide('keptProbe', 'kept') } }
    host.loader.builtins['third-party-row'] = { apply(row: Context) { row.provide('thirdPartyProbe', 'third-party') } }
  })
  onTestFinished(async () => { await ctx.fiber.dispose(); rmSync(home, { recursive: true, force: true }) })
  commit?.()
  const profileWatch = watchers[start]!
  const running = () => ({
    rows: [...ctx.loader.entries()].map(entry => entry.options.id).filter(id => id === 'kept-row' || id === 'third-party-row').sort(),
    kept: ctx.get('keptProbe'),
    thirdParty: ctx.get('thirdPartyProbe'),
  })
  const recompose = async (): Promise<number> => {
    const reconcile = vi.spyOn(ctx.hmr, 'reconcileProfile')
    // An edit that changes no row, so the recomposition composes the same rows from what it reads.
    writeFileSync(patchPath, `${readFileSync(patchPath, 'utf8')}\n# edited\n`)
    profileWatch.emit('change', patchPath)
    await ctx.hmr.runExclusive(async () => {})
    return reconcile.mock.calls.length
  }
  const list = (bundles: readonly string[]): void => {
    const manifestPath = join(dir, 'package.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { dsh: { profile: { bundles: string[] } } }
    manifest.dsh.profile.bundles = [...bundles]
    writeFileSync(manifestPath, JSON.stringify(manifest, undefined, 2) + '\n')
  }
  return { running, recompose, list }
}

it('recomposes a Host booted without a bundle from the same bundles, so its row is not mounted and its plugin does not run', async () => {
  const f = await fixture([KEPT])
  expect(f.running()).toEqual({ rows: ['kept-row'], kept: 'kept', thirdParty: undefined })
  expect(await f.recompose()).toBe(1)
  expect(f.running()).toEqual({ rows: ['kept-row'], kept: 'kept', thirdParty: undefined })
})

it('recomposes a Host booted from every bundle from every bundle, as before', async () => {
  const f = await fixture()
  expect(f.running()).toEqual({ rows: ['kept-row', 'third-party-row'], kept: 'kept', thirdParty: 'third-party' })
  expect(await f.recompose()).toBe(1)
  expect(f.running()).toEqual({ rows: ['kept-row', 'third-party-row'], kept: 'kept', thirdParty: 'third-party' })
})

it('does not mount a bundle added to the manifest after a safe-mode boot when the Host recomposes', async () => {
  const f = await fixture([KEPT], [KEPT])
  expect(f.running()).toEqual({ rows: ['kept-row'], kept: 'kept', thirdParty: undefined })
  f.list([KEPT, LEFT_OUT])
  expect(await f.recompose()).toBe(1)
  expect(f.running()).toEqual({ rows: ['kept-row'], kept: 'kept', thirdParty: undefined })
})

it('drops a kept bundle removed from the manifest after a safe-mode boot, and brings back no left-out bundle', async () => {
  const f = await fixture([KEPT])
  f.list([LEFT_OUT])
  expect(await f.recompose()).toBe(1)
  expect(f.running()).toEqual({ rows: [], kept: undefined, thirdParty: undefined })
})
