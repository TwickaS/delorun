/**
 * The security-core list and the code-owners file made from it. `delorun/security-core.yml` names the paths of the
 * security core and the other paths only the owner merges; this module reads it, renders `.github/CODEOWNERS` from it
 * and checks the two against the repository. Run from anywhere inside the repository:
 *
 * - `node_modules/.bin/tsx delorun/apps/tools/src/security-core.ts` writes `.github/CODEOWNERS`.
 * - `node_modules/.bin/tsx delorun/apps/tools/src/security-core.ts --check` prints one line per problem and exits 1
 *   on a problem. It is the `gates:security-core` gate.
 *
 * The rules `--check` holds:
 *
 * 1. The list has an `owner`, a `security-core` list and an `owner-merge` list, and nothing else. Each entry has a
 *    name on one line and at least one path, no name repeats within a list, and no path repeats anywhere.
 * 2. A path is relative to the repository root and takes one of three forms: a directory, ending in `/`; a file; or a
 *    pattern with `*` (any characters but `/`) or a whole `**` segment (any directories). A pattern whose first
 *    segment is `**` matches at any depth; every other path is anchored at the root.
 * 3. Every path exists: a directory holds a file, a file is there, and a pattern matches a file. The files are those
 *    in git's index that are still in the working tree, so neither ignored build output nor a file that the next
 *    commit leaves out proves anything. A new path is staged before it is checked.
 * 4. `.github/CODEOWNERS` is exactly what the list renders: one line per path, each owned by the list's owner, and no
 *    catch-all line, so a path the list does not name is held for nobody.
 * 5. Every spec the security fundamentals page names as proof is covered by a path of one of the two lists, so a
 *    change to a proof is held as a change to the code it proves is. A page whose table does not read, or that names
 *    no proof, fails: the rule never passes by checking nothing.
 *
 * @module @delorun/tools/security-core
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { load } from 'js-yaml'
import { z } from 'zod'
import { FUNDAMENTALS_PAGE, parseTable } from './checks/gates/fundamentals.ts'
import { git, repositoryRoot } from './git.ts'

/** The list, relative to the repository root. */
export const SECURITY_CORE_LIST = 'delorun/security-core.yml'

/** The code-owners file GitHub reads, relative to the repository root. */
export const CODEOWNERS_FILE = '.github/CODEOWNERS'

/** This module, relative to the repository root, as the generated file and the messages name it. */
export const SECURITY_CORE_TOOL = 'delorun/apps/tools/src/security-core.ts'

/** The gate's id in the check runner. */
export const SECURITY_CORE_GATE_ID = 'gates:security-core'

/** The list's two lists, by their keys in the file. */
export const LIST_KEYS = ['security-core', 'owner-merge'] as const

/** One of {@link LIST_KEYS}. */
export type ListKey = (typeof LIST_KEYS)[number]

/** One named entry of a list: the name a person is asked by, and the paths it covers. */
export interface PathEntry {
  /** The entry's name, such as `The sandbox`. */
  readonly name: string
  /** The entry's paths, in the forms of rule 2. */
  readonly paths: readonly string[]
}

/** The list as the file states it. */
export interface SecurityCoreList {
  /** The GitHub account, as `@login`, or team, as `@organisation/team`, that owns every path. */
  readonly owner: string
  /** The security core: a change to one of these paths asks again by name, and its pull request is the owner's to merge. */
  readonly securityCore: readonly PathEntry[]
  /** The other paths only the owner merges. */
  readonly ownerMerge: readonly PathEntry[]
}

/** A list read from text, with the problems found in it. */
export interface ParsedList {
  /** The list, or undefined when the text does not have the list's shape. */
  readonly list: SecurityCoreList | undefined
  /** One message per problem; empty when the list holds rules 1 and 2. */
  readonly errors: readonly string[]
}

/** The entries of a list that cover one path. */
export interface Holders {
  /** The names of the security-core entries that cover the path. */
  readonly securityCore: readonly string[]
  /** The names of the owner-merge entries that cover the path. */
  readonly ownerMerge: readonly string[]
}

/** A name is one line of visible text: it is written into a comment line of the code-owners file. */
const NAME = /^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]*[^\p{Cc}\p{Cf}\p{Z}][^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]*$/u

const ENTRY = z.strictObject({
  name: z.string().regex(NAME, 'a name is one line of text, with no control character'),
  paths: z.array(z.string()).min(1),
})

const LIST = z.strictObject({
  'owner': z.string().regex(/^@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)?$/, 'the owner is a GitHub account as @login or a team as @organisation/team'),
  'security-core': z.array(ENTRY).min(1),
  'owner-merge': z.array(ENTRY).min(1),
})

/**
 * Why a path is not in one of the forms of rule 2.
 * @param path - the path as the list states it.
 * @returns the reason, or undefined when the path is well formed.
 */
export function pathError(path: string): string | undefined {
  if (path === '') return 'the path is empty'
  if (/[^A-Za-z0-9._@+*/-]/.test(path)) return 'a path holds only letters, digits, and the characters . _ @ + - / *'
  if (path.startsWith('/')) return 'a path is relative to the repository root and does not start with /'
  const directory = path.endsWith('/')
  const segments = (directory ? path.slice(0, -1) : path).split('/')
  if (segments.includes('')) return 'a path has no empty segment'
  if (segments.includes('.') || segments.includes('..')) return 'a path has no . or .. segment'
  if (segments.some((segment) => segment.includes('**') && segment !== '**')) return '** stands alone as a whole segment'
  if (!/[^*/]/.test(path)) return 'a pattern names at least one literal character, so no path covers every file'
  if (directory && path.includes('*')) return 'a pattern does not end in /; end it in /** to cover a directory'
  return undefined
}

/**
 * Read the list from its text and check rules 1 and 2.
 * @param text - the text of `delorun/security-core.yml`.
 * @returns the list and its problems.
 */
export function parseList(text: string): ParsedList {
  let document: unknown
  try {
    document = load(text)
  }
  catch (error) {
    return { list: undefined, errors: [`${SECURITY_CORE_LIST}: not YAML: ${String(error).split('\n', 1).join('')}`] }
  }
  const parsed = LIST.safeParse(document)
  if (!parsed.success) {
    return { list: undefined, errors: parsed.error.issues.map((issue) => `${SECURITY_CORE_LIST}: ${issue.path.length === 0 ? 'the document' : issue.path.join('.')}: ${issue.message}`) }
  }
  const list: SecurityCoreList = { owner: parsed.data.owner, securityCore: parsed.data['security-core'], ownerMerge: parsed.data['owner-merge'] }
  const errors: string[] = []
  const seenPaths = new Map<string, string>()
  for (const key of LIST_KEYS) {
    const seenNames = new Set<string>()
    for (const entry of entriesOf(list, key)) {
      const where = `${SECURITY_CORE_LIST}: ${key}: ${entry.name}`
      if (seenNames.has(entry.name)) errors.push(`${where}: the name repeats`)
      seenNames.add(entry.name)
      for (const path of entry.paths) {
        const reason = pathError(path)
        if (reason !== undefined) errors.push(`${where}: "${path}": ${reason}`)
        const first = seenPaths.get(path)
        if (first !== undefined) errors.push(`${where}: ${path} is already listed under ${first}`)
        else seenPaths.set(path, `${key}: ${entry.name}`)
      }
    }
  }
  return { list, errors }
}

/**
 * The entries of one of the two lists.
 * @param list - the list.
 * @param key - which of its lists.
 * @returns the entries, in file order.
 */
export function entriesOf(list: SecurityCoreList, key: ListKey): readonly PathEntry[] {
  return key === 'security-core' ? list.securityCore : list.ownerMerge
}

/**
 * A path of the list as a code-owners pattern: a pattern whose first segment is `**` is kept, and every other path
 * is anchored at the repository root with a leading `/`.
 * @param path - a well-formed path of the list.
 * @returns the pattern GitHub reads.
 */
export function codeownersPattern(path: string): string {
  return path.startsWith('**/') ? path : `/${path}`
}

/**
 * The regular expression that matches the files a path of the list covers, by the rules GitHub applies to the
 * pattern {@link codeownersPattern} gives: a directory covers every file beneath it, `*` stays inside one segment,
 * `**` spans directories, and a trailing `/**` covers everything beneath. A path without a trailing slash covers the
 * file it names and, read by gitignore rules as GitHub reads it, every file beneath a directory of that name (#181):
 * `/CHARTER.md` covers `CHARTER.md/x`, and a pattern that ends in a name after `**` covers the files beneath that name.
 * @param path - a well-formed path of the list.
 * @returns the expression, anchored at both ends, over repository-relative file paths.
 */
export function pathMatcher(path: string): RegExp {
  const { source, beneath } = matcherSource(path)
  return new RegExp(`${source}${beneath ? '' : '(?:/.+)?'}$`)
}

/**
 * The regular expression that matches the files a path of the list names as written: a path without a trailing slash
 * matches only a file, never one beneath a directory of that name. Rule 3 reads paths with it, so a directory written
 * without its `/` fails as "not a file" though GitHub would hold it.
 * @param path - a well-formed path of the list.
 * @returns the expression, anchored at both ends, over repository-relative file paths.
 */
export function existingPathMatcher(path: string): RegExp {
  return new RegExp(`${matcherSource(path).source}$`)
}

/**
 * @param path - a well-formed path of the list.
 * @returns the expression's source without its end, and whether it already covers everything beneath: a directory
 * or a trailing `/**`.
 */
function matcherSource(path: string): { readonly source: string, readonly beneath: boolean } {
  const directory = path.endsWith('/')
  const segments = (directory ? path.slice(0, -1) : path).split('/')
  let source = '^'
  for (const [index, segment] of segments.entries()) {
    const last = index === segments.length - 1
    if (segment === '**') {
      source += last ? '.+' : '(?:[^/]+/)*'
      continue
    }
    source += segment.split('*').map((literal) => literal.replace(/[.+]/g, '\\$&')).join('[^/]*')
    if (!last) source += '/'
  }
  if (directory) source += '/.+'
  return { source, beneath: directory || segments.at(-1) === '**' }
}

/**
 * Whether a path of the list covers a file.
 * @param path - a well-formed path of the list.
 * @param file - a repository-relative file path.
 * @returns true when the path's code-owners pattern matches the file.
 */
export function covers(path: string, file: string): boolean {
  return pathMatcher(path).test(file)
}

/**
 * The entries that cover a file: what a change to it is, to the product and to the repository.
 * @param list - the list.
 * @param file - a repository-relative file path.
 * @returns the names of the covering entries of each list; both empty when the file is held for nobody.
 */
export function holdersOf(list: SecurityCoreList, file: string): Holders {
  const names = (entries: readonly PathEntry[]): string[] => entries.filter((entry) => entry.paths.some((path) => covers(path, file))).map((entry) => entry.name)
  return { securityCore: names(list.securityCore), ownerMerge: names(list.ownerMerge) }
}

/** The headings of the generated file's two parts. */
const PART_TITLES: Readonly<Record<ListKey, string>> = { 'security-core': 'Security core', 'owner-merge': 'Owner-merge' }

/**
 * Render the code-owners file: a header, then one block per entry with one line per path, each owned by the list's
 * owner. There is no catch-all line.
 * @param list - the list.
 * @returns the text of `.github/CODEOWNERS`, ending in one newline.
 */
export function renderCodeowners(list: SecurityCoreList): string {
  const lines = [
    `# Generated from ${SECURITY_CORE_LIST} by ${SECURITY_CORE_TOOL}.`,
    '# Edit the list and run the tool; do not edit this file.',
    '#',
    '# A pull request that changes a path below is held for a review by its code owner. No line covers every path, so',
    '# a path the list does not name is held for nobody.',
  ]
  for (const key of LIST_KEYS) {
    for (const entry of entriesOf(list, key)) {
      lines.push('', `# ${PART_TITLES[key]}: ${entry.name}`)
      for (const path of entry.paths) lines.push(`${codeownersPattern(path)} ${list.owner}`)
    }
  }
  return `${lines.join('\n')}\n`
}

/** What the rules read of the repository beyond the list. */
export interface SecurityCoreFacts {
  /** The repository-relative paths of the files in git's index that are still in the working tree. */
  readonly files: readonly string[]
  /** The text of `.github/CODEOWNERS`, or undefined when the file is not there. */
  readonly codeowners: string | undefined
  /** The text of the security fundamentals page, or undefined when the page is not there. */
  readonly fundamentals: string | undefined
}

/**
 * The paths of the list that do not exist (rule 3).
 * @param list - the list, whose paths are well formed.
 * @param files - the repository's files, from {@link repositoryFiles}.
 * @returns one message per missing path, in file order.
 */
export function missingPaths(list: SecurityCoreList, files: readonly string[]): string[] {
  const errors: string[] = []
  for (const key of LIST_KEYS) {
    for (const entry of entriesOf(list, key)) {
      for (const path of entry.paths) {
        const matcher = existingPathMatcher(path)
        if (files.some((file) => matcher.test(file))) continue
        const what = path.includes('*') ? 'matches no file' : path.endsWith('/') ? 'is not a directory that holds a file' : 'is not a file'
        errors.push(`${SECURITY_CORE_LIST}: ${key}: ${entry.name}: ${path} ${what}; rename it in the list, or remove it with the code it named`)
      }
    }
  }
  return errors
}

/**
 * The proof specs of the security fundamentals page that no path of the list covers (rule 5).
 * @param list - the list, whose paths are well formed.
 * @param page - the text of the fundamentals page.
 * @returns one message per uncovered spec, in page order; or the problems of a table that does not read or names no proof.
 */
export function uncoveredProofs(list: SecurityCoreList, page: string): string[] {
  const table = parseTable(page)
  if (table.errors.length > 0) return [...table.errors]
  const errors: string[] = []
  const seen = new Set<string>()
  for (const row of table.rows) {
    for (const proof of row.provenBy) {
      if (seen.has(proof.spec)) continue
      seen.add(proof.spec)
      const holders = holdersOf(list, proof.spec)
      if (holders.securityCore.length > 0 || holders.ownerMerge.length > 0) continue
      errors.push(`${SECURITY_CORE_LIST}: ${proof.spec} proves ${row.id} in ${FUNDAMENTALS_PAGE} and no path covers it; add it to the denial tests under owner-merge`)
    }
  }
  if (seen.size === 0) errors.push(`${FUNDAMENTALS_PAGE}: the table names no proof, so no proof is checked against ${SECURITY_CORE_LIST}`)
  return errors
}

/**
 * Check the list against the repository.
 * @param text - the text of `delorun/security-core.yml`, or undefined when the file is not there.
 * @param facts - what the rules read of the repository.
 * @returns the line to print on success and the problems; the check fails when `errors` is not empty.
 */
export function securityCoreErrors(text: string | undefined, facts: SecurityCoreFacts): { readonly lines: readonly string[]; readonly errors: readonly string[] } {
  if (text === undefined) return { lines: [], errors: [`${SECURITY_CORE_LIST} does not exist`] }
  const parsed = parseList(text)
  // Rules 3 to 5 read well-formed paths, so a list that breaks rule 1 or 2 is reported alone.
  if (parsed.list === undefined || parsed.errors.length > 0) return { lines: [], errors: parsed.errors }
  const list = parsed.list
  const errors = missingPaths(list, facts.files)
  if (facts.codeowners === undefined) errors.push(`${CODEOWNERS_FILE} does not exist; write it with ${SECURITY_CORE_TOOL}`)
  else if (facts.codeowners !== renderCodeowners(list)) errors.push(`${CODEOWNERS_FILE} differs from what ${SECURITY_CORE_LIST} renders; write it with ${SECURITY_CORE_TOOL}`)
  if (facts.fundamentals === undefined) errors.push(`${FUNDAMENTALS_PAGE} does not exist, so the proofs it names cannot be checked`)
  else errors.push(...uncoveredProofs(list, facts.fundamentals))
  return { lines: errors.length === 0 ? [summaryLine(list)] : [], errors }
}

/**
 * The line the check prints on success.
 * @param list - the list.
 * @returns the counts of entries and paths, and the owner.
 */
export function summaryLine(list: SecurityCoreList): string {
  const count = (entries: readonly PathEntry[]): string => `${String(entries.length)} entries, ${String(entries.reduce((sum, entry) => sum + entry.paths.length, 0))} paths`
  return `${SECURITY_CORE_GATE_ID}: security core ${count(list.securityCore)}; owner-merge ${count(list.ownerMerge)}; every path exists and ${CODEOWNERS_FILE} names ${list.owner} for each`
}

/**
 * Read a file of a repository.
 * @param root - the repository root.
 * @param path - the file, relative to the root.
 * @returns its text, or undefined when it is not there.
 */
function readText(root: string, path: string): string | undefined {
  return existsSync(join(root, path)) ? readFileSync(join(root, path), 'utf8') : undefined
}

/**
 * Check a repository's list (`--check`).
 * @param root - the repository root.
 * @param files - the repository's files, from {@link repositoryFiles}.
 * @returns the line to print on success and the problems.
 */
export function checkSecurityCore(root: string, files: readonly string[]): { readonly lines: readonly string[]; readonly errors: readonly string[] } {
  return securityCoreErrors(readText(root, SECURITY_CORE_LIST), {
    files,
    codeowners: readText(root, CODEOWNERS_FILE),
    fundamentals: readText(root, FUNDAMENTALS_PAGE),
  })
}

/**
 * Write a repository's code-owners file from its list. A list that breaks rule 1 or 2 writes nothing.
 * @param root - the repository root.
 * @returns the line to print on success and the problems.
 */
export function writeCodeowners(root: string): { readonly lines: readonly string[]; readonly errors: readonly string[] } {
  const text = readText(root, SECURITY_CORE_LIST)
  if (text === undefined) return { lines: [], errors: [`${SECURITY_CORE_LIST} does not exist`] }
  const parsed = parseList(text)
  if (parsed.list === undefined || parsed.errors.length > 0) return { lines: [], errors: parsed.errors }
  const rendered = renderCodeowners(parsed.list)
  const unchanged = readText(root, CODEOWNERS_FILE) === rendered
  if (!unchanged) writeFileSync(join(root, CODEOWNERS_FILE), rendered)
  return { lines: [`${SECURITY_CORE_GATE_ID}: ${CODEOWNERS_FILE} ${unchanged ? 'already matches' : 'written from'} ${SECURITY_CORE_LIST}`], errors: [] }
}

/* v8 ignore start -- the listing runs git, which a unit spec does not start (security-core.integration.spec.ts proves it), and the entry-point guard runs only when the module is the command */
/**
 * The files in a repository's index that are still in its working tree. An untracked file is left out: a file the
 * index does not hold is not in the next commit, whatever the working tree holds.
 * @param root - the repository root.
 * @returns their repository-relative paths.
 */
export function repositoryFiles(root: string): string[] {
  const listing = (args: readonly string[]): string[] => git(root, ['ls-files', '-z', ...args]).split('\0').filter((path) => path !== '')
  const deleted = new Set(listing(['--deleted']))
  return listing(['--cached']).filter((path) => !deleted.has(path))
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2)
  if (args.length > 1 || (args.length === 1 && args[0] !== '--check')) {
    console.error(`usage: tsx ${SECURITY_CORE_TOOL} [--check]`)
    process.exitCode = 2
  }
  else {
    const root = repositoryRoot(process.cwd())
    const result = args[0] === '--check' ? checkSecurityCore(root, repositoryFiles(root)) : writeCodeowners(root)
    for (const line of result.lines) console.log(line)
    for (const error of result.errors) console.error(`${SECURITY_CORE_GATE_ID}: ${error}`)
    if (result.errors.length > 0) console.error(`${SECURITY_CORE_GATE_ID}: ${String(result.errors.length)} problem(s); the rules are in ${SECURITY_CORE_TOOL}`)
    process.exitCode = result.errors.length === 0 ? 0 : 1
  }
}
/* v8 ignore stop */
