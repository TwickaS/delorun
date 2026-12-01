import { describe, expect, it } from 'vitest'
import { rpcBody } from '../src/studio-client.ts'
import { inventoryRows } from '../src/studio.ts'

describe('the studio\'s plugin rows', () => {
  it('reads each row\'s id, module, switch, phase and a failed row\'s diagnostic', () => {
    expect(inventoryRows({
      entries: [
        { entryId: 'a', moduleName: 'deep-view', enabled: true, fiberPhase: 'active' },
        { entryId: 'b', moduleName: 'broken', enabled: true, fiberPhase: 'failed', diagnostic: 'Cannot find module' },
        { entryId: 'c', moduleName: 'off', enabled: false, fiberPhase: null },
      ],
      managementAvailable: true,
    })).toEqual([
      { entryId: 'a', moduleName: 'deep-view', enabled: true, fiberPhase: 'active' },
      { entryId: 'b', moduleName: 'broken', enabled: true, fiberPhase: 'failed', diagnostic: 'Cannot find module' },
      { entryId: 'c', moduleName: 'off', enabled: false, fiberPhase: null },
    ])
  })

  it('refuses a value that is not an inventory, or an entry with no module name', () => {
    expect(() => inventoryRows({ items: [] })).toThrow(/answered no entries/u)
    expect(() => inventoryRows({ entries: [{ entryId: 'a' }] })).toThrow(/without its id, module, enablement or phase/u)
  })

  it('calls a method that takes no parameter with no arguments', () => {
    expect(rpcBody('pluginInventory/list', undefined, 'r1')).toEqual({ type: 'client-request', rpcId: 'r1', method: 'pluginInventory/list', payload: { args: {} } })
    expect(rpcBody('session/list', {}, 'r2', '_request')).toEqual({ type: 'client-request', rpcId: 'r2', method: 'session/list', payload: { args: { _request: {} } } })
  })
})
