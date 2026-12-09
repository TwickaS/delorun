/**
 * What `--channel` refuses before anything is served, installed or signed: a keys folder not beside the channel, a
 * production or preview root, and a production signing key, as `@delorun/release/sign/run-keys` refuses them for every
 * run that signs with a channel's keys. Shake is test code that runs installed releases, npm and a browser, and with
 * `--channel` it signs a snapshot whose timestamp names an older release.
 *
 * @module cut-guard
 */

import { runKeysRefusal, runRefusedTrust, type RefusedTrust } from '@delorun/release/sign/run-keys'

export type { RefusedTrust } from '@delorun/release/sign/run-keys'

/**
 * The roots and keys a `--channel` run refuses: the nightly's, and every preview root by its digest.
 * @param repository - the repository root, which holds the production keys registry.
 * @returns the refused roots and keys.
 * @throws {Error} when the registry cannot be read.
 */
export function cutRefusedTrust(repository: string): RefusedTrust {
  return runRefusedTrust(repository)
}

/**
 * Why a `--channel` run must not start.
 * @param channel - the channel folder.
 * @param keys - the keys folder.
 * @param refused - the refused roots and keys, as {@link cutRefusedTrust} returns them.
 * @returns the refusal, or undefined when the run may start.
 */
export function cutChannelRefusal(channel: string, keys: string, refused: RefusedTrust): string | undefined {
  return runKeysRefusal(channel, keys, refused, 'shake --channel')
}
