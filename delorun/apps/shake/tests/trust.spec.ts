/**
 * The trust handle a scenario changes the run's release log and channel through, and the plugin rows the studio lists.
 */
import { describe, expect, it } from 'vitest'
import { rewriteComment, type ClosureDirectory } from '../src/fixtures/closure.ts'
import { inventoryRows } from '../src/studio.ts'
import { RUN_ROOT_VERSION, type LocalChannel } from '../src/fixtures/channel.ts'
import { createTrust, cutTrust, INSTALLED_VERSION, MIGRATED_VERSION, NEIGHBOUR_VERSION, TAMPERED_VERSION, UNHEALTHY_VERSION, UPDATED_VERSION, type ReleaseMakers } from '../src/trust.ts'

/**
 * A channel that records what it was asked.
 * @param events - what it did, in order.
 * @returns the channel.
 */
function fakeChannel(events: string[]): LocalChannel {
  return {
    origin: 'http://127.0.0.1:1',
    logOrigin: 'http://127.0.0.1:2',
    launcher: '/fake/bin.js',
    launcherPackage: '/fake/delorun-0.0.1-bench.tgz',
    async publish(name, releases, after) {
      events.push(`publish ${name} ${releases.map(release => `${release.directory}@${release.version}`).join(' ')} after ${String(after)}`)
      return `/channels/${name}`
    },
    serve(directory) {
      events.push(`serve ${directory}`)
    },
    logMode(mode) { events.push(`log ${mode}`) },
  }
}

/**
 * Release makers that record each release they make.
 * @param made - the releases made, in order.
 * @returns the makers.
 */
function makers(made: string[]): ReleaseMakers {
  const maker = (name: string, version: string) => async (): Promise<ClosureDirectory> => {
    made.push(name)
    return { directory: `/closures/${name}`, version }
  }
  return { tampered: maker('tampered', TAMPERED_VERSION), updated: maker('updated', UPDATED_VERSION), unhealthy: maker('unhealthy', UNHEALTHY_VERSION), migrated: maker('migrated', MIGRATED_VERSION), neighbour: maker('neighbour', NEIGHBOUR_VERSION) }
}

describe('the trust handle', () => {
  it('signs the tampered release after the installed one, makes it once, and serves the channel naming it', async () => {
    const events: string[] = []
    const made: string[] = []
    const trust = createTrust(fakeChannel(events), '/channels/installed', makers(made))
    expect(await trust.serveTampered()).toBe(TAMPERED_VERSION)
    await trust.serveTampered()
    expect(made).toEqual(['tampered'])
    expect(events).toEqual([
      `publish tampered /closures/tampered@${TAMPERED_VERSION} after /channels/installed`,
      'serve /channels/tampered',
      `publish tampered /closures/tampered@${TAMPERED_VERSION} after /channels/installed`,
      'serve /channels/tampered',
    ])
  })

  it('signs the update after the installed release and the unhealthy release after the update, each made once', async () => {
    const events: string[] = []
    const made: string[] = []
    const trust = createTrust(fakeChannel(events), '/channels/installed', makers(made))
    expect(await trust.serveUpdated()).toBe(UPDATED_VERSION)
    expect(await trust.serveUnhealthy()).toBe(UNHEALTHY_VERSION)
    expect(made).toEqual(['updated', 'unhealthy'])
    expect(events).toEqual([
      `publish updated /closures/updated@${UPDATED_VERSION} after /channels/installed`,
      'serve /channels/updated',
      `publish updated /closures/updated@${UPDATED_VERSION} after /channels/installed`,
      `publish unhealthy /closures/unhealthy@${UNHEALTHY_VERSION} after /channels/updated`,
      'serve /channels/unhealthy',
    ])
  })

  it('signs the release whose comment neighbours the person\'s edit after the update, and makes each once', async () => {
    const events: string[] = []
    const made: string[] = []
    const trust = createTrust(fakeChannel(events), '/channels/installed', makers(made))
    expect(await trust.serveNeighbour()).toBe(NEIGHBOUR_VERSION)
    expect(made).toEqual(['neighbour', 'updated'])
    expect(events).toEqual([
      `publish updated /closures/updated@${UPDATED_VERSION} after /channels/installed`,
      `publish neighbour /closures/neighbour@${NEIGHBOUR_VERSION} after /channels/updated`,
      'serve /channels/neighbour',
    ])
  })

  it('signs the migrated release after the installed one and makes it once', async () => {
    const events: string[] = []
    const made: string[] = []
    const trust = createTrust(fakeChannel(events), '/channels/installed', makers(made))
    expect(await trust.serveMigrated()).toBe(MIGRATED_VERSION)
    await trust.serveMigrated()
    expect(made).toEqual(['migrated'])
    expect(events).toEqual([
      `publish migrated /closures/migrated@${MIGRATED_VERSION} after /channels/installed`,
      'serve /channels/migrated',
      `publish migrated /closures/migrated@${MIGRATED_VERSION} after /channels/installed`,
      'serve /channels/migrated',
    ])
  })

  it('switches the log, and resets to an agreeing log and the installed release\'s channel', () => {
    const events: string[] = []
    const trust = createTrust(fakeChannel(events), '/channels/installed', makers([]))
    trust.logMode('contradict')
    trust.reset()
    expect(events).toEqual(['log contradict', 'log agree', 'serve /channels/installed'])
  })
})

describe('inventoryRows', () => {
  it('reads the rows the studio lists, with a diagnostic where one is given', () => {
    expect(inventoryRows({ entries: [
      { entryId: 'bundle:preset-cordis', moduleName: '@deepseek-ai/dsh-agent-preset', enabled: true, fiberPhase: 'active' },
      { entryId: 'x', moduleName: 'm', enabled: true, fiberPhase: null, diagnostic: 'failed to load' },
    ] })).toEqual([
      { entryId: 'bundle:preset-cordis', moduleName: '@deepseek-ai/dsh-agent-preset', enabled: true, fiberPhase: 'active' },
      { entryId: 'x', moduleName: 'm', enabled: true, fiberPhase: null, diagnostic: 'failed to load' },
    ])
  })

  it('refuses an answer without rows, or a row without its id, module, enablement or phase', () => {
    expect(() => inventoryRows({ items: [] })).toThrow('pluginInventory/list answered no entries')
    expect(() => inventoryRows({ entries: [{ entryId: 'x', moduleName: 'm', enabled: 'yes', fiberPhase: null }] })).toThrow('without its id, module, enablement or phase')
    expect(() => inventoryRows({ entries: [{ entryId: 'x', moduleName: 'm', enabled: true }] })).toThrow('without its id, module, enablement or phase')
  })
})

describe('the comment a carried edit and its neighbouring release rewrite', () => {
  it('rewrites one comment line and leaves the others as they were', () => {
    expect(rewriteComment('# one\n# two\n- id: row\n', 1, 'changed')).toBe('# one\n# changed\n- id: row\n')
  })

  it('refuses a line that is not a comment, which an edit could make do something else', () => {
    expect(() => rewriteComment('# one\n- id: row\n', 1, 'changed')).toThrow(/line 2 .* is not a comment/u)
    expect(() => rewriteComment('# one\n', 5, 'changed')).toThrow(/line 6 .* is not a comment/u)
  })
})

describe('the trust handle over the run\'s own channel', () => {
  it('names the installed release, a reachable log and the channel\'s origin', () => {
    const trust = createTrust(fakeChannel([]), '/channels/installed', makers([]))
    expect([trust.current, trust.logReachable, trust.origin, trust.root]).toEqual([INSTALLED_VERSION, true, 'http://127.0.0.1:1', RUN_ROOT_VERSION])
  })
})

describe('the trust handle over a channel folder given with --channel', () => {
  it('serves the folder for an update and after each scenario, and names its release and an unreachable log', async () => {
    const served: string[] = []
    const trust = cutTrust(directory => { served.push(directory) }, 'http://127.0.0.1:3', '/cut', '0.5.1', 4)
    expect([trust.current, trust.logReachable, trust.origin, trust.root]).toEqual(['0.5.1', false, 'http://127.0.0.1:3', 4])
    expect(await trust.serveUpdated()).toBe('0.5.1')
    trust.reset()
    expect(served).toEqual(['/cut', '/cut'])
  })

  it('refuses what only the run\'s own channel can do', async () => {
    const trust = cutTrust(() => {}, 'http://127.0.0.1:3', '/cut', '0.5.1', 4)
    expect(() => { trust.logMode('silent') }).toThrow(/has its own log/u)
    await expect(trust.serveTampered()).rejects.toThrow(/needs the run's own channel/u)
    await expect(trust.serveUnhealthy()).rejects.toThrow(/needs the run's own channel/u)
    await expect(trust.serveMigrated()).rejects.toThrow(/needs the run's own channel/u)
    await expect(trust.serveNeighbour()).rejects.toThrow(/needs the run's own channel/u)
  })
})
