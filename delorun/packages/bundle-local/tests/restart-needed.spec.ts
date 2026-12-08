/**
 * What hot reload could not swap, on the Host: the run-settings row keeps every `hmr/restart-needed` report in memory,
 * names each changed module by its package and its path inside it, answers it on a read-only route any signed-in studio
 * may read, and restarts nothing. The record is the process's, so a reload of the row keeps it and a new Host process
 * begins with nothing recorded; each spec here starts from an empty process record.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import type { RestartNeeded } from '@deepseek-ai/dsh-hmr'
import { REACH_DEVICE } from '@delorun/home-auth'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { RUN_ROUTES, type RestartNeededAnswer } from '../src/client/run-settings-api.ts'
import * as RunSettingsRow from '../src/run-settings.ts'
import { MAX_MODULES_PER_REASON, MAX_URL_LABEL, moduleLabel, RESTART_RECORD_KEY, RestartRecord, type PackageNames } from '../src/run-settings.ts'

interface Route { readonly path: string, readonly methods?: readonly string[], readonly admitPeer?: (request: Request, peer: object) => boolean, readonly fetch: (request: Request) => Promise<Response> }

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
  // A new Host process: nothing recorded.
  Reflect.deleteProperty(globalThis, RESTART_RECORD_KEY)
})

/** A package named `name` in a fresh folder, with one module at `file` inside it. */
function packageWith(name: string, file: string): { readonly dir: string, readonly url: string } {
  const dir = mkdtempSync(join(tmpdir(), 'delorun-restart-needed-'))
  roots.push(dir)
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name }))
  mkdirSync(join(dir, ...file.split('/').slice(0, -1)), { recursive: true })
  writeFileSync(join(dir, ...file.split('/')), 'export {}\n')
  return { dir, url: pathToFileURL(join(dir, ...file.split('/'))).href }
}

/**
 * The row on a real context over a stand-in Connection, as the Host starts it.
 * @param row - the row's module; a fresh import stands for a hot reload of it.
 */
async function host(row: typeof RunSettingsRow = RunSettingsRow) {
  const ctx = new Context()
  const routes = new Map<string, Route>()
  ctx.provide('connection', {
    fetch: { register: (route: Route) => { routes.set(route.path, route); return () => { routes.delete(route.path) } } },
  } as never)
  const fiber = ctx.plugin(row)
  await fiber.await()
  onTestFinished(async () => { await ctx.fiber.dispose() })
  const read = async (): Promise<RestartNeededAnswer> => (await routes.get(RUN_ROUTES.restartNeeded)!.fetch(new Request(`http://localhost${RUN_ROUTES.restartNeeded}`))).json() as Promise<RestartNeededAnswer>
  return { ctx, routes, fiber, read }
}

it('names a module by its package and its path inside it, and carries no home directory', () => {
  const lib = packageWith('@scope/shared-lib', 'dist/index.mjs')
  expect(moduleLabel(lib.url)).toBe('@scope/shared-lib/dist/index.mjs')
  expect(moduleLabel(lib.url)).not.toContain(lib.dir)
  const loose = mkdtempSync(join(tmpdir(), 'delorun-restart-needed-'))
  roots.push(loose)
  writeFileSync(join(loose, 'package.json'), '{"private":true}')
  writeFileSync(join(loose, 'main.mjs'), '')
  // A manifest without a name does not name the module: the walk goes on up and, finding none, keeps the file name.
  expect(moduleLabel(pathToFileURL(join(loose, 'main.mjs')).href)).toBe('main.mjs')
  expect(moduleLabel('node:fs')).toBe('node:fs')
})

it('cuts a URL that is not a file\'s to its scheme and a short tail, so it carries no content or host name', () => {
  const data = `data:text/javascript,${'x'.repeat(500)}`
  expect(moduleLabel(data)).toBe(data.slice(0, 'data:'.length + MAX_URL_LABEL))
  expect(moduleLabel(`http://home.example/${'p'.repeat(200)}`)).toHaveLength('http:'.length + MAX_URL_LABEL)
})

it('reads each directory\'s manifest once', () => {
  const lib = packageWith('cached-lib', 'src/a.mjs')
  writeFileSync(join(lib.dir, 'src', 'b.mjs'), '')
  const names: PackageNames = new Map()
  expect(moduleLabel(lib.url, names)).toBe('cached-lib/src/a.mjs')
  expect(names.get(join(lib.dir, 'src'))).toBeNull()
  expect(names.get(lib.dir)).toBe('cached-lib')
  // A cached answer stands: renaming the package on disk does not change the next label.
  writeFileSync(join(lib.dir, 'package.json'), JSON.stringify({ name: 'renamed' }))
  expect(moduleLabel(pathToFileURL(join(lib.dir, 'src', 'b.mjs')).href, names)).toBe('cached-lib/src/b.mjs')
})

it('names at most the cap of modules for a reason, and counts the rest', () => {
  const lib = packageWith('many-lib', 'index.mjs')
  const urls = Array.from({ length: MAX_MODULES_PER_REASON + 7 }, (_, index) => pathToFileURL(join(lib.dir, `m${String(index)}.mjs`)).href)
  const record = new RestartRecord()
  record.add({ reason: 'unmanaged-plugin', modules: urls })
  // The same report again names nothing new and counts no more.
  record.add({ reason: 'unmanaged-plugin', modules: urls })
  const state = record.state()!
  expect([state.modules.length, state.omitted]).toEqual([MAX_MODULES_PER_REASON, 7])
})

it('keeps the union of every report, sorted, and nothing before the first', () => {
  const record = new RestartRecord()
  expect(record.state()).toBeNull()
  const a = packageWith('a-lib', 'index.mjs')
  const b = packageWith('b-lib', 'index.mjs')
  record.add({ reason: 'unmanaged-plugin', modules: [b.url] })
  record.add({ reason: 'host-module', modules: [b.url, a.url] })
  record.add({ reason: 'module-comparison', modules: [] })
  expect(record.state()).toEqual({ reasons: ['host-module', 'module-comparison', 'unmanaged-plugin'], modules: ['a-lib/index.mjs', 'b-lib/index.mjs'], omitted: 0 })
})

it('records what hot reload reports, answers it on the route and keeps the Host running', async () => {
  const lib = packageWith('shared-lib', 'index.mjs')
  const { ctx, routes, read } = await host()
  const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never)
  onTestFinished(() => { exit.mockRestore() })
  expect(await read()).toEqual({ restartNeeded: null })
  const report: RestartNeeded = { reason: 'host-module', modules: [lib.url] }
  ctx.emit('hmr/restart-needed', report)
  ctx.emit('hmr/restart-needed', { reason: 'service-replaced', modules: [] })
  expect(await read()).toEqual({ restartNeeded: { reasons: ['host-module', 'service-replaced'], modules: ['shared-lib/index.mjs'], omitted: 0 } })
  expect(exit).not.toHaveBeenCalled()
  // The row is still mounted: disposing it would have removed its routes.
  expect(routes.has(RUN_ROUTES.state)).toBe(true)
  expect(await read()).toEqual({ restartNeeded: { reasons: ['host-module', 'service-replaced'], modules: ['shared-lib/index.mjs'], omitted: 0 } })
})

it('keeps the record when hot reload replaces the row, and goes on adding to it', async () => {
  const first = await host()
  first.ctx.emit('hmr/restart-needed', { reason: 'host-module', modules: [packageWith('shared-lib', 'index.mjs').url] })
  await first.ctx.fiber.dispose()
  // A fresh import of the row's module, as a reload of its bundle evaluates it again.
  vi.resetModules()
  const reloaded = await import('../src/run-settings.ts')
  expect(reloaded.RestartRecord).not.toBe(RestartRecord)
  const second = await host(reloaded)
  expect(await second.read()).toEqual({ restartNeeded: { reasons: ['host-module'], modules: ['shared-lib/index.mjs'], omitted: 0 } })
  second.ctx.emit('hmr/restart-needed', { reason: 'service-replaced', modules: [] })
  expect((await second.read()).restartNeeded?.reasons).toEqual(['host-module', 'service-replaced'])
})

it('admits any approved device to the route, which only reads', async () => {
  const { routes } = await host()
  const route = routes.get(RUN_ROUTES.restartNeeded)!
  expect(route.methods).toEqual(['GET'])
  const request = new Request(`http://localhost${RUN_ROUTES.restartNeeded}`)
  expect(route.admitPeer?.(request, { principal: { kind: REACH_DEVICE, deviceId: 'phone', listener: 'reach-tailscale-private' } })).toBe(true)
  // A peer that is not an approved device is not admitted.
  expect(route.admitPeer?.(request, { principal: { kind: 'pairing' } })).toBe(false)
})
