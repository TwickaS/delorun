/**
 * Count the writable copy `delorun changes edit-harness` makes of a release, from a closure's signed file list
 * (`delorun-<version>-<platform>.files.json`, which `build-closure.ts` writes beside the archive): the files, directories
 * and bytes of the installation's `app/`, the build outputs the copy omits ({@link harnessCopyOmits}) by kind, and the
 * copy's entries and bytes against the limits of its scan; then whether {@link checkHarnessCopySize} admits the copy.
 *
 * `--with <package>`, which may repeat, adds a package and its dependency closure as the repository's own install holds
 * them, hoisted under `app/node_modules/<name>/` as a release's closure is, to count a release that would ship it. A
 * package the list already holds is not added again. Nothing is written; the exit code is 1 when the copy is refused.
 *
 * Run from the repository root: `node --import tsx/esm delorun/packages/changes/scripts/harness-copy-size.ts
 * <files.json> [--with <package>]...`.
 *
 * @module @delorun/changes/scripts/harness-copy-size
 */
import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { basename, dirname, join, relative, sep } from 'node:path'
import { parseArgs } from 'node:util'
import { checkHarnessCopySize, CONTENT_LIMITS, HARNESS_RECORD_SCHEMA, harnessCopyOmits, isChangesError, type SignedFile } from '../src/index.ts'

/** One file of a counted tree: its path relative to the runtime and its length. */
interface Counted {
  readonly path: string
  readonly length: number
}

/**
 * The entries and bytes of files under `app/` as the copy's scan counts them: the files, their directories, `app/` and
 * the copy itself.
 * @param files - the files.
 * @returns the counts.
 */
function countsOf(files: readonly Counted[]): { readonly files: number, readonly directories: number, readonly entries: number, readonly bytes: number } {
  const directories = new Set(['', 'app'])
  for (const { path } of files) for (let parent = dirname(path); parent !== '.'; parent = dirname(parent)) directories.add(parent)
  return { files: files.length, directories: directories.size, entries: directories.size + files.length, bytes: files.reduce((total, file) => total + file.length, 0) }
}

/**
 * The kind of an omitted file, for the report.
 * @param path - the file.
 * @returns the kind.
 */
function omittedKind(path: string): string {
  if (/\.map$/iu.test(path)) return 'source maps'
  if (/\.d\.[cm]?ts$/iu.test(path)) return 'declarations'
  return 'WebAssembly, shared libraries, executables'
}

/**
 * @param bytes - a size.
 * @returns it in MiB, one decimal.
 */
function mib(bytes: number): string {
  return `${(bytes / 2 ** 20).toFixed(1)} MiB`
}

/**
 * The directory of `node_modules` a package of the repository's install resolves its dependencies from.
 * @param root - the package's directory, its real path.
 * @param name - its name.
 * @returns the directory.
 */
function dependencyDirectory(root: string, name: string): string {
  return name.startsWith('@') ? dirname(dirname(root)) : dirname(root)
}

/**
 * A package and its dependency closure, optional ones included, as the repository's install holds them, each file
 * placed under `app/node_modules/<name>/`; a package whose `package.json` the list holds already is left out.
 * @param name - the package.
 * @param listed - the paths the list holds.
 * @returns the added files and the names of the added and the already listed packages.
 */
function installedClosure(name: string, listed: ReadonlySet<string>): { readonly files: Counted[], readonly added: string[], readonly present: string[] } {
  const files: Counted[] = []
  const added: string[] = []
  const present: string[] = []
  const seen = new Set<string>()
  const pending = [realpathSync(join(process.cwd(), 'node_modules', name))]
  for (let root = pending.pop(); root !== undefined; root = pending.pop()) {
    if (seen.has(root)) continue
    seen.add(root)
    const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { name: string, dependencies?: Record<string, string>, optionalDependencies?: Record<string, string> }
    const from = dependencyDirectory(root, manifest.name)
    for (const dependency of [...Object.keys(manifest.dependencies ?? {}), ...Object.keys(manifest.optionalDependencies ?? {})]) {
      // An optional dependency of another platform is not installed here, as a closure of this platform leaves it out.
      try {
        pending.push(realpathSync(join(from, dependency)))
      } catch {
        // Not installed: an optional dependency of another platform.
      }
    }
    const prefix = `app/node_modules/${manifest.name}`
    if (listed.has(`${prefix}/package.json`)) {
      present.push(manifest.name)
      continue
    }
    added.push(manifest.name)
    const walk = (directory: string): void => {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name)
        if (entry.isDirectory()) {
          if (entry.name !== 'node_modules') walk(path)
        } else if (entry.isFile()) {
          files.push({ path: `${prefix}/${relative(root, path).split(sep).join('/')}`, length: lstatSync(path).size })
        }
      }
    }
    walk(root)
  }
  return { files, added: added.sort(), present: present.sort() }
}

const { positionals, values } = parseArgs({ allowPositionals: true, options: { with: { type: 'string', multiple: true, default: [] } } })
const [listPath] = positionals
if (listPath === undefined || positionals.length !== 1) throw new Error('usage: harness-copy-size.ts <files.json> [--with <package>]...')
const list = JSON.parse(readFileSync(listPath, 'utf8')) as { signed: { version: string, files: ReadonlyArray<{ path: string, length: number, sha256: string, mode: string }> } }
const files: SignedFile[] = list.signed.files.map(file => ({ path: file.path, length: file.length, sha256: file.sha256, executable: file.mode === '0755' }))
const listed = new Set(files.map(file => file.path))
for (const name of values.with) {
  const closure = installedClosure(name, listed)
  // Only the lengths are counted, so an added file carries no digest.
  for (const file of closure.files) if (!listed.has(file.path)) files.push({ path: file.path, length: file.length, sha256: '', executable: false })
  for (const file of closure.files) listed.add(file.path)
  const counted = countsOf(closure.files)
  console.log(`--with ${name}: ${String(closure.added.length)} packages added (${String(counted.files)} files, ${mib(counted.bytes)}): ${closure.added.join(', ')}${closure.present.length === 0 ? '' : `; already listed: ${closure.present.join(', ')}`}`)
}

const app = files.filter(file => file.path.startsWith('app/'))
const installed = countsOf(app)
console.log(`installation app/: ${String(installed.files)} files, ${String(installed.directories)} directories, ${mib(installed.bytes)}`)
const kinds = new Map<string, Counted[]>()
for (const file of app.filter(candidate => harnessCopyOmits(candidate.path))) kinds.set(omittedKind(file.path), [...kinds.get(omittedKind(file.path)) ?? [], file])
for (const [kind, omitted] of kinds) console.log(`  omitted ${kind}: ${String(omitted.length)} files, ${mib(countsOf(omitted).bytes)}`)
const copy = countsOf(app.filter(file => !harnessCopyOmits(file.path)))
console.log(`copy: ${String(copy.files)} files, ${String(copy.entries)} entries of the scan's ${String(CONTENT_LIMITS.entries)}, ${mib(copy.bytes)} of ${mib(CONTENT_LIMITS.bytes)}`)

const { version } = list.signed
// A fresh install's copy: the record holds no approved file, so nothing is read from the home.
const home = dirname(realpathSync(listPath))
try {
  await checkHarnessCopySize(home, version, { directory: join(home, 'runtimes', version), files }, { schema: HARNESS_RECORD_SCHEMA, runtime: version, files: {} }, CONTENT_LIMITS)
  console.log(`edit-harness admits the copy of ${basename(listPath)}`)
} catch (error) {
  if (!isChangesError(error)) throw error
  console.log(`edit-harness refuses the copy of ${basename(listPath)}: ${error.detail}`)
  process.exitCode = 1
}
