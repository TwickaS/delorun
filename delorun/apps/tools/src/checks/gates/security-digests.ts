/**
 * Security-digest gate: every `security`-class entry of the divergence ledger records the SHA-256 of its file, and the
 * file at HEAD still has that digest. A change to one of those files fails until `ledger-record.ts` re-records the
 * digest, which it does only with an exit status of 3 so that the lead re-reviews the file. It also refuses a `security`
 * entry that the range removes, or makes another class, while its path still differs from the pinned upstream commit, so
 * dropping the entry does not drop the hold; removing the entry once the path no longer differs passes.
 * This is the part of the retired `boundary` check that still guards merging: it stays until the owner requires code-owner review on `main` and
 * `delorun/security-core.yml` names every file the ledger marks `security`.
 *
 * Run from anywhere inside the repository:
 * `node_modules/.bin/tsx delorun/apps/tools/src/checks/gates/security-digests.ts --base <rev>`. The range runs from the
 * merge base of `<rev>` and HEAD to HEAD. It prints one line per refusal and exits 1 on any.
 *
 * @module @delorun/tools/checks/gates/security-digests
 */
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { readManifest } from '../../check-fork-boundary.ts'
import { MANIFEST_PATH, parseManifest } from '../../fork-boundary.ts'
import { repositoryRoot, runGit } from '../../git.ts'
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

/**
 * The object id a path has at a commit.
 * @param root - the repository root.
 * @param commit - the commit.
 * @param path - the repository-relative path.
 * @returns the object id, or undefined when the commit has no such path.
 */
function objectAt(root: string, commit: string, path: string): string | undefined {
  const run = runGit(root, ['rev-parse', '--verify', '--quiet', `${commit}:${path}`])
  return run.status === 0 ? run.stdout.trim() : undefined
}

/**
 * Find the `security` entries the range removes while their files still differ from upstream. An entry counts as removed
 * when the ledger at the merge base lists its path as `security` and the ledger at HEAD does not, whether the entry is
 * gone or names another class. Its file still differs when HEAD and the pinned upstream commit hold different content
 * at the path, or only one of them holds it: deleting an upstream file is a difference, and removing a file Delorun
 * added, or restoring upstream's content, is not.
 * @param root - the repository root.
 * @param base - the range base, such as `origin/main`.
 * @returns one message per such entry; empty when the range removes none.
 * @throws Error when the base is not a commit, when the merge base holds no ledger or either ledger does not parse, or
 * when the pinned upstream commit is not in the clone, since each would let a removed entry pass unseen.
 */
export function removedSecurityEntryErrors(root: string, base: string): string[] {
  const start = runGit(root, ['merge-base', base, 'HEAD'])
  if (start.status !== 0) throw new Error(`the range base ${base} has no merge base with HEAD in this clone; fetch it`)
  const from = start.stdout.trim()
  const before = runGit(root, ['show', `${from}:${MANIFEST_PATH}`])
  if (before.status !== 0) throw new Error(`the range's merge base ${from} holds no ${MANIFEST_PATH}, so the security entries the range removes cannot be read; rebase onto ${base}`)
  const head = readManifest(root)
  if (runGit(root, ['cat-file', '-e', `${head.upstream.commit}^{commit}`]).status !== 0) {
    throw new Error(`upstream commit ${head.upstream.commit} (${head.upstream.ref}) is not in this clone; fetch ${head.upstream.repository}`)
  }
  const kept = new Set(head.patches.filter(patch => patch.class === 'security').map(patch => patch.path))
  const errors: string[] = []
  for (const patch of parseManifest(before.stdout).patches) {
    if (patch.class !== 'security' || kept.has(patch.path)) continue
    if (objectAt(root, 'HEAD', patch.path) === objectAt(root, head.upstream.commit, patch.path)) continue
    errors.push(`${patch.path}: the range removes its security entry from ${MANIFEST_PATH}, but the file still differs from upstream ${head.upstream.ref}; restore the entry, or remove the change`)
  }
  return errors
}

function main(argv: readonly string[]): number {
  const { values } = parseArgs({ args: [...argv], options: { base: { type: 'string' } }, strict: true })
  if (values.base === undefined) {
    console.error('gates:security-digests: pass --base <rev>')
    return 2
  }
  const root = repositoryRoot(process.cwd())
  let errors: string[]
  try {
    errors = [...securityDigestErrors(root), ...removedSecurityEntryErrors(root, values.base)]
  } catch (error) {
    console.error(`gates:security-digests: ${error instanceof Error ? error.message : String(error)}`)
    return 1
  }
  for (const error of errors) console.error(`gates:security-digests: ${error}`)
  if (errors.length === 0) console.log('gates:security-digests: every security ledger file matches its recorded digest')
  return errors.length === 0 ? 0 : 1
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2))
}
