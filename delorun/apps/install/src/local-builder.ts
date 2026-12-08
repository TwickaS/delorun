/**
 * The one rule that lets a production-channel launcher install a release the maintainer built and signed with
 * `local-release.ts`, which no second builder rebuilt.
 *
 * From 0.5.0 every release is signed under the release root (A760, `RELEASE_ROOT` of
 * `@delorun/release-formats/sign/pinned-roots`), whose root key the owner keeps offline and whose online keys the
 * `signer` account holds; the release is built and signed there with no independent rebuild. The launcher pins that
 * root by the digest of its file, and accepts it and every later root that chains from it under the rotation rules: each
 * later root verified under its predecessor's root threshold, so the owner's offline root key decides every one of them,
 * including one that replaces the targets key. A 2.x release, and a chain without the pinned root (a preview root's
 * chain among them), have no such allowance.
 *
 * @module @delorun/install/local-builder
 */
import semver from 'semver'
import { RELEASE_ROOT, ROOT_DIGEST_PLACEHOLDER } from '@delorun/release-formats/sign/pinned-roots'
import type { TrustedRoot } from '@delorun/release-formats/sign/verify'

/** The highest major version a locally built release may have: 0.x and 1.x install, 2.x does not. */
export const LOCAL_BUILDER_MAX_MAJOR = 1

/** The first prerelease identifier of a nightly (`1.0.0-nightly.<n>`), which the production channel never installs. */
const NIGHTLY_IDENTIFIER = 'nightly'

/**
 * Whether a release whose manifest names the local release builder may install from the production channel.
 *
 * Contract: true only when both of these hold, and nothing else (signature, digest, threshold, log, freshness and path
 * checks) is relaxed by it, because the caller has already verified those.
 * - The release version is a semantic version written exactly as `semver` normalises it, with major 0 or 1 and not a
 *   nightly, so `2.0.0`, `1.0.0-nightly.3` and anything that does not parse are refused. A nightly has its own root and
 *   launcher (`cut-nightly.ts`), and the production channel never installs one, whatever root signed it.
 * - The chain holds the pinned root: a root whose file digest, of the exact bytes the launcher walked, is one of
 *   `pinnedRoots`. A root of the same version with another digest, a root fetched from a channel that the walk did not
 *   reach from the launcher's own roots, a root version alone, and the placeholder digest pin nothing.
 * @param version - the release's version from its signed manifest.
 * @param chain - the root chain that verified the release, oldest first, as `walkRootChain` returned it for the bytes
 *   the launcher walked from its shipped roots: each root after the first verified under its predecessor's root
 *   threshold and its own. Its last root verified the release.
 * @param pinnedRoots - the file digests accepted as the pinned root; `RELEASE_ROOT.sha256` unless a spec supplies its
 *   own root.
 * @returns whether the local builder is allowed for this release under this chain.
 */
export function localBuilderAllowed(version: string, chain: readonly TrustedRoot[], pinnedRoots: readonly string[] = [RELEASE_ROOT.sha256]): boolean {
  const parsed = semver.parse(version)
  if (parsed === null || parsed.version !== version || parsed.major > LOCAL_BUILDER_MAX_MAJOR || parsed.prerelease[0] === NIGHTLY_IDENTIFIER) return false
  const pinned = pinnedRoots.filter(digest => digest !== ROOT_DIGEST_PLACEHOLDER)
  return chain.some(root => pinned.includes(root.sha256))
}
