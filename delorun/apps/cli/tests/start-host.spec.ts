/**
 * The parts of `delorun start` that read a booted profile (`delorun/apps/cli/src/start.ts`): the Loader's rows with their
 * states and configs, by the fiber numbers Cordis's own source declares; the services of the root context; and the
 * Host the home process runs, with its studio address and its health check.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { stringify } from 'yaml'
import { Context, type Fiber } from '@deepseek-ai/cordis'
import type { ReachOptionStatus } from '@delorun/contract-home-process'
import type { ReachConfigRows } from '@delorun/contract-reach-providers'
import { FAIL_CLOSED_STUB } from '@delorun/home'
import { HostNotStoppedError, refuseBootedHost, type RunningHost } from '@delorun/home-process'
import type { BootedRow } from '../src/delorun-bundles.ts'
import { sandboxOverlayPath } from '../src/sandbox-protection.ts'
import { bootedRows, disposeOutsideReload, FIBER_STATES, runningHost, serviceProvider, type BootedProfile } from '../src/start.ts'
import { bootRowsOf, checkHealth } from '../src/update/host.ts'


/**
 * A root context whose Loader holds the given entries.
 * @param entries - the entries, or `undefined` for a context without a Loader.
 * @param services - the services it provides.
 * @returns the context.
 */
function contextWith(entries: readonly object[] | undefined, services: Readonly<Record<string, unknown>> = {}): Context {
  const loader = entries === undefined ? undefined : { entries: () => entries }
  const get = (name: string): unknown => (name === 'loader' ? loader : services[name])
  return { get } as Context
}

describe('the fiber states the audit mirrors', () => {
  it('are the numbers Cordis\'s FiberState declares', () => {
    const source = readFileSync(join(dirname(createRequire(import.meta.url).resolve('@deepseek-ai/cordis/package.json')), 'src', 'fiber.ts'), 'utf8')
    const body = /export const enum FiberState \{([^}]*)\}/u.exec(source)?.[1]
    const names = (body ?? '').split(',').map(name => name.trim()).filter(name => name !== '')
    for (const [name, value] of Object.entries(FIBER_STATES)) expect(names.indexOf(name), name).toBe(value)
  })
})

describe('bootedRows', () => {
  it('reads each row\'s state, disabled flag and config, and none without a Loader', () => {
    const entry = (id: string, state: number | undefined, extra: object = {}): object => ({ options: { id, name: `@x/${id}`, ...extra }, disabled: false, fiber: state === undefined ? undefined : { state } })
    const throwing = { options: { id: 'expr', name: '@x/expr' }, get disabled(): boolean { throw new Error('the expression threw') } }
    expect(bootedRows(contextWith(undefined))).toEqual([])
    expect(bootedRows(contextWith([
      entry('a', FIBER_STATES.ACTIVE, { config: { enabled: true } }),
      entry('p', FIBER_STATES.PENDING),
      entry('d', FIBER_STATES.DISPOSED),
      entry('n', undefined),
      entry('f', 3),
      throwing,
    ]))).toEqual([
      { id: 'a', name: '@x/a', disabled: false, state: 'active', config: { enabled: true } },
      { id: 'p', name: '@x/p', disabled: false, state: 'pending' },
      { id: 'd', name: '@x/d', disabled: false, state: 'not-imported' },
      { id: 'n', name: '@x/n', disabled: false, state: 'not-imported' },
      { id: 'f', name: '@x/f', disabled: false, state: 'failed' },
      { id: 'expr', name: '@x/expr', disabled: false, state: 'failed' },
    ])
  })

  it('names the row whose fiber, or an ancestor of it, provides a service, and no row for a provider outside the Loader\'s rows', async () => {
    const root = new Context()
    let rowFiber: Fiber | undefined
    await root.plugin({ name: 'guard-row', apply: (ctx: Context) => {
      rowFiber = ctx.fiber
      void ctx.plugin({ name: 'guard-child', apply: (child: Context) => { child.provide('fetchGuard', {}) } })
    } })
    await root.plugin({ name: 'other', apply: (ctx: Context) => { ctx.provide('sandbox', {}) } })
    root.provide('loader', { entries: () => [{ options: { id: 'delorun-fetch-guard' }, fiber: rowFiber }] })
    expect(serviceProvider(root, 'fetchGuard')).toEqual({ row: 'delorun-fetch-guard' })
    expect(serviceProvider(root, 'sandbox')).toEqual({ row: undefined })
    expect(serviceProvider(root, 'absent')).toBeUndefined()
    root.provide('scheduleConsent', { [FAIL_CLOSED_STUB]: true })
    expect(serviceProvider(root, 'scheduleConsent')).toEqual({ row: undefined, failClosed: true })
    await root.fiber.dispose()
  })
})

describe('disposeOutsideReload', () => {
  /**
   * A root context with one row that records its teardown, and a queue in the place of upstream's `hmr` service that
   * runs each operation after the one before it, as `runExclusive` does.
   * @param refuse - whether the queue refuses every call before running it, as a disposed `hmr` row's does.
   * @returns the root, what happened in order, and a way to hold the queue.
   */
  async function hostWithReloadQueue(refuse = false): Promise<{ readonly root: Context, readonly events: string[], readonly hold: () => () => void }> {
    const root = new Context()
    const events: string[] = []
    await root.plugin({ name: 'row', apply: (ctx: Context) => { ctx.effect(() => () => { events.push('row disposed') }) } })
    let tail: Promise<unknown> = Promise.resolve()
    const runExclusive = <T>(operation: () => Promise<T>): Promise<T> => {
      if (refuse) return Promise.reject(new Error('HMR is disposed'))
      const task = tail.then(operation)
      tail = task.catch(() => {})
      return task
    }
    root.provide('hmr', { runExclusive })
    // A recomposition that runs until the test lets it go on.
    const hold = (): () => void => {
      const gate = Promise.withResolvers<undefined>()
      void runExclusive(async () => { events.push('recomposition started'); await gate.promise; events.push('recomposition ended') })
      return () => { gate.resolve(undefined) }
    }
    return { root, events, hold }
  }

  it('disposes the root only after the recomposition running in the reload\'s queue ends', async () => {
    const { root, events, hold } = await hostWithReloadQueue()
    const release = hold()
    let settled = false
    const disposing = disposeOutsideReload(root).then(() => { settled = true })
    // However long the recomposition runs, the root keeps its rows and the dispose waits.
    for (let turn = 0; turn < 20; turn++) await new Promise(resolve => setImmediate(resolve))
    expect(events).toEqual(['recomposition started'])
    expect(settled).toBe(false)
    release()
    await disposing
    expect(events).toEqual(['recomposition started', 'recomposition ended', 'row disposed'])
  })

  it('disposes the root directly without a reload queue, and when the queue refuses before running the dispose', async () => {
    const plain = new Context()
    const plainEvents: string[] = []
    await plain.plugin({ name: 'row', apply: (ctx: Context) => { ctx.effect(() => () => { plainEvents.push('row disposed') }) } })
    await disposeOutsideReload(plain)
    expect(plainEvents).toEqual(['row disposed'])
    const { root, events } = await hostWithReloadQueue(true)
    await disposeOutsideReload(root)
    expect(events).toEqual(['row disposed'])
  })

  it('keeps a refused start\'s bound when the running recomposition never ends: the refusal reports a Host that did not stop', async () => {
    const { root, events, hold } = await hostWithReloadQueue()
    hold()
    const refusal = new Error('a Delorun row did not start')
    // The bound is the refused start's own (`refuseBootedHost`); a short one keeps the spec quick, and nothing ever
    // releases the recomposition, so the outcome does not depend on how long it is.
    const failure = await refuseBootedHost(() => disposeOutsideReload(root), refusal, 0.05).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(HostNotStoppedError)
    expect(failure).toMatchObject({ cause: refusal, outcome: { kind: 'overran' } })
    expect(events).toEqual(['recomposition started'])
  })

  it('reports a failure of the queued dispose once, without disposing again', async () => {
    const root = new Context()
    const events: string[] = []
    await root.plugin({ name: 'row', apply: (ctx: Context) => { ctx.effect(() => () => { events.push('row disposed') }) } })
    // A queue whose operation ran and then failed: the dispose is not run a second time outside it.
    root.provide('hmr', { runExclusive: async (operation: () => Promise<unknown>) => { await operation(); throw new Error('the queue failed after the dispose') } })
    await expect(disposeOutsideReload(root)).rejects.toThrow('the queue failed after the dispose')
    expect(events).toEqual(['row disposed'])
  })
})

describe('runningHost', () => {
  /**
   * A booted profile with a studio address.
   * @param studio - the address, or `undefined`.
   * @returns the profile and what it recorded.
   */
  function profile(studio: { host: string, port: number } | undefined): { readonly booted: BootedProfile, readonly calls: string[] } {
    const calls: string[] = []
    return {
      calls,
      booted: {
        configSchemas: () => [],
        settleSecretValues: () => Promise.resolve({ moved: [], notices: [] }),
        rows: () => [{ id: 'mcp', name: '@x/mcp', disabled: false, state: 'failed' }, { id: 'ok', name: '@x/ok', disabled: false, state: 'active' }],
        providerOf: () => undefined,
        releaseTurns: () => { calls.push('release') },
        shutdown: (code) => { calls.push(`shutdown ${String(code)}`); return Promise.resolve() },
        dispose: () => { calls.push('dispose'); return Promise.resolve() },
        watchChats: () => { calls.push('watch') },
        watchUpdates: () => Promise.resolve(),
        studio: () => studio,
        studioLink: () => ({ kind: 'unavailable', reason: 'the Host serves no studio' }),
        reload: () => { calls.push('reload'); return Promise.resolve({ ok: true }) },
      },
    }
  }

  it('names the studio by its address, an IPv6 one in brackets, and none without a listener', () => {
    expect(runningHost(profile({ host: '127.0.0.1', port: 3080 }).booted, { home: '/h', profile: 'default' }, [], () => Promise.resolve(), () => Promise.resolve()).studio()).toBe('http://127.0.0.1:3080/')
    expect(runningHost(profile({ host: '::1', port: 3080 }).booted, { home: '/h', profile: 'default' }, [], () => Promise.resolve(), () => Promise.resolve()).studio()).toBe('http://[::1]:3080/')
    expect(runningHost(profile(undefined).booted, { home: '/h', profile: 'default' }, [], () => Promise.resolve(), () => Promise.resolve()).studio()).toBeUndefined()
  })

  it('counts chats, keeps the rows it had at boot and the ones that failed, reloads through the profile, and ends Changes\' part before it closes through the shutdown and suspends through the teardown', async () => {
    const { booted, calls } = profile(undefined)
    const host = runningHost(booted, { home: '/nonexistent-home', profile: 'default' }, [], () => Promise.resolve(), () => { calls.push('end changes'); return Promise.resolve() })
    expect(calls).toEqual(['watch'])
    expect(host.rows()).toEqual([{ id: 'mcp', name: '@x/mcp', generated: false }, { id: 'ok', name: '@x/ok', generated: false }])
    expect(host.failedRows()).toEqual([{ id: 'mcp', name: '@x/mcp', generated: false }])
    expect(await host.reload()).toEqual({ ok: true })
    await host.suspend()
    await host.close()
    expect(calls).toEqual(['watch', 'reload', 'end changes', 'dispose', 'end changes', 'shutdown 0'])
  })

  it('hands on its rows and its inactive rows as they are when asked, not as they were at boot (#501)', () => {
    const { booted } = profile(undefined)
    let rows: BootedRow[] = [...booted.rows()]
    const host = runningHost({ ...booted, rows: () => rows }, { home: '/nonexistent-home', profile: 'default' }, [], () => Promise.resolve(), () => Promise.resolve())
    // A pack added while Delorun runs: one row it ships off, one that did not load; the row that failed at boot loads now.
    rows = [{ id: 'mcp', name: '@x/mcp', disabled: false, state: 'active' }, { id: 'ok', name: '@x/ok', disabled: false, state: 'active' }, { id: 'pack-off', name: '@x/pack', disabled: true, state: 'active' }, { id: 'pack-failed', name: '@x/pack-two', disabled: false, state: 'failed' }]
    expect(host.rows().map(row => row.id)).toEqual(['mcp', 'ok', 'pack-off', 'pack-failed'])
    expect(host.failedRows()).toEqual([{ id: 'pack-off', name: '@x/pack', generated: false }, { id: 'pack-failed', name: '@x/pack-two', generated: false }])
  })

  it('removes its sandbox overlay before the teardown, so one that never settles or that fails leaves no overlay behind', async () => {
    const home = mkdtempSync(join(tmpdir(), 'delorun-suspend-'))
    try {
      const overlay = sandboxOverlayPath(home, 'default')
      const plant = (): void => { mkdirSync(dirname(overlay), { recursive: true }); writeFileSync(overlay, 'plugins: {}\n') }
      // A teardown that never settles: the start that stops this Host gives up after its limit and exits.
      plant()
      const hung = runningHost({ ...profile(undefined).booted, dispose: () => new Promise<void>(() => {}) }, { home, profile: 'default' }, [], () => Promise.resolve(), () => Promise.resolve())
      const pending = hung.suspend()
      await expect.poll(() => existsSync(overlay)).toBe(false)
      void pending
      // A teardown that fails is still the error reported.
      plant()
      const failing = runningHost({ ...profile(undefined).booted, dispose: () => Promise.reject(new Error('a row did not dispose')) }, { home, profile: 'default' }, [], () => Promise.resolve(), () => Promise.resolve())
      await expect(failing.suspend()).rejects.toThrow('a row did not dispose')
      expect(existsSync(overlay)).toBe(false)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  describe('after a reach.apply', () => {
    const manager: BootedRow = { id: 'plugin-manager', name: '@deepseek-ai/dsh-plugin-manager', disabled: false, state: 'active', config: { protectedPlugins: ['@delorun/reach'] } }
    const reachRow = (config: unknown): BootedRow => ({ id: 'delorun-reach', name: '@delorun/reach', disabled: false, state: 'active', config })
    // @delorun/bundle-local's row, which the Host booted with before `delorun reach on` wrote the profile's own.
    const boot = { enabled: true, tailscalePrivate: { enabled: false, address: '', servePort: 443 } }
    const on = { enabled: true, tailscalePrivate: { enabled: true, address: 'https://home.example.ts.net', servePort: 443, listenerPort: 31318, serveCheckIntervalMs: 60000, elevationMinutes: 15 } }
    // The profile's patch holds the reach row in every case, so the Host marks it `personEdited` at boot and after an apply (H3 derives no change for it).
    const inPatch = (rows: readonly BootedRow[]): ReturnType<typeof bootRowsOf> => bootRowsOf(rows, new Set(['delorun-reach']))
    const homes: string[] = []
    afterEach(() => { for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true }) })

    /**
     * A Host booted with the bundle's reach row whose reach service answers each apply with `answer`, in a home whose
     * profile patch holds `patch`.
     * @param patch - the profile's `cordis.patch.yml` rows, or undefined for no file.
     * @param answer - what the service's apply answers.
     * @returns the Host and the rows each apply restarted from.
     */
    function reachHost(patch: readonly object[] | undefined, answer: readonly ReachOptionStatus[] | undefined): { readonly host: RunningHost, readonly restarted: ReachConfigRows[] } {
      const home = mkdtempSync(join(tmpdir(), 'dsr-'))
      homes.push(home)
      mkdirSync(join(home, 'profiles', 'default'), { recursive: true })
      if (patch !== undefined) writeFileSync(join(home, 'profiles', 'default', 'cordis.patch.yml'), stringify(patch))
      const restarted: ReachConfigRows[] = []
      const booted: BootedProfile = {
        ...profile(undefined).booted,
        rows: () => [manager, reachRow(boot)],
        reach: rows => ({ status: () => [], apply: () => { restarted.push(rows()); return Promise.resolve(answer) } }),
      }
      return { host: runningHost(booted, { home, profile: 'default' }, [], () => Promise.resolve(), () => Promise.resolve()), restarted }
    }

    it('hands over the hash a boot from the file `delorun reach on` wrote gives, once the service applied its option', async () => {
      const { host, restarted } = reachHost([{ id: 'delorun-reach', config: on }], [{ option: 'tailscale-private', state: 'ready' }])
      expect(host.rows()).toEqual(inPatch([manager, reachRow(boot)]))
      await host.reach?.apply()
      expect(restarted.map(rows => rows.tailscalePrivate?.address)).toEqual(['https://home.example.ts.net'])
      expect(host.rows()).toEqual(inPatch([manager, reachRow(on)]))
    })

    it('keeps the boot config of every key but the applied option, so the file\'s other changes still show', async () => {
      const { host } = reachHost([{ id: 'delorun-reach', config: { ...on, enabled: false, other: 1 } }], [{ option: 'tailscale-private', state: 'ready' }])
      await host.reach?.apply()
      expect(host.rows()).toEqual(inPatch([manager, reachRow({ ...boot, tailscalePrivate: on.tailscalePrivate })]))
      expect(host.rows()).not.toEqual(inPatch([manager, reachRow({ ...on, enabled: false, other: 1 })]))
    })

    it('keeps the boot hash when the service did not run the apply', async () => {
      const { host } = reachHost([{ id: 'delorun-reach', config: on }], undefined)
      await host.reach?.apply()
      expect(host.rows()).toEqual(inPatch([manager, reachRow(boot)]))
    })
  })
})

describe('an update\'s health check over a predecessor that added a pack while it ran (#501)', () => {
  const closing: (() => void)[] = []
  afterEach(() => {
    for (const close of closing.splice(0)) close()
  })

  /**
   * A studio listener whose health route answers 204.
   * @returns its address.
   */
  async function healthyStudio(): Promise<{ host: string, port: number }> {
    const server = createServer((_request, response) => { response.writeHead(204).end() })
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
    closing.push(() => { server.close() })
    return { host: '127.0.0.1', port: (server.address() as AddressInfo).port }
  }

  /**
   * The predecessor's expectations: a Host that booted with one row and then, through a reload, loaded a pack with a
   * row on and a row it ships off.
   * @returns what a successor is held to.
   */
  function predecessor(): Parameters<typeof checkHealth>[1] {
    let rows: BootedRow[] = [{ id: 'ok', name: '@x/ok', disabled: false, state: 'active' }]
    const booted: BootedProfile = {
      configSchemas: () => [], settleSecretValues: () => Promise.resolve({ moved: [], notices: [] }), rows: () => rows, providerOf: () => undefined,
      releaseTurns: () => {}, shutdown: () => Promise.resolve(), dispose: () => Promise.resolve(), watchChats: () => {}, watchUpdates: () => Promise.resolve(),
      studio: () => undefined, studioLink: () => ({ kind: 'unavailable', reason: 'none' }), reload: () => Promise.resolve({ ok: true }),
    }
    const host = runningHost(booted, { home: '/nonexistent-home', profile: 'default' }, [], () => Promise.resolve(), () => Promise.resolve())
    rows = [...rows, { id: 'pack-on', name: '@x/pack', disabled: false, state: 'active' }, { id: 'pack-off', name: '@x/pack-off', disabled: true, state: 'active' }]
    return { namedRows: [], disabledPlugins: [], previousFailures: host.failedRows(), previousRows: host.rows() }
  }

  /**
   * The successor's health check over its rows.
   * @param rows - the successor's rows.
   * @returns the verdict.
   */
  async function successor(rows: BootedRow[]): ReturnType<typeof checkHealth> {
    const studio = await healthyStudio()
    return checkHealth({ rows: () => rows, studio: () => studio, profileDir: '/nowhere', verifyRuntime: () => Promise.resolve() }, predecessor())
  }

  const ON: BootedRow = { id: 'ok', name: '@x/ok', disabled: false, state: 'active' }
  const PACK_ON: BootedRow = { id: 'pack-on', name: '@x/pack', disabled: false, state: 'active' }
  const PACK_OFF: BootedRow = { id: 'pack-off', name: '@x/pack-off', disabled: true, state: 'active' }

  it('passes a successor that has the pack\'s rows as they were, the one it ships off still off', async () => {
    expect(await successor([ON, PACK_ON, PACK_OFF])).toEqual({ passed: true })
  })

  it('fails a successor that turned off a row on before the update, unnamed, though it came from the pack', async () => {
    expect(await successor([ON, { ...PACK_ON, disabled: true }, PACK_OFF])).toEqual({ passed: false, criterion: 'H3-only-named-disabled', detail: 'row pack-on is disabled and the report did not name it' })
  })

  it('fails a successor that lost a row the pack added after the boot, unnamed', async () => {
    const verdict = await successor([ON, PACK_OFF])
    expect(verdict).toMatchObject({ passed: false, criterion: 'H3-only-named-disabled' })
    expect('detail' in verdict ? verdict.detail : '').toMatch(/^row pack-on was in the profile before the update, is gone/u)
  })
})
