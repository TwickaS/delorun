/**
 * The packages a release ships, read from the lockfile: the production closure of the deploy root and of each pack,
 * following workspace links without listing them, leaving out development dependencies and stopping a pack's walk at
 * its registry-fetched externals.
 */
import { describe, expect, it } from 'vitest'
import { assertShippedExceptionScopes, matchesPackExternal, shippedFromLockfile, shippedRows, type ShippedLockfile } from '../../src/closure/shipped-packages.ts'

const LOCK: ShippedLockfile = {
  importers: {
    'delorun/apps/runtime-closure': {
      dependencies: { '@delorun/cli': { version: 'link:../cli' } },
    },
    'delorun/apps/cli': {
      dependencies: { 'left-pad': { version: '1.3.0' }, 'with-peer': { version: '2.0.0(react@18.3.1)' } },
      optionalDependencies: { 'native-linux-x64': { version: '1.0.0' } },
    },
    'delorun/packages/bundle-pack': {
      dependencies: { 'left-pad': { version: '1.3.0' }, 'pack-only': { version: '4.0.0' }, 'codex-linux-x64': { version: '@openai/codex@0.9.0-linux-x64' }, '@delorun/cli': { version: 'link:../../apps/cli' } },
    },
    'delorun/apps/tools': {
      dependencies: { 'tool-only': { version: '9.9.9' } },
    },
  },
  packages: {
    'left-pad@1.3.0': {},
    'with-peer@2.0.0': {},
    'react@18.3.1': {},
    'native-linux-x64@1.0.0': { os: ['linux'], cpu: ['x64'] },
    'pack-only@4.0.0': {},
    'deep@0.1.0': {},
    '@openai/codex@0.9.0-linux-x64': { os: ['linux'] },
    'tool-only@9.9.9': {},
  },
  snapshots: {
    'left-pad@1.3.0': {},
    'with-peer@2.0.0(react@18.3.1)': { dependencies: { react: '18.3.1' } },
    'react@18.3.1': {},
    'native-linux-x64@1.0.0': {},
    'pack-only@4.0.0': { optionalDependencies: { deep: '0.1.0' } },
    'deep@0.1.0': {},
    '@openai/codex@0.9.0-linux-x64': {},
    'tool-only@9.9.9': {},
  },
}

const NAMES = new Map([
  ['delorun/apps/runtime-closure', '@delorun/runtime-closure'],
  ['delorun/apps/cli', '@delorun/cli'],
  ['delorun/packages/bundle-pack', '@delorun/bundle-pack'],
  ['delorun/apps/tools', '@delorun/tools'],
])

describe('shippedFromLockfile', () => {
  it('lists the deploy root\'s and the packs\' production closures once each, marking platform builds', () => {
    const shipped = shippedFromLockfile(LOCK, 'delorun/apps/runtime-closure', NAMES, () => ['delorun/packages/bundle-pack'], [])
    expect(shipped).toEqual([
      { name: '@openai/codex', version: '0.9.0-linux-x64', platformSpecific: true },
      { name: 'deep', version: '0.1.0', platformSpecific: false },
      { name: 'left-pad', version: '1.3.0', platformSpecific: false },
      { name: 'native-linux-x64', version: '1.0.0', platformSpecific: true },
      { name: 'pack-only', version: '4.0.0', platformSpecific: false },
      { name: 'react', version: '18.3.1', platformSpecific: false },
      { name: 'with-peer', version: '2.0.0', platformSpecific: false },
    ])
  })

  it('stops a pack\'s walk at its registry-fetched externals and leaves out packages only tooling reaches', () => {
    const shipped = shippedFromLockfile(LOCK, 'delorun/apps/runtime-closure', NAMES, () => ['delorun/packages/bundle-pack'], ['codex-*'])
    expect(shipped.map(each => each.name)).not.toContain('@openai/codex')
    expect(shipped.map(each => each.name)).not.toContain('tool-only')
  })

  it('tells the pack selection which packages the closure already carries, workspace packages included', () => {
    let carried: ReadonlySet<string> = new Set()
    shippedFromLockfile(LOCK, 'delorun/apps/runtime-closure', NAMES, names => {
      carried = names
      return []
    }, [])
    expect([...carried].sort()).toEqual(['@delorun/cli', '@delorun/runtime-closure', 'left-pad', 'native-linux-x64', 'react', 'with-peer'])
  })

  it('fails on a resolved version the lockfile has no snapshot for', () => {
    const snapshots = Object.fromEntries(Object.entries(LOCK.snapshots ?? {}).filter(([key]) => key !== 'left-pad@1.3.0'))
    expect(() => shippedFromLockfile({ ...LOCK, snapshots },'delorun/apps/runtime-closure', NAMES, () => [], [])).toThrow('left-pad to 1.3.0, which has no snapshot')
  })
})

describe('matchesPackExternal', () => {
  it('matches an exact name or a trailing-star prefix', () => {
    expect(matchesPackExternal('@anthropic-ai/claude-agent-sdk', ['@anthropic-ai/claude-agent-sdk'])).toBe(true)
    expect(matchesPackExternal('@openai/codex-linux-x64', ['@openai/codex-*'])).toBe(true)
    expect(matchesPackExternal('@openai/codex', ['@openai/codex-*'])).toBe(false)
  })
})

describe('shippedRows', () => {
  const shipped = [
    { name: 'plain', version: '1.0.0', platformSpecific: false },
    { name: 'native-darwin-arm64', version: '2.0.0', platformSpecific: true },
  ]

  it('takes a recorded platform licence before the installed manifest, so every machine gives the same row', () => {
    const installed = new Map([['plain@1.0.0', 'MIT'], ['native-darwin-arm64@2.0.0', 'Apache-2.0']])
    expect(shippedRows(shipped, { 'native-darwin-arm64@2.0.0': 'MPL-2.0' }, installed)).toEqual([
      { name: 'plain', version: '1.0.0', license: 'MIT' },
      { name: 'native-darwin-arm64', version: '2.0.0', license: 'MPL-2.0' },
    ])
  })

  it('refuses a shipped package with neither a record nor an installed manifest', () => {
    expect(() => shippedRows(shipped, {}, new Map([['plain@1.0.0', 'MIT']]))).toThrow('cannot read the licence of shipped native-darwin-arm64@2.0.0')
  })
})

describe('assertShippedExceptionScopes', () => {
  const exception = (scope: 'development' | 'shipped') => ({ package: 'khroma', version: '2.1.0', licence: 'none', scope, reason: 'Development only.' })
  const rows = [{ name: 'khroma', version: '2.1.0', license: 'none' }]

  it('refuses a development-only exception for a package a release ships', () => {
    expect(() => assertShippedExceptionScopes(rows, [exception('development')])).toThrow('a Delorun release ships khroma@2.1.0, but its exception')
  })

  it('accepts a shipped exception, and a development one for a package no release ships', () => {
    expect(() => assertShippedExceptionScopes(rows, [exception('shipped')])).not.toThrow()
    expect(() => assertShippedExceptionScopes([], [exception('development')])).not.toThrow()
  })
})
