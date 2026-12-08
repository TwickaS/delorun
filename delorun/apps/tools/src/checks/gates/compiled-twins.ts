/**
 * Compiled-twin gate: no tracked file in a tree Delorun owns is compiled output beside its TypeScript source, such as
 * `x.js` or `x.d.ts` next to `x.ts`. Build output belongs in `lib/` or `dist/`, which git ignores; a committed twin can
 * shadow the source it was built from. The fork-owned trees are the ledger's `forkOwned` paths. The rule was part of the
 * retired `boundary` check.
 *
 * Run from anywhere inside the repository:
 * `node_modules/.bin/tsx delorun/apps/tools/src/checks/gates/compiled-twins.ts`. It prints one line per refusal and exits
 * 1 on any.
 *
 * @module @delorun/tools/checks/gates/compiled-twins
 */
import { pathToFileURL } from 'node:url'
import { readManifest } from '../../check-fork-boundary.ts'
import { compiledTwinSource, isForkOwned } from '../../fork-boundary.ts'
import { git, repositoryRoot } from '../../git.ts'

/**
 * Find the compiled twins among a repository's tracked files.
 * @param root - the repository root.
 * @returns one message per tracked fork-owned file that is compiled output beside a tracked source; empty when none is.
 * @throws Error when the ledger is missing or does not parse.
 */
export function compiledTwinErrors(root: string): string[] {
  const { forkOwned } = readManifest(root)
  const files = new Set(git(root, ['ls-files', '--cached', '-z']).split('\0').filter(path => path !== ''))
  const errors: string[] = []
  for (const path of [...files].sort()) {
    if (!isForkOwned(path, forkOwned)) continue
    const source = compiledTwinSource(path, files)
    if (source !== undefined) errors.push(`${path}: compiled output beside ${source}; delete it and keep build output out of source trees`)
  }
  return errors
}

function main(): number {
  const root = repositoryRoot(process.cwd())
  let errors: string[]
  try {
    errors = compiledTwinErrors(root)
  } catch (error) {
    console.error(`gates:compiled-twins: ${error instanceof Error ? error.message : String(error)}`)
    return 1
  }
  for (const error of errors) console.error(`gates:compiled-twins: ${error}`)
  if (errors.length === 0) console.log('gates:compiled-twins: no compiled output beside a source in the fork-owned trees')
  return errors.length === 0 ? 0 : 1
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main()
}
