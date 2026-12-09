/**
 * Which targets keys may verify a release (contract C2): the active key verifies any version, a retired key only the
 * releases up to and including its last one, and a revoked key none. Flipping the retired key's comparison would let a
 * key that was retired, perhaps because it leaked, sign a release newer than any it signed while trusted.
 */
import { generateKeyPairSync } from 'node:crypto'
import { RELEASE_SCHEMAS } from '@delorun/contract-release-manifest'
import { describe, expect, it } from 'vitest'
import { publicKeyEntry } from '@delorun/release-formats/sign/envelope'
import { readEnvelope } from '@delorun/release-formats/sign/schemas'
import { targetsKeysFor } from '@delorun/release-formats/sign/verify'

/** A new Ed25519 key's root entry and id. */
function newKey(): ReturnType<typeof publicKeyEntry> {
  return publicKeyEntry(generateKeyPairSync('ed25519').publicKey)
}

const [root, active, retired, revoked, timestamp, catalogue] = Array.from({ length: 6 }, newKey)
// Read through the package's own reader, as a root file is: an unsigned envelope is enough, since nothing here checks it.
const ROOT = readEnvelope('root', Buffer.from(JSON.stringify({ signatures: [], signed: {
  schema: RELEASE_SCHEMAS.root,
  version: 1,
  issued: '2026-01-01T00:00:00Z',
  expires: '2027-01-01T00:00:00Z',
  keys: Object.fromEntries([root, active, retired, revoked, timestamp, catalogue].map(key => [key!.keyid, key!.entry])),
  roles: {
    root: { keyids: [root!.keyid], threshold: 1 },
    targets: {
      keys: [
        { keyid: active!.keyid, status: 'active' },
        { keyid: retired!.keyid, status: 'retired', lastRelease: '0.5.0' },
        { keyid: revoked!.keyid, status: 'revoked' },
      ],
      threshold: 1,
    },
    timestamp: { keyids: [timestamp!.keyid], threshold: 1 },
    catalogue: { keyids: [catalogue!.keyid], threshold: 1 },
  },
  log: { origin: 'log.example', vkey: 'log.example+00000000+AAAA' },
  witnesses: { keys: [], threshold: 1 },
} }))).signed

/** The ids of the keys that may verify a release of `version`. */
function verifiers(version: string): string[] {
  return targetsKeysFor(ROOT, version).map(key => key.keyid)
}

describe('the targets keys that may verify a release', () => {
  it('lets a retired key verify the releases up to its last one, and never a newer one', () => {
    expect(verifiers('0.4.2').sort()).toEqual([active!.keyid, retired!.keyid].sort())
    expect(verifiers('0.5.0').sort()).toEqual([active!.keyid, retired!.keyid].sort())
    // Denial: a release newer than the retired key's last one verifies only with the active key.
    expect(verifiers('0.5.1')).toEqual([active!.keyid])
    expect(verifiers('1.0.0')).toEqual([active!.keyid])
    expect(verifiers('0.5.1-beta.1')).toEqual([active!.keyid])
  })

  it('never lets a revoked key verify a release, whatever its version', () => {
    for (const version of ['0.1.0', '0.5.0', '2.0.0']) expect(verifiers(version)).not.toContain(revoked!.keyid)
  })
})
