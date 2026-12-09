/**
 * What a test run that signs with a channel's keys refuses before it serves, installs or signs anything. Shake's
 * `--channel` run and the installed smoke sign a snapshot with the `timestamp.pem` of `--keys`, whose timestamp names an
 * older release. Under a production root that would be a validly signed rollback, so a run takes only a channel signed
 * for one run and that run's throwaway keys, as a release cut makes them (`<run>/channel` beside `<run>/keys`). It
 * refuses:
 *
 * - a keys folder that is not beside the channel folder, links followed;
 * - a channel that serves, under `root/`, a production root or a preview root by the SHA-256 of its file's bytes, or a
 *   root that lists any key of the release root or of preview root 2 ({@link productionRoots}, {@link productionKeys},
 *   the nightly's own refusal, with preview root 1 added);
 * - a keys folder whose `timestamp.pem`, `targets.pem` or `log-entry-ecdsa.pem` is one of those keys, or whose
 *   `timestamp.pem` does not read.
 *
 * The release root is refused by its digest and its keys once the key ceremony pins it; until then the registry, preview
 * root 2's keys and both preview roots' digests are what it refuses.
 *
 * @module @delorun/release/sign/run-keys
 */

import { createHash, createPrivateKey } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { PREVIEW_ROOTS } from '@delorun/release-formats/sign/pinned-roots'
import { readEnvelope } from '@delorun/release-formats/sign/schemas'
import { productionKeys, productionRoots, refusedKeyIn, refusedRootIn, SIGNING_KEY_FILES, type RefusedKey, type RefusedRoot } from './refused-keys.ts'

/** The roots and keys a run's channel and keys are refused for. */
export interface RefusedTrust {
  /** Root file digests. */
  readonly roots: readonly RefusedRoot[]
  /** Key ids. */
  readonly keys: readonly RefusedKey[]
}

/**
 * The roots and keys a run's channel and keys are refused for: the nightly's, and every preview root by its digest.
 * @param repository - the repository root, which holds the production keys registry.
 * @returns the refused roots and keys.
 * @throws {Error} when the registry cannot be read.
 */
export function runRefusedTrust(repository: string): RefusedTrust {
  const roots = productionRoots(repository)
  const previews = PREVIEW_ROOTS.filter(preview => !roots.some(root => root.sha256 === preview.sha256)).map(preview => ({ sha256: preview.sha256, what: `preview root ${String(preview.version)}, which 0.1.0 preview launchers trust` }))
  return { roots: [...roots, ...previews], keys: productionKeys() }
}

/**
 * The refusal's ending: what a run takes instead.
 * @param who - the command, such as `shake --channel`.
 * @returns the ending.
 */
function only(who: string): string {
  return `${who} takes only a channel signed for one run and that run's throwaway keys, such as a release cut's <run>/channel and <run>/keys`
}

/**
 * Why a run must not use a channel and a keys folder.
 * @param channel - the channel folder.
 * @param keys - the keys folder.
 * @param refused - the refused roots and keys, as {@link runRefusedTrust} returns them.
 * @param who - the command, for the refusal, such as `shake --channel`.
 * @returns the refusal, or undefined when the run may start.
 */
export function runKeysRefusal(channel: string, keys: string, refused: RefusedTrust, who: string): string | undefined {
  let real: { readonly channel: string, readonly keys: string }
  try {
    real = { channel: realpathSync(channel), keys: realpathSync(keys) }
  } catch (error) {
    return `--channel or --keys does not exist (${error instanceof Error ? error.message : String(error)})`
  }
  if (dirname(real.keys) !== dirname(real.channel) || real.keys === real.channel) return `--keys ${real.keys} is not the folder beside --channel ${real.channel}; ${only(who)}`
  const directory = join(real.channel, 'root')
  const names = existsSync(directory) ? readdirSync(directory).filter(name => /^\d+\.root\.json$/u.test(name)).sort() : []
  if (names.length === 0) return `${real.channel} serves no root under root/`
  const roots: Array<{ readonly path: string, readonly sha256: string, readonly bytes: Buffer }> = names.map((name) => {
    const path = join(directory, name)
    const bytes = readFileSync(path)
    return { path, sha256: createHash('sha256').update(bytes).digest('hex'), bytes }
  })
  const root = refusedRootIn(roots, refused.roots)
  if (root !== undefined) return `${root.path} is ${root.what} (SHA-256 ${root.sha256}); ${only(who)}`
  const metadata: Array<Parameters<typeof refusedKeyIn>[0][number]> = []
  for (const file of roots) {
    try {
      metadata.push({ path: file.path, metadata: readEnvelope('root', file.bytes).signed })
    } catch (error) {
      return `${file.path} does not read as a root (${error instanceof Error ? error.message : String(error)})`
    }
  }
  const keyFiles: Array<{ readonly path: string, readonly keyid: string }> = []
  for (const file of SIGNING_KEY_FILES) {
    const path = join(real.keys, file.name)
    if (file.name !== 'timestamp.pem' && !existsSync(path)) continue
    try {
      keyFiles.push({ path, keyid: file.keyid(createPrivateKey(readFileSync(path))) })
    } catch (error) {
      return `${path} does not read as a signing key of its kind (${error instanceof Error ? error.message : String(error)})`
    }
  }
  const key = refusedKeyIn(metadata, keyFiles, refused.keys)
  if (key === undefined) return undefined
  return key.where === undefined ? `${key.path} is ${key.what} (key id ${key.keyid}); ${only(who)}` : `${key.path} lists ${key.what} (key id ${key.keyid}) in ${key.where}; ${only(who)}`
}
