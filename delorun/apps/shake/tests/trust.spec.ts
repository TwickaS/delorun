/**
 * The trust handle a scenario changes the run's release log and channel through, and the plugin rows the studio lists.
 */
import { describe, expect, it } from 'vitest'
import type { LocalChannel } from '../src/fixtures/channel.ts'
import type { ClosureDirectory } from '../src/fixtures/closure.ts'
import { inventoryRows } from '../src/studio.ts'
import { createTrust, TAMPERED_VERSION } from '../src/trust.ts'

/**
 * A channel that records what it was asked.
 * @param events - what it did, in order.
 * @returns the channel.
 */
function fakeChannel(events: string[]): LocalChannel {
  let served = 'nothing'
  return {
    origin: 'http://127.0.0.1:1',
    logOrigin: 'http://127.0.0.1:2',
    launcher: '/fake/bin.js',
    async publish(name, releases, after) {
      events.push(`publish ${name} ${releases.map(release => `${release.directory}@${release.version}`).join(' ')} after ${String(after)}`)
      return `/channels/${name}`
    },
    serve(directory) {
      served = directory
      events.push(`serve ${directory}`)
    },
    serving: () => served,
    logMode(mode) { events.push(`log ${mode}`) },
  }
}

describe('the trust handle', () => {
  it('signs the tampered release after the installed one, makes it once, and serves the channel naming it', async () => {
    const events: string[] = []
    let made = 0
    const trust = createTrust(fakeChannel(events), '/channels/installed', async (): Promise<ClosureDirectory> => {
      made += 1
      return { directory: '/closures/tampered', version: TAMPERED_VERSION }
    })
    expect(await trust.serveTampered()).toBe(TAMPERED_VERSION)
    await trust.serveTampered()
    expect(made).toBe(1)
    expect(events).toEqual([
      `publish tampered /closures/tampered@${TAMPERED_VERSION} after /channels/installed`,
      'serve /channels/tampered',
      `publish tampered /closures/tampered@${TAMPERED_VERSION} after /channels/installed`,
      'serve /channels/tampered',
    ])
  })

  it('switches the log, and resets to an agreeing log and the installed release\'s channel', () => {
    const events: string[] = []
    const channel = fakeChannel(events)
    const trust = createTrust(channel, '/channels/installed', async () => ({ directory: '/unused', version: TAMPERED_VERSION }))
    trust.logMode('contradict')
    trust.reset()
    expect(events).toEqual(['log contradict', 'log agree', 'serve /channels/installed'])
    expect(channel.serving()).toBe('/channels/installed')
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
