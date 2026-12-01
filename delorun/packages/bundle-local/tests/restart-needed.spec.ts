/**
 * What hot reload could not swap, on the Host: the run-settings row keeps every `hmr/restart-needed` report in memory,
 * names each changed module by its package and its path inside it, answers it on a read-only route any signed-in studio
 * may read, and restarts nothing. A new start begins with nothing recorded.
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
import { moduleLabel, RestartRecord } from '../src/run-settings.ts'

interface Route { readonly path: string, readonly methods?: readonly string[], readonly admitPeer?: (request: Request, peer: object) => boolean, readonly fetch: (request: Request) => Promise<Response> }

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

/** A package named `name` in a fresh folder, with one module at `file` inside it. */
function packageWith(name: string, file: string): { readonly dir: string, readonly url: string } {
  const dir = mkdtempSync(join(tmpdir(), 'delorun-restart-needed-'))
  roots.push(dir)
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name }))
  mkdirSync(join(dir, ...file.split('/').slice(0, -1)), { recursive: true })
  writeFileSync(join(dir, ...file.split('/')), 'export {}\n')
  return { dir, url: pathToFileURL(join(dir, ...file.split('/'))).href }
}

/** The row on a real context over a stand-in Connection, as the Host starts it. */
async function host() {
  const ctx = new Context()
  const routes = new Map<string, Route>()
  ctx.provide('connection', {
    fetch: { register: (route: Route) => { routes.set(route.path, route); return () => { routes.delete(route.path) } } },
  } as never)
  const fiber = ctx.plugin(RunSettingsRow)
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

it('keeps the union of every report, sorted, and nothing before the first', () => {
  const record = new RestartRecord()
  expect(record.state()).toBeNull()
  const a = packageWith('a-lib', 'index.mjs')
  const b = packageWith('b-lib', 'index.mjs')
  record.add({ reason: 'unmanaged-plugin', modules: [b.url] })
  record.add({ reason: 'host-module', modules: [b.url, a.url] })
  record.add({ reason: 'module-comparison', modules: [] })
  expect(record.state()).toEqual({ reasons: ['host-module', 'module-comparison', 'unmanaged-plugin'], modules: ['a-lib/index.mjs', 'b-lib/index.mjs'] })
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
  expect(await read()).toEqual({ restartNeeded: { reasons: ['host-module', 'service-replaced'], modules: ['shared-lib/index.mjs'] } })
  expect(exit).not.toHaveBeenCalled()
  // The row is still mounted: disposing it would have removed its routes.
  expect(routes.has(RUN_ROUTES.state)).toBe(true)
  expect(await read()).toEqual({ restartNeeded: { reasons: ['host-module', 'service-replaced'], modules: ['shared-lib/index.mjs'] } })
})

it('starts again with nothing recorded', async () => {
  const first = await host()
  first.ctx.emit('hmr/restart-needed', { reason: 'host-module', modules: [packageWith('shared-lib', 'index.mjs').url] })
  expect((await first.read()).restartNeeded).not.toBeNull()
  await first.ctx.fiber.dispose()
  const second = await host()
  expect(await second.read()).toEqual({ restartNeeded: null })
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
