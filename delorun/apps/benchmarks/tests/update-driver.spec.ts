import { describe, expect, it } from 'vitest'

/** The update driver's export, typed for this spec: the driver is plain JavaScript run by an installed runtime's Node. */
interface Driver {
  timedUpdates: (mark: (event: string) => void, cli: {
    storeUpdateSupportOptions: (...args: unknown[]) => Record<string, unknown>
    homeUpdateSupport: (options: Record<string, unknown>) => Record<string, unknown>
  }) => (...args: unknown[]) => Record<string, Record<string, (...args: unknown[]) => Promise<unknown>>>
}

/** A computed specifier, so the type checker does not look for the plain JavaScript module's declarations. */
const DRIVER = new URL('../src/suites/update/home-driver.mjs', import.meta.url).href
const { timedUpdates } = await import(DRIVER) as Driver

/** The builders' stand-ins, recording what the driver hands them, and the driver's marks. */
function standIns(options: Record<string, unknown>, support: Record<string, unknown>) {
  const marks: string[] = []
  const seen: { args?: unknown[], options?: Record<string, unknown> } = {}
  const updates = timedUpdates(event => void marks.push(event), {
    storeUpdateSupportOptions: (...args) => {
      seen.args = args
      return options
    },
    homeUpdateSupport: (built) => {
      seen.options = built
      return support
    },
  })
  return { marks, seen, updates }
}

const PARTS = {
  store: { prepare: async () => 'prepared', pointers: async () => 'pointers' },
  snapshots: { save: async () => 'saved' },
  copies: { plan: async () => 'planned' },
}

describe('the update driver', () => {
  it('hands every argument, the version admission included, to the options the CLI builds', () => {
    const { seen, updates } = standIns({ sources: {}, openChannel: async () => ({}) }, PARTS)
    const admit = () => true
    updates('home', 'default', '1.0.0', 'logger', { HOME: 'home' }, admit)
    expect(seen.args).toEqual(['home', 'default', '1.0.0', 'logger', { HOME: 'home' }, admit])
  })

  it('passes every option to the support as the CLI built it, wrapping only the channel and the report\'s sources', () => {
    const openChannel = async () => ({})
    const now = () => new Date(0)
    const options: Record<string, unknown> = {
      home: 'home', profile: 'default', store: {}, root: async () => 'the anchored root', fullCheckDays: 7, carryPacks: () => undefined,
      admitVersion: () => undefined, preLaunch: () => undefined, now: () => new Date(0), added: 'a later option', openChannel, sources: { target: async () => 'target', now },
    }
    const { seen, updates } = standIns(options, PARTS)
    updates()
    const built = seen.options ?? {}
    expect(Object.keys(built).sort()).toEqual(Object.keys(options).sort())
    for (const name of Object.keys(options).filter(key => key !== 'openChannel' && key !== 'sources')) expect(built[name], name).toBe(options[name])
    expect(built.openChannel).not.toBe(openChannel)
    expect((built.sources as Record<string, unknown>).now).toBe(now)
  })

  it('keeps every member of the support, the harness carry included, and times the store, snapshots and copies', async () => {
    const harness = { check: async () => 'checked' }
    const { marks, updates } = standIns({ sources: {}, openChannel: async () => ({}) }, { ...PARTS, harness, added: 'a later member' })
    const support = updates()
    expect(support.harness).toBe(harness)
    expect(support.added).toBe('a later member')
    expect(await support.store!.prepare!()).toBe('prepared')
    expect(await support.store!.pointers!()).toBe('pointers')
    expect(await support.snapshots!.save!()).toBe('saved')
    expect(await support.copies!.plan!()).toBe('planned')
    expect(marks).toEqual(['store.prepare:start', 'store.prepare:end', 'snapshots.save:start', 'snapshots.save:end', 'copies.plan:start', 'copies.plan:end'])
  })

  it('passes each install step on unchanged, marks it by its step, and times the channel and the sources', async () => {
    const step = { step: 'download-bytes', name: 'runtime.tar.gz', received: 1, total: 2 }
    const options = {
      openChannel: async (report: (event: unknown) => void) => {
        report(step)
        return { resolve: async () => 'resolved' }
      },
      sources: { target: async (version: string) => `target ${version}` },
    }
    const { marks, seen, updates } = standIns(options, PARTS)
    updates()
    const built = seen.options as { openChannel: (report: (event: unknown) => void) => Promise<{ resolve: () => Promise<string> }>, sources: { target: (version: string) => Promise<string> } }
    const reported: unknown[] = []
    const channel = await built.openChannel(event => void reported.push(event))
    expect(reported).toEqual([step])
    expect(reported[0]).toBe(step)
    expect(await channel.resolve()).toBe('resolved')
    expect(await built.sources.target('1.0.1')).toBe('target 1.0.1')
    expect(marks).toEqual(['channel.open:start', 'install.download-bytes', 'channel.open:end', 'channel.resolve:start', 'channel.resolve:end', 'report.target:start', 'report.target:end'])
  })
})
