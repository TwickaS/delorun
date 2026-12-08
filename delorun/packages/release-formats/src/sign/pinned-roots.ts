/**
 * The release roots Delorun's code pins, in one place: the release root that releases from 0.5.0 are signed under
 * (A760), and the preview roots it replaced. The launcher, the release tooling and the release channel's Worker read
 * these values from here and from nowhere else, and so do their specs.
 *
 * The release root is root 3. It begins a new chain: its own root key signs it, and no key of a preview root does, so
 * no preview root leads to it and no launcher that pins it walks back to a preview root. Its values are set by the
 * digest commit of the key ceremony (`delorun/apps/release/scripts/key-ceremony.ts`); until then they are
 * {@link ROOT_DIGEST_PLACEHOLDER}, which no root file has, so nothing verifies under the pin.
 *
 * @module @delorun/release-formats/sign/pinned-roots
 */

/** The value a pin holds before the key ceremony sets it: 64 zeros, which is the SHA-256 of no file anyone can make. */
export const ROOT_DIGEST_PLACEHOLDER = '0'.repeat(64)

/** The ids of the keys a pinned root lists, as its `keys`, `roles` and `logEntryKeys` name them. */
export interface PinnedRootKeyIds {
  /** The root role's key id: the SHA-256 of its raw Ed25519 public key. */
  readonly root: string
  /** The active targets key's id. */
  readonly targets: string
  /** The timestamp key's id. */
  readonly timestamp: string
  /** The catalogue key's id. */
  readonly catalogue: string
  /** The targets key as an Ed25519 log-entry key: the SHA-256 of its DER public key. */
  readonly logEntryEd25519: string
  /** The ECDSA P-256 log-entry key: the SHA-256 of its DER public key. */
  readonly logEntryEcdsa: string
}

/** A root the code pins by the SHA-256 of its file's exact bytes. */
export interface PinnedRoot {
  /** The root's version, which names its file `<version>.root.json`. */
  readonly version: number
  /** The SHA-256 of the root file's bytes. */
  readonly sha256: string
  /** The ids of the keys it lists. */
  readonly keyids: PinnedRootKeyIds
}

/**
 * The release root: `3.root.json`, made at the key ceremony, whose root key the owner keeps offline and whose online
 * keys the `signer` account holds. Every release from 0.5.0 is signed under it or under a later root that chains from
 * it, and the production launcher ships it as its first root.
 */
export const RELEASE_ROOT: PinnedRoot = {
  version: 3,
  sha256: ROOT_DIGEST_PLACEHOLDER,
  keyids: {
    root: ROOT_DIGEST_PLACEHOLDER,
    targets: ROOT_DIGEST_PLACEHOLDER,
    timestamp: ROOT_DIGEST_PLACEHOLDER,
    catalogue: ROOT_DIGEST_PLACEHOLDER,
    logEntryEd25519: ROOT_DIGEST_PLACEHOLDER,
    logEntryEcdsa: ROOT_DIGEST_PLACEHOLDER,
  },
}

/**
 * Whether the release root is pinned yet: false until the key ceremony's digest commit replaces the placeholder.
 * @returns whether {@link RELEASE_ROOT} names a real root file.
 */
export function releaseRootPinned(): boolean {
  return RELEASE_ROOT.sha256 !== ROOT_DIGEST_PLACEHOLDER
}

/**
 * The preview roots, retired at 0.5.0 (A760): `1.root.json` and `2.root.json`, which signed the 0.1.0 previews. A
 * launcher from 0.5.0 trusts neither, and a home whose stored root is one of them is a preview install, which installs
 * again rather than updating. The trust page publishes both digests.
 */
export const PREVIEW_ROOTS: readonly { readonly version: number, readonly sha256: string }[] = [
  { version: 1, sha256: 'e78c076567b1a2e104756409ad6f4a77c9b8caab95a3f38e857a94f82523b746' },
  { version: 2, sha256: '9a8bc63834317c6c99901ec501325de9b2bf524b116b919b4b8443766d79ed03' },
]

/**
 * The ids of every key preview root 2 lists, copied from the `keys`, `roles` and `logEntryKeys` of `2.root.json`. The
 * Ed25519 log-entry key is the targets key. The nightly refuses a root that lists one and a signing key that is one.
 */
export const PREVIEW_ROOT_KEY_IDS: PinnedRootKeyIds = {
  root: 'd8cb882168a05fe18b7139ad904de8634bcac2e8b3bebad3776b7efb008be734',
  targets: 'cd269895db6714d341b1fe23e6d290e42e141da44789d754f3729543fdc9d769',
  timestamp: 'df07a99c3eab87eb0428a3f17ac561cafc7f3bf13444a10a66885d342662a971',
  catalogue: 'cee603433150c5d96ac52e886af0e3d502a9910de3d4efb994d078ab2de5d446',
  logEntryEd25519: 'd075c73f609d8a8839fea37870614e9fecccec2b580e4df78000337eceef769f',
  logEntryEcdsa: '27932e520626819cb536992fa705d9f7a53749a5b6cbae437f6fcbae77ad6eba',
}
