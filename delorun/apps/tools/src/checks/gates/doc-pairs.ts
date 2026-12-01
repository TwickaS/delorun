/**
 * Bilingual pairs the range finished: a documentation pair whose English and Chinese pages both changed since the range
 * base must have its section record (`<name>.i18n.yaml`) re-recorded. `gates:docs` reports a stale record without
 * failing, since English is written first and the Chinese follows in one translation pass; once a branch has changed
 * both sides, the translation is done and only the record is left, so this gate fails until it is written. Run from
 * anywhere inside the repository: `node_modules/.bin/tsx delorun/apps/tools/src/checks/gates/doc-pairs.ts --base <rev>`.
 *
 * @module @delorun/tools/checks/gates/doc-pairs
 */
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { git, repositoryRoot } from '../../git.ts'

/** The upstream script that checks and records the pairs. */
const PAIRING_SCRIPT = 'scripts/verify-translation-pairing.ts'

/** The exit status of {@link PAIRING_SCRIPT} for a pair whose record is stale or incomplete. */
const OUT_OF_SYNC = 1

/** The exit status of {@link PAIRING_SCRIPT} for a path that is not an in-scope pair, which this gate leaves alone. */
const NOT_A_PAIR = 2

/**
 * The English page of each pair whose English page and Chinese counterpart are both among the changed paths.
 * @param changed - repository-relative paths.
 * @returns the English pages, sorted.
 */
export function bothSidesChanged(changed: readonly string[]): string[] {
  const paths = new Set(changed)
  return [...paths].filter(path => path.endsWith('.md') && !path.endsWith('.zh.md') && paths.has(path.replace(/\.md$/u, '.zh.md'))).sort()
}

/**
 * The paths that differ between the commit where HEAD left the range base and the working tree, untracked files
 * included, so a pair written but not yet committed counts too.
 * @param root - the repository root.
 * @param base - the range base.
 * @returns repository-relative paths.
 */
export function changedSinceBase(root: string, base: string): string[] {
  const forkPoint = git(root, ['merge-base', base, 'HEAD']).trim()
  // NUL-separated, since git quotes a path with non-ASCII characters in its line output.
  const paths = [
    ...git(root, ['diff', '--name-only', '-z', '--no-renames', forkPoint]).split('\0'),
    ...git(root, ['ls-files', '-z', '--others', '--exclude-standard']).split('\0'),
  ]
  return paths.filter(path => path !== '')
}

/**
 * One line per pair whose two sides both changed since the range base and which the pairing script refuses: most often
 * for a stale record, which `--write` re-records, otherwise for what the script's own lines name.
 * @param sources - the English pages of those pairs.
 * @param check - runs the pairing script on one pair and returns its exit status.
 * @param base - the range base, for the message.
 * @returns the lines; empty when every such record is current.
 */
export function stalePairErrors(sources: readonly string[], check: (source: string) => number, base: string): string[] {
  return sources.filter((source) => {
    const status = check(source)
    return status !== 0 && status !== NOT_A_PAIR
  }).map(source => `${source}: its English and Chinese pages both changed since ${base}, but the pair fails the pairing check above, most often because its record ${source.replace(/\.md$/u, '.i18n.yaml')} is out of date; fix anything else the lines above name, then run node_modules/.bin/tsx ${PAIRING_SCRIPT} --write ${source}`)
}

function main(argv: readonly string[]): number {
  const { values } = parseArgs({ args: [...argv], options: { base: { type: 'string' } }, strict: true })
  if (values.base === undefined) {
    console.error('gates:doc-pairs: pass --base <rev>')
    return 2
  }
  const root = repositoryRoot(process.cwd())
  const tsx = join(root, 'node_modules/.bin/tsx')
  const sources = bothSidesChanged(changedSinceBase(root, values.base))
  const errors = stalePairErrors(sources, (source) => {
    // The script prints which sections changed; its own lines say what to bring along before re-recording.
    const status = spawnSync(tsx, [PAIRING_SCRIPT, source], { cwd: root, stdio: 'inherit' }).status ?? OUT_OF_SYNC
    return status
  }, values.base)
  for (const error of errors) console.error(`gates:doc-pairs: ${error}`)
  if (errors.length === 0) console.log(`gates:doc-pairs: ${String(sources.length)} pair(s) changed on both sides since ${values.base}, and each record is current`)
  return errors.length === 0 ? 0 : 1
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2))
}
