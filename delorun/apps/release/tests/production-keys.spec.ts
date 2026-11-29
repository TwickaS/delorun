import { createHash, generateKeyPairSync } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { publicKeyEntry } from '@delorun/release-formats/sign/envelope'
import { PRODUCTION_KEYS_PATH, readProductionKeys, rootKeyIds } from '../src/local/production-keys.ts'
import { listedEntryKey, rootFile, throwawayKeys } from './sign/fixture.ts'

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
    const keys = throwawayKeys()
    const ecdsa = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey
    const listed = [listedEntryKey('PKIX_ED25519_PH', keys.root), listedEntryKey('PKIX_ECDSA_P256_SHA_256', ecdsa)]
    const ids = rootKeyIds(rootFile(keys, { logEntryKeys: listed }).metadata).filter(({ where }) => where.startsWith('logEntryKeys'))
    const der = (index: number): string => createHash('sha256').update(Buffer.from(listed[index]!.public, 'base64')).digest('hex')
    expect(ids).toEqual([
      { keyid: der(0), where: 'logEntryKeys[0]' },
      { keyid: publicKeyEntry(keys.root).keyid, where: 'logEntryKeys[0]' },
      { keyid: der(1), where: 'logEntryKeys[1]' },
    ])
  })
})
