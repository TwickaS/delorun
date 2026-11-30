/**
 * Security-digest gate: every `security`-class entry of the divergence ledger records the SHA-256 of its file, and the
 * file at HEAD still has that digest. A change to one of those files fails until `ledger-record.ts` re-records the
 * digest, which it does only with an exit status of 3 so that the lead re-reviews the file. This is the part of the
 * retired `boundary` check that still guards merging: it stays until the owner requires code-owner review on `main` and
 * `delorun/security-core.yml` names every file the ledger marks `security`.
 *
 * Run from anywhere inside the repository:
 * `node_modules/.bin/tsx delorun/apps/tools/src/checks/gates/security-digests.ts`. It prints one line per refusal and
 * exits 1 on any.
 *
 * @module @delorun/tools/checks/gates/security-digests
 */
import { pathToFileURL } from 'node:url'
import { readManifest } from '../../check-fork-boundary.ts'
import { MANIFEST_PATH } from '../../fork-boundary.ts'
import { repositoryRoot } from '../../git.ts'
import { commitDigests, digestErrors, securityPaths } from '../../ledger-digests.ts'

/** What a refusal asks for: the digest is re-recorded only after the lead reviews the changed file. */
const REMEDY = 'the lead re-reviews the file, then `ledger-record.ts` re-records its digest'

/**
 * Check every `security` entry of a repository's ledger against its file at HEAD.
 * @param root - the repository root.
 * @returns one message per entry with no digest, per digest that differs from its file, and per entry whose file is
 * gone; empty when every security file is the one the lead reviewed.
 * @throws Error when the ledger is missing or does not parse.
 */
export function securityDigestErrors(root: string): string[] {
  const manifest = readManifest(root)
  const unrecorded = manifest.patches
    .filter(patch => patch.class === 'security' && patch.sha256 === undefined)
    .map(patch => `${patch.path}: the security entry in ${MANIFEST_PATH} records no sha256; ${REMEDY}`)
  const changed = digestErrors(manifest, commitDigests(root, 'HEAD', securityPaths(manifest))).map(error => `${error}; ${REMEDY}`)
  return [...unrecorded, ...changed]
}

function main(): number {
  const root = repositoryRoot(process.cwd())
  let errors: string[]
  try {
    errors = securityDigestErrors(root)
  } catch (error) {
    console.error(`gates:security-digests: ${error instanceof Error ? error.message : String(error)}`)
    return 1
  }
  for (const error of errors) console.error(`gates:security-digests: ${error}`)
  if (errors.length === 0) console.log('gates:security-digests: every security ledger file matches its recorded digest')
  return errors.length === 0 ? 0 : 1
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main()
}
