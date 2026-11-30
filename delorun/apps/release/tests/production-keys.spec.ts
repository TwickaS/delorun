import { createHash, createPublicKey, generateKeyPairSync, type KeyObject } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { RELEASE_SCHEMAS, type RootMetadata, type UtcTimestamp } from '@delorun/contract-release-manifest'
import { brandString } from '@deepseek-ai/dsh-brand'
import { publicKeyEntry } from '@delorun/release-formats/sign/envelope'
import { PRODUCTION_KEYS_PATH, readProductionKeys, rootKeyIds } from '../src/local/production-keys.ts'

const REPO = join(import.meta.dirname, '..', '..', '..', '..')

describe('the committed production-keys registry', () => {
  it('reads with the release tool as an empty registry', () => {
    const keys = readProductionKeys(readFileSync(join(REPO, PRODUCTION_KEYS_PATH)))
    expect(keys.rootDigests.size).toBe(0)
    expect(keys.keyids.size).toBe(0)
  })
})

describe('the key ids a root lists', () => {
  it('names a log-entry key by its DER id, and an Ed25519 one also by the id the roles give its raw key', () => {
    const ed25519 = generateKeyPairSync('ed25519').privateKey
    const ecdsa = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey
    const der = (key: KeyObject): Buffer => createPublicKey(key).export({ format: 'der', type: 'spki' })
    const role = publicKeyEntry(ed25519)
    const root: RootMetadata = {
      schema: RELEASE_SCHEMAS.root,
      version: 1,
      issued: brandString<UtcTimestamp>('2026-11-01T00:00:00Z'),
      expires: brandString<UtcTimestamp>('2027-10-01T00:00:00Z'),
      keys: { [role.keyid]: role.entry },
      roles: { root: { keyids: [role.keyid], threshold: 1 }, targets: { keys: [{ keyid: role.keyid, status: 'active' }], threshold: 1 }, timestamp: { keyids: [role.keyid], threshold: 1 }, catalogue: { keyids: [role.keyid], threshold: 1 } },
      log: { origin: 'log.example.test/fixture', vkey: 'log.example.test/fixture+00000000+AQ==' },
      witnesses: { keys: [{ name: 'witness.example.test', vkey: 'witness.example.test+00000000+BA==' }], threshold: 1 },
      logEntryKeys: [ed25519, ecdsa].map((key, index) => ({ keyDetails: index === 0 ? 'PKIX_ED25519_PH' : 'PKIX_ECDSA_P256_SHA_256', public: der(key).toString('base64'), status: 'active' as const })),
    }
    const digest = (key: KeyObject): string => createHash('sha256').update(der(key)).digest('hex')
    expect(rootKeyIds(root).filter(({ where }) => where.startsWith('logEntryKeys'))).toEqual([
      { keyid: digest(ed25519), where: 'logEntryKeys[0]' },
      { keyid: role.keyid, where: 'logEntryKeys[0]' },
      { keyid: digest(ecdsa), where: 'logEntryKeys[1]' },
    ])
  })
})
