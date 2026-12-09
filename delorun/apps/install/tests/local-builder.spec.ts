/**
 * The rule that lets a production-channel launcher install a release built and signed by `local-release.ts` (A760): a
 * 0.x or 1.x release under a root chain that holds the pinned release root, by the digest of the exact file the walk
 * verified. The preview roots it replaced pin nothing. Every root here is a throwaway one, walked as the launcher walks
 * it, except where a spec stands a chain on the published preview root's digest. The retired preview root's digest and
 * key ids are checked against the trust page and root 2's public keys, and the release root's against the trust page
 * once the key ceremony sets it.
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import type { RootMetadata, Sha256Hex, UtcTimestamp } from '@delorun/contract-release-manifest'
import { brandString } from '@deepseek-ai/dsh-brand'
import { publicKeyEntry } from '@delorun/release-formats/sign/envelope'
import { PREVIEW_ROOT_KEY_IDS, PREVIEW_ROOTS, RELEASE_ROOT, releaseRootPinned, ROOT_DIGEST_PLACEHOLDER } from '@delorun/release-formats/sign/pinned-roots'
import { walkRootChain, type TrustedRoot } from '@delorun/release-formats/sign/verify'
import { localBuilderAllowed } from '../src/local-builder.ts'
import { envelope, fixtureKeys, nextRoot, rootMetadataFor, sha256, type FixtureKeys } from './support.ts'

/** The public keys of preview root 2, as `preview-root-2-public.json` copies them from `2.root.json`, which `preview-root-2.root.json` is. */
const ROOT_2_PUBLIC = JSON.parse(readFileSync(new URL('preview-root-2-public.json', import.meta.url), 'utf8')) as {
  readonly keys: Readonly<Record<string, { readonly public: string }>>
  readonly roles: Readonly<Record<'root' | 'targets' | 'timestamp' | 'catalogue', string>>
  readonly logEntryKeys: ReadonlyArray<{ readonly keyDetails: string, readonly public: string }>
}

/** The trust page, which publishes every pinned digest and key id. */
const TRUST_PAGE = readFileSync(new URL('../../../docs/guide/safety-and-updates/trust.md', import.meta.url), 'utf8')

/** The digest of preview root 2's file, which 0.1.0 preview launchers pinned. */
const PREVIEW_ROOT_2 = PREVIEW_ROOTS.find(root => root.version === 2)!.sha256

/**
 * A root 3 the spec pins, signed only by its own root key as the key ceremony's is, and a root 4 that root 3's root
 * key signs with the same keys.
 * @returns the keys and the two root files.
 */
function pinnedChain(): { keys: FixtureKeys, three: Buffer, four: Buffer, metadata: RootMetadata } {
  const keys = fixtureKeys()
  const metadata = { ...rootMetadataFor(keys), version: 3 }
  const three = envelope(metadata, [keys.root])
  const four = nextRoot(metadata, keys, [keys.root])
  return { keys, three, four, metadata }
}

/**
 * A preview chain: a root 1 and a root 2 that root 1's root key signs, with keys of their own.
 * @returns the two root files.
 */
function previewChain(): { one: Buffer, two: Buffer } {
  const keys = fixtureKeys()
  const metadata = rootMetadataFor(keys)
  return { one: envelope(metadata, [keys.root]), two: nextRoot(metadata, keys, [keys.root]) }
}

describe('the pinned roots', () => {
  it('publish preview root 2\'s digest and key ids on the trust page', () => {
    expect(TRUST_PAGE).toContain(`| Preview root 2, SHA-256 of \`2.root.json\` | \`${PREVIEW_ROOT_2}\` |`)
    expect(TRUST_PAGE).toContain(`| Root key id | \`${PREVIEW_ROOT_KEY_IDS.root}\` |`)
    expect(TRUST_PAGE).toContain(`| Targets key id | \`${PREVIEW_ROOT_KEY_IDS.targets}\` |`)
    expect(TRUST_PAGE).toContain(`| Timestamp key id | \`${PREVIEW_ROOT_KEY_IDS.timestamp}\` |`)
    expect(TRUST_PAGE).toContain(`| Catalogue key id | \`${PREVIEW_ROOT_KEY_IDS.catalogue}\` |`)
    expect(TRUST_PAGE).toContain(`| Log-entry key (ECDSA P-256), SHA-256 of its DER public key | \`${PREVIEW_ROOT_KEY_IDS.logEntryEcdsa}\` |`)
  })

  it('name each key of preview root 2 by the digest of the public key root 2 lists, the targets key as an Ed25519 log-entry key too', () => {
    const digest = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex')
    for (const role of ['root', 'targets', 'timestamp', 'catalogue'] as const) {
      const keyid = ROOT_2_PUBLIC.roles[role]
      expect(keyid).toBe(PREVIEW_ROOT_KEY_IDS[role])
      expect(digest(Buffer.from(ROOT_2_PUBLIC.keys[keyid]!.public, 'base64'))).toBe(keyid)
    }
    const entry = (keyDetails: string): Buffer => Buffer.from(ROOT_2_PUBLIC.logEntryKeys.find(key => key.keyDetails === keyDetails)!.public, 'base64')
    expect(digest(entry('PKIX_ECDSA_P256_SHA_256'))).toBe(PREVIEW_ROOT_KEY_IDS.logEntryEcdsa)
    expect(digest(entry('PKIX_ED25519_PH'))).toBe(PREVIEW_ROOT_KEY_IDS.logEntryEd25519)
    expect(entry('PKIX_ED25519_PH').subarray(-32)).toEqual(Buffer.from(ROOT_2_PUBLIC.keys[PREVIEW_ROOT_KEY_IDS.targets]!.public, 'base64'))
  })

  it('pin a release root 3 that is none of the preview roots, and publish its values on the trust page once the key ceremony sets them', () => {
    expect(RELEASE_ROOT.version).toBe(3)
    expect(PREVIEW_ROOTS.map(root => root.sha256)).not.toContain(RELEASE_ROOT.sha256)
    expect(Object.values(RELEASE_ROOT.keyids).filter(keyid => Object.values(PREVIEW_ROOT_KEY_IDS).includes(keyid))).toEqual([])
    if (!releaseRootPinned()) {
      expect(Object.values(RELEASE_ROOT.keyids).every(keyid => keyid === ROOT_DIGEST_PLACEHOLDER)).toBe(true)
      expect(TRUST_PAGE).toContain('The release root that these releases are signed under has its values published here once the maintainer has made it.')
      return
    }
    expect(TRUST_PAGE).toContain(`| Release root 3, SHA-256 of \`3.root.json\` | \`${RELEASE_ROOT.sha256}\` |`)
    expect(TRUST_PAGE).toContain(`| Root key id | \`${RELEASE_ROOT.keyids.root}\` |`)
    expect(TRUST_PAGE).toContain(`| Targets key id | \`${RELEASE_ROOT.keyids.targets}\` |`)
    expect(TRUST_PAGE).toContain(`| Timestamp key id | \`${RELEASE_ROOT.keyids.timestamp}\` |`)
    expect(TRUST_PAGE).toContain(`| Catalogue key id | \`${RELEASE_ROOT.keyids.catalogue}\` |`)
    expect(TRUST_PAGE).toContain(`| Log-entry key (ECDSA P-256), SHA-256 of its DER public key | \`${RELEASE_ROOT.keyids.logEntryEcdsa}\` |`)
  })

  it('pin the committed release-root-3.root.json once the key ceremony sets the values: its digest, the keys it lists, and 0.5.0 allowed under it', () => {
    const file = new URL('release-root-3.root.json', import.meta.url)
    if (!releaseRootPinned()) {
      expect(existsSync(file)).toBe(false)
      return
    }
    const bytes = readFileSync(file)
    expect(sha256(bytes)).toBe(RELEASE_ROOT.sha256)
    const metadata = walkRootChain([bytes])[0]!.metadata
    expect(metadata.version).toBe(RELEASE_ROOT.version)
    expect(metadata.roles.root.keyids).toEqual([RELEASE_ROOT.keyids.root])
    expect(metadata.roles.targets.keys.map(key => key.keyid)).toEqual([RELEASE_ROOT.keyids.targets])
    expect(metadata.roles.timestamp.keyids).toEqual([RELEASE_ROOT.keyids.timestamp])
    expect(metadata.roles.catalogue.keyids).toEqual([RELEASE_ROOT.keyids.catalogue])
    expect((metadata.logEntryKeys ?? []).map(key => createHash('sha256').update(Buffer.from(key.public, 'base64')).digest('hex'))).toEqual([RELEASE_ROOT.keyids.logEntryEcdsa, RELEASE_ROOT.keyids.logEntryEd25519])
    // With the launcher's own pin, not one the spec supplies.
    expect(localBuilderAllowed('0.5.0', walkRootChain([bytes]))).toBe(true)
    expect(localBuilderAllowed('2.0.0', walkRootChain([bytes]))).toBe(false)
  })
})

describe('localBuilderAllowed', () => {
  it.each(['0.5.0', '0.5.1', '0.9.9', '1.0.0', '1.0.0-rc.1', '1.4.2'])('allows %s under the pinned root', (version) => {
    const { three } = pinnedChain()
    expect(localBuilderAllowed(version, walkRootChain([three]), [sha256(three)])).toBe(true)
  })

  it.each(['2.0.0', '2.0.0-rc.1', '1.0.0-nightly.1', '1.0.0-nightly.12', '0.1', 'v0.5.0', '', ' 0.5.0', '0.5.0\n', '0.5.0+meta', '00.5.0'])('local-builder-refuses-2x-and-nightly: refuses the version "%s" under the pinned chain', (version) => {
    const { three, four } = pinnedChain()
    expect(localBuilderAllowed(version, walkRootChain([three, four]), [sha256(three)])).toBe(false)
  })

  it('local-builder-refuses-preview-root: refuses a release under the published preview root 2 with the launcher\'s own pin', () => {
    // The published file, which 0.1.0 preview launchers ship and pin.
    const published = readFileSync(new URL('preview-root-2.root.json', import.meta.url))
    expect(sha256(published)).toBe(PREVIEW_ROOT_2)
    const chain = walkRootChain([published])
    expect(localBuilderAllowed('0.1.0-preview.4', chain)).toBe(false)
    expect(localBuilderAllowed('0.5.0', chain)).toBe(false)
  })

  it('local-builder-refuses-unpinned-chain: refuses a chain that never reaches the pinned root, a preview chain among them', () => {
    const { three } = pinnedChain()
    const { one, two } = previewChain()
    expect(localBuilderAllowed('0.5.0', walkRootChain([one, two]), [sha256(three)])).toBe(false)
    const stranger = pinnedChain().three
    expect(localBuilderAllowed('0.5.0', walkRootChain([stranger]), [sha256(three)])).toBe(false)
  })

  it('local-builder-refuses-other-root-3: refuses a root 3 that is not the pinned file, though it has the same keys and version', () => {
    const { keys, three, metadata } = pinnedChain()
    const other = envelope({ ...metadata, expires: brandString<UtcTimestamp>(new Date(Date.parse(metadata.expires) - 1000).toISOString().replace('.000Z', 'Z')) }, [keys.root])
    expect(sha256(other)).not.toBe(sha256(three))
    expect(localBuilderAllowed('0.5.0', walkRootChain([other]), [sha256(three)])).toBe(false)
  })

  it('local-builder-placeholder-pins-nothing: the placeholder digest is never a pin, whatever the chain', () => {
    const { three } = pinnedChain()
    const chain: TrustedRoot[] = walkRootChain([three]).map(root => ({ ...root, sha256: brandString<Sha256Hex>(ROOT_DIGEST_PLACEHOLDER) }))
    expect(localBuilderAllowed('0.5.0', chain, [ROOT_DIGEST_PLACEHOLDER])).toBe(false)
    if (!releaseRootPinned()) expect(localBuilderAllowed('0.5.0', chain)).toBe(false)
  })

  it('local-builder-refuses-unchained-root-4: a root 4 that root 3\'s root key did not sign never forms a chain to allow under', () => {
    const { keys, three, metadata } = pinnedChain()
    const forged = nextRoot(metadata, keys, [fixtureKeys().root])
    expect(() => walkRootChain([three, forged])).toThrow()
  })

  it('local-builder-keeps-later-root: allows a release under a root 4 that root 3\'s root key signed, also one that names a new targets key', () => {
    const { keys, three, four, metadata } = pinnedChain()
    expect(localBuilderAllowed('0.5.1', walkRootChain([three, four]), [sha256(three)])).toBe(true)
    const rotated = publicKeyEntry(fixtureKeys().targets)
    const newTargets = nextRoot(metadata, keys, [keys.root], next => ({
      ...next,
      keys: { ...next.keys, [rotated.keyid]: rotated.entry },
      roles: { ...next.roles, targets: { keys: [{ keyid: rotated.keyid, status: 'active' as const }], threshold: 1 } },
    }))
    expect(localBuilderAllowed('0.5.1', walkRootChain([three, newTargets]), [sha256(three)])).toBe(true)
  })
})
