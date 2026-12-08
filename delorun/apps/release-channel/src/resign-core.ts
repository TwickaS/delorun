/**
 * Timestamp re-signing (contract C2, timestamp metadata). It reads the current `timestamp.json`, verifies it under the
 * root chain stored beside it, and writes the next one: version + 1, the same channel entries, `issued` one hour
 * before now and the contract's lifetime after it. It signs only what the current timestamp already names, so a holder
 * of the timestamp key keeps a release current but forges none. The new file is the current file's signed JSON with
 * `version`, `issued` and `expires` replaced, so a field this code does not know (a later channel) survives. A
 * high-water mark in storage the publish token cannot write refuses a bucket rolled back to an older timestamp.
 *
 * The cron Worker calls {@link resignTimestamp} daily with the timestamp key as a Worker secret. No command line runs
 * it: the high-water mark is bound to that Worker alone, and a re-signing without it would skip the rollback check.
 *
 * @module @delorun/release-channel/resign-core
 */
import { createPrivateKey, type KeyObject } from 'node:crypto'
import { signEnvelope } from '@delorun/release-formats/sign/envelope'
import type { JsonValue } from '@delorun/release-formats/sign/json'
import { readEnvelope } from '@delorun/release-formats/sign/schemas'
import { RELEASE_ROOT, ROOT_DIGEST_PLACEHOLDER, type PinnedRoot } from '@delorun/release-formats/sign/pinned-roots'
import { verifyTimestamp, walkRootChain, type TrustedRoot } from '@delorun/release-formats/sign/verify'
import { resignedTimestamp } from '@delorun/release/sign/timestamp'
import { checkAgainstMark, raiseMark, type HighWaterMark, type MarkStore } from './mark.ts'
import type { ReplaceStore } from './store.ts'

/** The result of one re-signing attempt. */
export type ResignOutcome =
  | { readonly outcome: 'resigned', readonly version: number, readonly expires: string }
  /** Another writer replaced `timestamp.json` after it was read; that write stands and the next run retries. */
  | { readonly outcome: 'raced' }

/** What walking the root chain needs of a bucket: its keys and each object's bytes. */
export interface RootSource {
  /**
   * List the keys below a prefix.
   * @param prefix - the key prefix.
   * @returns every key that starts with it.
   */
  list(prefix: string): Promise<string[]>
  /**
   * Read one object.
   * @param key - the object key.
   * @returns its bytes, or `undefined` when no such key exists.
   */
  read(key: string): Promise<{ readonly bytes: Uint8Array } | undefined>
}

/**
 * Walk the root chain the bucket stores. The chain starts at the pinned release root once the bucket holds it: that
 * root begins a new chain that no earlier root's key signed (A760), so the preview roots below it are not walked.
 * Until the bucket holds it, or while the pin is the placeholder, the chain starts at the bucket's first root.
 * @param store - the bucket.
 * @param pinned - the root the chain starts at once the bucket holds its version; `RELEASE_ROOT` unless a spec supplies
 *   its own.
 * @returns the newest root, after every root in the chain verified against the one before it.
 * @throws Error when the bucket holds no root, a root disappears while it is read, the roots do not chain, or the
 *   bucket's root at the pinned version is another file than the pinned one.
 */
export async function newestRoot(store: RootSource, pinned: PinnedRoot = RELEASE_ROOT): Promise<TrustedRoot> {
  const numbered = (await store.list('root/')).map(name => /^root\/([1-9][0-9]*)\.root\.json$/u.exec(name)).filter(match => match !== null).map(match => ({ name: match[0], version: Number(match[1]) }))
  if (numbered.length === 0) throw new Error('the bucket holds no root/<n>.root.json')
  numbered.sort((a, b) => a.version - b.version)
  const anchored = pinned.sha256 !== ROOT_DIGEST_PLACEHOLDER && numbered.some(root => root.version === pinned.version)
  const walked = anchored ? numbered.filter(root => root.version >= pinned.version) : numbered
  const files = await Promise.all(walked.map(async ({ name }) => (await store.read(name))?.bytes ?? Promise.reject(new Error(`${name} disappeared while it was read`))))
  const chain = walkRootChain(files)
  if (anchored && chain[0]!.sha256 !== pinned.sha256) throw new Error(`root/${String(pinned.version)}.root.json has SHA-256 ${chain[0]!.sha256}, not the pinned release root's ${pinned.sha256}`)
  return chain.at(-1)!
}

/**
 * Re-sign the current timestamp.
 * @param request - the bucket store, the high-water mark store, the timestamp private key, the time in Unix seconds,
 *   and the pinned root the chain starts at ({@link newestRoot}; `RELEASE_ROOT` unless a spec supplies its own).
 * @returns the outcome.
 * @throws Error when no timestamp or root is stored, the roots do not chain, the current timestamp does not verify
 * under the newest root (a bad signature, a root other than the newest, or a lifetime other than the contract's), or
 * the key is not one of the root's timestamp keys, the root's timestamp threshold is above 1, or the current timestamp lies below the high-water mark (a lower
 * version, or a channel on a lower release); nothing is written in these cases.
 */
export async function resignTimestamp(request: { readonly store: ReplaceStore, readonly mark: MarkStore, readonly key: KeyObject, readonly now: number, readonly pinned?: PinnedRoot }): Promise<ResignOutcome> {
  const { store, mark, key, now } = request
  const current = await store.read('timestamp.json')
  if (current === undefined) throw new Error('the bucket holds no timestamp.json to re-sign; the first timestamp is signed with sign-timestamp.ts')
  const root = await newestRoot(store, request.pinned)
  // The re-signing writes one signature, so a higher threshold would make every file it writes fail verification.
  if (root.metadata.roles.timestamp.threshold !== 1) throw new Error(`root ${String(root.metadata.version)} requires ${String(root.metadata.roles.timestamp.threshold)} timestamp signatures; the re-signer writes one, so it refuses to sign instead of publishing a timestamp that fails verification`)
  // The current timestamp may be past its expiry after a missed run; its signature and lifetime still hold.
  const previous = verifyTimestamp(root, current.bytes, now, undefined, { allowExpired: true })
  const seen: HighWaterMark = { version: previous.version, channels: { stable: previous.channels.stable.release, beta: previous.channels.beta.release } }
  checkAgainstMark(await mark.read(), seen)
  const content = resignedTimestamp(previous, now)
  const raw = readEnvelope('timestamp', current.bytes).signedJson as { readonly [key: string]: JsonValue }
  const signed = { ...raw, version: content.version, issued: content.issued, expires: content.expires }
  const bytes = Buffer.from(`${JSON.stringify(signEnvelope({ signed, signatures: [] }, [key]), undefined, 2)}\n`)
  // Verifying the new file also proves the key is one of the root's timestamp keys.
  verifyTimestamp(root, bytes, now)
  if (!await store.putIfMatch('timestamp.json', bytes, current.etag)) return { outcome: 'raced' }
  await raiseMark(mark, { version: content.version, channels: seen.channels })
  return { outcome: 'resigned', version: content.version, expires: content.expires }
}

/**
 * Read the timestamp private key.
 * @param pem - the PKCS #8 PEM text.
 * @returns the key.
 * @throws Error when the text holds no Ed25519 private key.
 */
export function timestampKey(pem: string | undefined): KeyObject {
  if (pem === undefined || pem === '') throw new Error('the timestamp key is not set')
  const key = createPrivateKey(pem)
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('the timestamp key is not an Ed25519 key')
  return key
}
