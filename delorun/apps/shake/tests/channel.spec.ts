/**
 * The run's root, which every scenario's install and update verify under: shaped as release root 3.
 */
import { generateKeyPairSync } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { walkRootChain } from '@delorun/release-formats/sign/verify'
import { trust } from '@delorun/release/tests/local/support'
import { rootFile, throwawayKeys } from '@delorun/release/tests/sign/fixture'
import { channelReleases, RUN_ROOT_VERSION, runRoot } from '../src/fixtures/channel.ts'

describe('the run\'s root', () => {
  it('is a version 3 root signed by its own root key alone, so it starts a chain and follows none', () => {
    const trusted = trust()
    const bytes = runRoot(trusted, generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey)
    const [root] = walkRootChain([bytes])
    expect(RUN_ROOT_VERSION).toBe(3)
    expect(root!.metadata.version).toBe(3)
    // A root 2 of other keys, such as a preview root, does not adopt it: no key of root 2 signed it.
    const previous = rootFile(throwawayKeys(), { version: 2 }).bytes
    expect(walkRootChain([previous])[0]!.metadata.version).toBe(2)
    expect(() => walkRootChain([previous, bytes])).toThrow()
  })

  it('lists the ECDSA P-256 log-entry key first and the targets key second, with the stand-in log and witness', () => {
    const trusted = trust()
    const [root] = walkRootChain([runRoot(trusted, generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey)])
    expect(root!.metadata.logEntryKeys?.map(key => [key.keyDetails, key.status])).toEqual([['PKIX_ECDSA_P256_SHA_256', 'active'], ['PKIX_ED25519_PH', 'active']])
    expect(root!.metadata.log).toEqual({ origin: trusted.log.origin, vkey: trusted.log.vkey })
    expect(root!.metadata.witnesses.keys.map(key => key.name)).toEqual([trusted.witness.name])
  })
})

describe('a channel folder\'s releases', () => {
  it('are its release folders, oldest first, numbers compared as numbers', () => {
    const channel = mkdtempSync(join(tmpdir(), 'shake-channel-'))
    try {
      for (const version of ['0.5.10', '0.5.1', '0.5.2']) mkdirSync(join(channel, 'releases', 'download', `v${version}`), { recursive: true })
      mkdirSync(join(channel, 'releases', 'download', 'notes'))
      expect(channelReleases(channel)).toEqual(['0.5.1', '0.5.2', '0.5.10'])
    } finally {
      rmSync(channel, { recursive: true, force: true })
    }
  })
})
