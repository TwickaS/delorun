/**
 * The licence texts a release carries: `THIRD_PARTY_LICENSES.md` at the root of each platform's closure, beside
 * `data-formats.json` and a copy of the repository's `THIRD_PARTY_NOTICES.md`. MIT, BSD, ISC and Apache-2.0 ask that the
 * licence text and copyright notice travel with every copy; a package installed in the closure carries its own files,
 * but a package the browser builds embed is copied into a bundle without them, and some packages publish none at all.
 *
 * For every external package the release ships, as the notices' shipped-package table lists it (which `gates:notices`
 * keeps equal to `./shipped-packages.ts`), the file holds the licence files the package carries (`LICENSE`, `LICENCE`,
 * `COPYING` or `NOTICE`, with any suffix). A package that carries none gets the text of each licence its manifest
 * declares, from the SPDX License List copy in `delorun/apps/release/licences/`, with the author its manifest names.
 * Identical texts are written once, under the list of packages they belong to. A platform build that this closure does
 * not carry is left out; any other package whose text cannot be found refuses the build, and
 * {@link shippedNotices} refuses the same packages at the notices gate, so a dependency cannot reach a release
 * without a text.
 *
 * @module @delorun/release/closure/licence-texts
 */
import { constants, existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs'
import { copyFile, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

/** The file at the root of each closure that holds the licence texts. */
export const LICENCE_TEXTS_FILE = 'THIRD_PARTY_LICENSES.md'

/** The repository's notices, which each closure also carries. */
export const NOTICES_FILE = 'THIRD_PARTY_NOTICES.md'

/** The SPDX licence texts, relative to the repository root: one `<SPDX id>.txt` each, trailing spaces removed. */
export const SPDX_TEXTS_DIR = 'delorun/apps/release/licences'

/** The SPDX License List release the texts in {@link SPDX_TEXTS_DIR} come from. */
export const SPDX_LIST_VERSION = '3.29.0'

/** A licence file a package carries at its top level: `LICENSE`, `LICENCE`, `COPYING` or `NOTICE`, with any suffix. */
const LICENCE_FILE = /^(?:licen[cs]e|copying|notice)(?:[-._].*)?$/iu

/** The heading of the notices' table of shipped packages. */
const SHIPPED_HEADING = '## Shipped npm packages'

/** One row of the shipped-package table: a package version and the licence its manifest declares. */
export interface LicensedPackage {
  readonly name: string
  readonly version: string
  readonly license: string
}

/** One licence text and where it comes from. */
export interface LicenceText {
  /** The package's file name, or a line naming the SPDX licence and the manifest's author. */
  readonly title: string
  readonly text: string
}

/** The licence texts of one shipped package. */
export interface PackageLicence {
  /** `name@version`. */
  readonly id: string
  readonly texts: readonly LicenceText[]
}

/** What {@link licenceTexts} found: each package's texts, and why any package has none. */
export interface LicenceTextsResult {
  readonly licences: readonly PackageLicence[]
  readonly problems: readonly string[]
}

/**
 * The rows of the notices' shipped-package table.
 * @param markdown - `THIRD_PARTY_NOTICES.md`.
 * @returns the rows, in the table's order.
 * @throws Error when the file has no such table, or a row of it does not parse.
 */
export function shippedRowsOfNotices(markdown: string): LicensedPackage[] {
  const start = markdown.indexOf(`\n${SHIPPED_HEADING}\n`)
  if (start === -1) throw new Error(`${NOTICES_FILE} has no "${SHIPPED_HEADING}" section`)
  const body = markdown.slice(start + SHIPPED_HEADING.length + 2)
  const end = body.search(/^## /mu)
  const lines = (end === -1 ? body : body.slice(0, end)).split('\n').filter(line => line.startsWith('| [`'))
  if (lines.length === 0) throw new Error(`${NOTICES_FILE}'s "${SHIPPED_HEADING}" section lists no package`)
  return lines.map((line) => {
    const match = /^\| \[`([^`]+)`\]\([^)]*\) \| ([^\s|]+) \| ([^|]+?) \|$/u.exec(line)
    if (match === null) throw new Error(`${NOTICES_FILE}: a shipped-package row that does not parse: ${line}`)
    return { name: match[1] as string, version: match[2] as string, license: match[3] as string }
  })
}

/**
 * The licence files a package carries at its top level, sorted by name.
 * @param dir - the package's directory.
 * @returns each file's name and text.
 */
export function packageLicenceFiles(dir: string): LicenceText[] {
  return readdirSync(dir).filter(name => LICENCE_FILE.test(name) && lstatSync(join(dir, name)).isFile()).sort()
    .map(name => ({ title: name, text: readFileSync(join(dir, name), 'utf8') }))
}

/**
 * The SPDX licence ids an expression names, in order and without duplicates: every id joined by `AND` or `OR`, in or
 * out of parentheses, with any `+` dropped; an exception after `WITH` names no licence of its own.
 * @param expression - the manifest's `license`.
 * @returns the ids, or undefined when the expression is not made of ids, operators and parentheses.
 */
export function declaredLicenceIds(expression: string): string[] | undefined {
  const tokens = expression.replaceAll('(', ' ( ').replaceAll(')', ' ) ').split(/\s+/u).filter(token => token !== '')
  const isId = (token: string | undefined): token is string => token !== undefined && /^[A-Za-z0-9][A-Za-z0-9.-]*\+?$/u.test(token) && !['AND', 'OR', 'WITH'].includes(token)
  const ids: string[] = []
  let operand = true
  let depth = 0
  for (let at = 0; at < tokens.length; at++) {
    const token = tokens[at] as string
    if (token === '(') {
      if (!operand) return undefined
      depth++
    } else if (token === ')') {
      if (operand || depth === 0) return undefined
      depth--
    } else if (token === 'AND' || token === 'OR') {
      if (operand) return undefined
      operand = true
    } else if (token === 'WITH') {
      // The exception names no licence of its own.
      if (operand || !isId(tokens[at + 1])) return undefined
      at++
    } else {
      if (!operand || !isId(token)) return undefined
      const id = token.endsWith('+') ? token.slice(0, -1) : token
      if (!ids.includes(id)) ids.push(id)
      operand = false
    }
  }
  return operand || depth !== 0 ? undefined : ids
}

/**
 * The author a package's manifest names, as one line.
 * @param manifest - the parsed `package.json`.
 * @returns the author, or undefined when it names none.
 */
export function manifestAuthor(manifest: { readonly author?: unknown }): string | undefined {
  const author = manifest.author
  if (typeof author === 'string') return author.trim() === '' ? undefined : author.trim()
  if (typeof author === 'object' && author !== null && typeof (author as { name?: unknown }).name === 'string') {
    const { name, email } = author as { name: string, email?: unknown }
    return typeof email === 'string' ? `${name} <${email}>` : name
  }
  return undefined
}

/**
 * Find the licence texts of every shipped package.
 * @param rows - the shipped packages.
 * @param dirs - each installed package's directory, keyed `name@version`.
 * @param platformOnly - the `name@version` of each platform build; one not installed belongs to another platform and is left out.
 * @param spdxDir - the directory of SPDX texts.
 * @returns the texts, sorted by package, and a problem for each package that has none.
 */
export function licenceTexts(rows: readonly LicensedPackage[], dirs: ReadonlyMap<string, string>, platformOnly: ReadonlySet<string>, spdxDir: string): LicenceTextsResult {
  const licences: PackageLicence[] = []
  const problems: string[] = []
  for (const row of rows) {
    const id = `${row.name}@${row.version}`
    const dir = dirs.get(id)
    if (dir === undefined) {
      if (!platformOnly.has(id)) problems.push(`${id}: not installed, so its licence text cannot be read; run pnpm install`)
      continue
    }
    const files = packageLicenceFiles(dir)
    if (files.length > 0) {
      licences.push({ id, texts: files })
      continue
    }
    const ids = declaredLicenceIds(row.license)
    if (ids === undefined) {
      problems.push(`${id}: carries no licence file, and its licence "${row.license}" is not an SPDX expression`)
      continue
    }
    const missing = ids.filter(each => !existsSync(join(spdxDir, `${each}.txt`)))
    if (missing.length > 0) {
      problems.push(`${id}: carries no licence file, and ${SPDX_TEXTS_DIR} has no text for ${missing.join(', ')}; add it from the SPDX License List ${SPDX_LIST_VERSION}`)
      continue
    }
    const author = manifestAuthor(JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { author?: unknown })
    const byline = author === undefined ? 'its manifest names no author' : `its manifest names ${author} as its author`
    licences.push({
      id,
      texts: ids.map(each => ({ title: `${each}, from the SPDX License List ${SPDX_LIST_VERSION}: the package carries no licence file; ${byline}`, text: readFileSync(join(spdxDir, `${each}.txt`), 'utf8') })),
    })
  }
  licences.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  return { licences, problems }
}

/**
 * A code fence longer than any run of backticks in a text, so the text cannot close it.
 * @param text - the text the fence holds.
 * @returns the fence.
 */
function fenceFor(text: string): string {
  const longest = Math.max(0, ...[...text.matchAll(/`+/gu)].map(match => match[0].length))
  return '`'.repeat(Math.max(3, longest + 1))
}

/**
 * Render `THIRD_PARTY_LICENSES.md`: each distinct set of texts once, under the packages it belongs to.
 * @param licences - the packages' texts, from {@link licenceTexts}.
 * @returns the file's text.
 */
export function renderLicenceTexts(licences: readonly PackageLicence[]): string {
  const groups = new Map<string, { ids: string[], texts: readonly LicenceText[] }>()
  for (const licence of licences) {
    const key = JSON.stringify(licence.texts)
    const group = groups.get(key)
    if (group === undefined) groups.set(key, { ids: [licence.id], texts: licence.texts })
    else group.ids.push(licence.id)
  }
  const sections = [...groups.values()].map(({ ids, texts }) => {
    const parts = texts.map(({ title, text }) => {
      const fence = fenceFor(text)
      return `### ${title}\n\n${fence}text\n${text.endsWith('\n') ? text : `${text}\n`}${fence}\n`
    })
    return `## ${ids.map(id => `\`${id}\``).join(', ')}\n\n${parts.join('\n')}`
  })
  return `# Third-party licence texts\n\nThe licence texts of the external npm packages this Delorun release ships, as ${NOTICES_FILE} lists them. Each package's own licence files are given as it publishes them; a package that publishes none is given the SPDX License List text of each licence its manifest declares, with the author the manifest names. Identical texts appear once, under every package they belong to.\n\n${sections.join('\n')}`
}

/**
 * The installed packages under a `node_modules` folder and every `node_modules` folder nested in it.
 * @param modules - the folder.
 * @returns each package's directory, keyed `name@version`; the first one found wins.
 */
export function installedPackageDirectories(modules: string): Map<string, string> {
  const dirs = new Map<string, string>()
  const visit = (folder: string): void => {
    if (!existsSync(folder)) return
    for (const name of readdirSync(folder).sort()) {
      if (name.startsWith('.')) continue
      const path = join(folder, name)
      if (!lstatSync(path).isDirectory()) continue
      if (name.startsWith('@')) {
        for (const scoped of readdirSync(path).sort()) visitPackage(join(path, scoped))
        continue
      }
      visitPackage(path)
    }
  }
  const visitPackage = (dir: string): void => {
    if (!lstatSync(dir).isDirectory()) return
    const manifestPath = join(dir, 'package.json')
    if (existsSync(manifestPath)) {
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { name?: unknown, version?: unknown }
      if (typeof manifest.name === 'string' && typeof manifest.version === 'string') {
        const id = `${manifest.name}@${manifest.version}`
        if (!dirs.has(id)) dirs.set(id, dir)
      }
    }
    visit(join(dir, 'node_modules'))
  }
  visit(modules)
  return dirs
}

/**
 * The installed packages in pnpm's virtual store: each entry's own package directories.
 * @param store - the virtual store (`node_modules/.pnpm`).
 * @returns each package's directory, keyed `name@version`.
 */
export function storePackageDirectories(store: string): Map<string, string> {
  const dirs = new Map<string, string>()
  for (const entry of existsSync(store) ? readdirSync(store).sort() : []) {
    const modules = join(store, entry, 'node_modules')
    if (!existsSync(modules) || !lstatSync(join(store, entry)).isDirectory()) continue
    for (const [id, dir] of installedPackageDirectories(modules)) if (!dirs.has(id)) dirs.set(id, dir)
  }
  return dirs
}

/**
 * Write {@link LICENCE_TEXTS_FILE} and a copy of {@link NOTICES_FILE} at the root of a staged closure.
 * @param stage - the platform's staged tree.
 * @param modules - the closure's `node_modules`, which holds this platform's builds.
 * @param source - the exported checkout of the built commit, installed.
 * @param platformOnly - the `name@version` of each platform build, from the licence gate's record.
 * @returns the paths written.
 * @throws Error when a shipped package has no licence text, or either file already exists in the stage.
 */
export async function writeLicenceTexts(stage: string, modules: string, source: string, platformOnly: ReadonlySet<string>): Promise<string[]> {
  const rows = shippedRowsOfNotices(await readFile(join(source, NOTICES_FILE), 'utf8'))
  const dirs = new Map([...storePackageDirectories(join(source, 'node_modules', '.pnpm')), ...installedPackageDirectories(modules)])
  const { licences, problems } = licenceTexts(rows, dirs, platformOnly, join(source, SPDX_TEXTS_DIR))
  if (problems.length > 0) throw new Error(`the closure cannot carry every shipped package's licence text:\n${problems.join('\n')}`)
  const texts = join(stage, LICENCE_TEXTS_FILE)
  const notices = join(stage, NOTICES_FILE)
  await writeFile(texts, renderLicenceTexts(licences), { flag: 'wx', mode: 0o644 })
  await copyFile(join(source, NOTICES_FILE), notices, constants.COPYFILE_EXCL)
  return [texts, notices]
}
