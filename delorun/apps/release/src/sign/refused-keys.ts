/**
 * The roots and keys that sign what people install, which a channel signed for a test or a nightly must never use: the
 * release root production launchers pin (`RELEASE_ROOT` of `@delorun/release-formats/sign/pinned-roots`, once the key
 * ceremony sets it), preview root 2, which 0.1.0 preview launchers pin, each production root
 * `delorun/release/production-keys.json` lists, and every key the release root and preview root 2 list. The nightly cut
 * (`scripts/cut-nightly.ts`) and shake's `--channel` run refuse them through this module.
 *
 * A root is refused by the SHA-256 of its file's bytes, and by the key ids it lists in a role, in its `keys` and in its
 * `logEntryKeys`, so a copy written with other whitespace, and a later root that keeps any of the keys, are refused
 * too; a later root that replaces every one of them is not recognised. A signing key is refused by its key id.
 *
 * @module @delorun/release/sign/refused-keys
 */

import type { KeyObject } from 'node:crypto'
import { join } from 'node:path'
import type { RootMetadata } from '@delorun/contract-release-manifest'
import { entryKeyId } from '@delorun/release-formats/log/entry-keys'
import { publicKeyEntry } from '@delorun/release-formats/sign/envelope'
import { PREVIEW_ROOT_KEY_IDS, PREVIEW_ROOTS, RELEASE_ROOT, ROOT_DIGEST_PLACEHOLDER, type PinnedRoot, type PinnedRootKeyIds } from '@delorun/release-formats/sign/pinned-roots'
import { PRODUCTION_KEYS_PATH, readProductionKeysFile, rootKeyIds } from '../local/production-keys.ts'

/** The file a keys folder holds the ECDSA P-256 log-entry key in. */
export const LOG_ENTRY_ECDSA_KEY = 'log-entry-ecdsa.pem'

/** A root file digest that is refused, with what that root is. */
export interface RefusedRoot {
  /** The SHA-256 of the root file's bytes, lowercase hex. */
  readonly sha256: string
  /** What the root is, for the refusal. */
  readonly what: string
}

/** A key id that is refused, with what that key is. */
export interface RefusedKey {
  /** The key id: the hex SHA-256 of the raw public key. */
  readonly keyid: string
  /** What the key is, for the refusal. */
  readonly what: string
}

/** Preview root 2, the last preview root, which 0.1.0 preview launchers pin. */
const PREVIEW_ROOT_2 = PREVIEW_ROOTS.find(root => root.version === 2)!

/**
 * The refused root files: the release root production launchers pin (`RELEASE_ROOT`), once the key ceremony sets it;
 * preview root 2, which 0.1.0 preview launchers pin; and each production root `delorun/release/production-keys.json`
 * lists, the registry `local-release.ts` reads.
 * @param repository - the repository root.
 * @param release - the pinned release root; `RELEASE_ROOT` unless a spec supplies its own.
 * @returns the refused digests: the release root's first when it is set, then preview root 2's.
 * @throws {Error} when the registry cannot be read, as `readProductionKeysFile` throws.
 */
export function productionRoots(repository: string, release: PinnedRoot = RELEASE_ROOT): RefusedRoot[] {
  const production = [...readProductionKeysFile(join(repository, PRODUCTION_KEYS_PATH)).rootDigests].map(sha256 => ({ sha256, what: `a production root that ${PRODUCTION_KEYS_PATH} lists` }))
  const pinned = release.sha256 === ROOT_DIGEST_PLACEHOLDER ? [] : [{ sha256: release.sha256, what: 'the release root, which production launchers trust' }]
  return [...pinned, { sha256: PREVIEW_ROOT_2.sha256, what: 'preview root 2, which 0.1.0 preview launchers trust' }, ...production]
}

/**
 * The six keys of one pinned root, named for a refusal.
 * @param keyids - the root's key ids.
 * @param root - what the root is, such as "preview root 2".
 * @returns the refused key ids: the role keys' by their raw public keys, the log-entry keys' by their DER public keys.
 */
function rootKeys(keyids: PinnedRootKeyIds, root: string): RefusedKey[] {
  return [
    { keyid: keyids.root, what: `${root}'s root key` },
    { keyid: keyids.targets, what: `${root}'s active targets key` },
    { keyid: keyids.timestamp, what: `${root}'s timestamp key` },
    { keyid: keyids.catalogue, what: `${root}'s catalogue key` },
    { keyid: keyids.logEntryEd25519, what: `${root}'s targets key as an Ed25519 log-entry key` },
    { keyid: keyids.logEntryEcdsa, what: `${root}'s ECDSA P-256 log-entry key` },
  ]
}

/**
 * The refused keys: every key the release root lists (`RELEASE_ROOT.keyids`), once the key ceremony sets it, which
 * sign and log releases from 0.5.0, and every key preview root 2 lists (`PREVIEW_ROOT_KEY_IDS`), which signed and
 * logged the 0.1.0 previews.
 * @param release - the pinned release root; `RELEASE_ROOT` unless a spec supplies its own.
 * @returns the refused key ids, the release root's first when it is set.
 */
export function productionKeys(release: PinnedRoot = RELEASE_ROOT): RefusedKey[] {
  const pinned = release.sha256 === ROOT_DIGEST_PLACEHOLDER ? [] : rootKeys(release.keyids, 'the release root')
  return [...pinned, ...rootKeys(PREVIEW_ROOT_KEY_IDS, 'preview root 2')]
}

/** The signing key files in a keys folder whose ids are checked, each with how its id is computed. */
export const SIGNING_KEY_FILES: ReadonlyArray<{ readonly name: string, readonly required: boolean, readonly keyid: (key: KeyObject) => string }> = [
  { name: 'targets.pem', required: true, keyid: key => publicKeyEntry(key).keyid },
  { name: 'timestamp.pem', required: true, keyid: key => publicKeyEntry(key).keyid },
  { name: LOG_ENTRY_ECDSA_KEY, required: false, keyid: ecdsaKeyId },
]

/**
 * The id of the ECDSA log-entry key file's key, as a root's `logEntryKeys` names it.
 * @param key - the key the file holds.
 * @returns the SHA-256 of its DER public key.
 * @throws Error when the key is not an EC key.
 */
function ecdsaKeyId(key: KeyObject): string {
  if (key.asymmetricKeyType !== 'ec') throw new Error(`the key is ${String(key.asymmetricKeyType)}, not ECDSA`)
  return entryKeyId(key)
}

/**
 * The first root file whose digest is refused.
 * @param roots - root files, each with the SHA-256 of its bytes.
 * @param refused - the refused digests, as {@link productionRoots} returns them.
 * @returns the file and what its root is, or undefined when none is refused.
 */
export function refusedRootIn(roots: readonly { readonly path: string, readonly sha256: string }[], refused: readonly RefusedRoot[]): { readonly path: string, readonly sha256: string, readonly what: string } | undefined {
  for (const root of roots) {
    const match = refused.find(candidate => candidate.sha256 === root.sha256)
    if (match !== undefined) return { ...root, what: match.what }
  }
  return undefined
}

/** A refused key found in a root file or a keys folder. */
export interface FoundRefusedKey {
  /** The root file or key file. */
  readonly path: string
  /** The key id. */
  readonly keyid: string
  /** What the key is. */
  readonly what: string
  /** Where a root lists it, such as `roles.timestamp`; absent for a key file. */
  readonly where?: string
}

/**
 * The first refused key a root lists, in a role, in its `keys` or in its `logEntryKeys`, or a signing key is.
 * @param roots - root files, each read as root metadata without verifying it.
 * @param keys - signing key files, each with its key id.
 * @param refused - the refused key ids, as {@link productionKeys} returns them.
 * @returns the refused key and where it was found, the roots searched first, or undefined when none appears.
 */
export function refusedKeyIn(roots: readonly { readonly path: string, readonly metadata: RootMetadata }[], keys: readonly { readonly path: string, readonly keyid: string }[], refused: readonly RefusedKey[]): FoundRefusedKey | undefined {
  for (const root of roots) {
    for (const { keyid, where } of rootKeyIds(root.metadata)) {
      const match = refused.find(candidate => candidate.keyid === keyid)
      if (match !== undefined) return { path: root.path, keyid, what: match.what, where }
    }
  }
  for (const key of keys) {
    const match = refused.find(candidate => candidate.keyid === key.keyid)
    if (match !== undefined) return { path: key.path, keyid: key.keyid, what: match.what }
  }
  return undefined
}
