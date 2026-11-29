/**
 * Licence gate. Two checks:
 *
 * - Delorun's own: every package manifest under `delorun/` declares `"license": "MIT"`, and the repository's root
 *   `LICENSE` is the MIT licence text.
 * - Its dependencies: every package in `pnpm-lock.yaml` is installed (or skipped by pnpm as another platform's), and the
 *   licence its installed manifest declares is on the allowed list in `licence.allowlist.json`, or the package is
 *   listed there by name and version, with the licence it declares and a reason.
 *
 * Run from anywhere inside the repository: `node_modules/.bin/tsx delorun/apps/tools/src/checks/gates/licence.ts`. It
 * prints one line per violation and exits 1.
 *
 * @module @delorun/tools/checks/gates/licence
 */
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { pathToFileURL } from 'node:url'
import yaml from 'js-yaml'
import { z } from 'zod'
import { repositoryRoot } from '../../git.ts'

/** The licence every Delorun package and the root `LICENSE` must carry. */
const LICENCE = 'MIT'

/** The first line and the grant sentence of the MIT licence text. */
const MIT_FIRST_LINE = 'MIT License'
const MIT_GRANT = 'Permission is hereby granted, free of charge'

/** The allowed licences and the documented exceptions, relative to the repository root. */
export const ALLOWLIST_PATH = 'delorun/apps/tools/src/checks/gates/licence.allowlist.json'

/** The lockfile whose packages the dependency check reads, relative to the repository root. */
const LOCKFILE = 'pnpm-lock.yaml'

/** What a package declares when its manifest names no licence at all. */
export const NO_LICENCE = 'none'

const manifestFields = z.looseObject({ license: z.string().optional() })

const legacyLicence = z.looseObject({ type: z.string() })

const installedManifest = z.looseObject({
  name: z.string(),
  version: z.string(),
  license: z.union([z.string(), legacyLicence]).optional(),
  licenses: z.array(legacyLicence).optional(),
})

const lockfile = z.looseObject({
  packages: z.record(z.string(), z.looseObject({ version: z.string().optional() }).nullable()).optional(),
})

const modulesState = z.looseObject({
  virtualStoreDir: z.string().optional(),
  skipped: z.array(z.string()).optional(),
})

const exception = z.strictObject({
  package: z.string().min(1),
  version: z.string().min(1),
  licence: z.string().min(1),
  reason: z.string().min(1),
})

const allowlistFile = z.strictObject({
  $comment: z.string().optional(),
  licences: z.array(z.string().min(1)).min(1),
  exceptions: z.array(exception),
})

/** The allow-list file: the licences any dependency may declare, and the packages allowed by name and version. */
export type LicenceAllowlist = z.infer<typeof allowlistFile>

/**
 * Every `package.json` under a directory, skipping dependency trees and hidden directories.
 * @param dir - the directory to search.
 * @returns the absolute paths of the manifests, in directory order.
 */
function packageManifests(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return entry.name === 'node_modules' || entry.name.startsWith('.') ? [] : packageManifests(path)
    return entry.isFile() && entry.name === 'package.json' ? [path] : []
  })
}

/**
 * The licence violations of Delorun's own code: each package manifest under `delorun/` that does not declare MIT, and
 * a root `LICENSE` that is not the MIT licence text.
 * @param root - the repository root.
 * @returns one message per violation; empty when every package and the root licence are MIT.
 */
export function licenceErrors(root: string): string[] {
  const errors: string[] = []
  if (!existsSync(join(root, 'delorun'))) errors.push('delorun/: no Delorun tree at the repository root, so there are no packages to check')
  for (const manifest of existsSync(join(root, 'delorun')) ? packageManifests(join(root, 'delorun')) : []) {
    const fields = manifestFields.parse(JSON.parse(readFileSync(manifest, 'utf8')))
    if (fields.license !== LICENCE) {
      errors.push(`${relative(root, manifest)}: declares ${fields.license ?? 'no licence'}, not ${LICENCE}`)
    }
  }
  const text = readFileSync(join(root, 'LICENSE'), 'utf8')
  if (text.split('\n')[0]?.trim() !== MIT_FIRST_LINE || !text.includes(MIT_GRANT)) {
    errors.push('LICENSE: the root licence is not the MIT licence text')
  }
  return errors
}

/**
 * Whether an SPDX licence expression grants only allowed terms. `OR` needs one allowed alternative, because the user
 * chooses; `AND` needs every operand allowed, because every obligation applies. A `WITH` exception, a `+` suffix, a
 * `LicenseRef-`, an unknown identifier or an expression that does not parse is not allowed, so anything unfamiliar
 * fails closed. A slash between identifiers is read as `OR`, as several older manifests write a choice.
 * @param expression - the licence a manifest declares.
 * @param allowed - the allowed SPDX identifiers.
 * @returns true when the expression's terms are all allowed.
 */
export function licenceAllowed(expression: string, allowed: ReadonlySet<string>): boolean {
  const tokens = expression.replace(/\s*\/\s*/g, ' OR ').replace(/([()])/g, ' $1 ').trim().split(/\s+/)
  let at = 0
  const atom = (): boolean | undefined => {
    const token = tokens[at++]
    if (token === '(') {
      const inner = either()
      return tokens[at++] === ')' ? inner : undefined
    }
    if (token === undefined || token === ')' || token === 'AND' || token === 'OR' || token === 'WITH') return undefined
    if (tokens[at] === 'WITH') {
      at += 2
      return false
    }
    return allowed.has(token)
  }
  const both = (): boolean | undefined => {
    let result = atom()
    while (result !== undefined && tokens[at] === 'AND') {
      at++
      const next = atom()
      result = next === undefined ? undefined : result && next
    }
    return result
  }
  const either = (): boolean | undefined => {
    let result = both()
    while (result !== undefined && tokens[at] === 'OR') {
      at++
      const next = both()
      result = next === undefined ? undefined : result || next
    }
    return result
  }
  const result = either()
  return result === true && at === tokens.length
}

/**
 * The licence an installed manifest declares, as the gate prints it: the `license` string, the `type` of a legacy
 * licence object, the legacy `licenses` array joined with `AND`, or {@link NO_LICENCE}.
 * @param manifest - the parsed manifest.
 * @returns the declared licence.
 */
function declaredLicence(manifest: z.infer<typeof installedManifest>): string {
  if (typeof manifest.license === 'string') return manifest.license
  if (manifest.license !== undefined) return manifest.license.type
  if (manifest.licenses !== undefined && manifest.licenses.length > 0) return manifest.licenses.map(entry => entry.type).join(' AND ')
  return NO_LICENCE
}

/**
 * The name and version of a lockfile package key, such as `@scope/name@1.2.3` or `name@https://host/name-1.2.3.tgz`.
 * A version the entry records itself, as a tarball dependency's does, wins over the key's.
 * @param key - the key under the lockfile's `packages`.
 * @param recorded - the entry's own `version` field, when it has one.
 * @returns the package's name and version.
 */
function lockfilePackage(key: string, recorded: string | undefined): { name: string; version: string } {
  const bare = key.replace(/\(.*$/, '')
  const split = bare.indexOf('@', 1)
  return { name: bare.slice(0, split), version: recorded ?? bare.slice(split + 1) }
}

/**
 * The licence of every package installed in pnpm's virtual store, keyed by `name@version`. Each store entry holds its
 * own package as a directory and its dependencies as links, so only directories count.
 * @param store - the virtual store directory.
 * @returns the declared licence of each installed package.
 */
function installedLicences(store: string): Map<string, string> {
  const licences = new Map<string, string>()
  const read = (dir: string): void => {
    const path = join(dir, 'package.json')
    if (!existsSync(path)) return
    const manifest = installedManifest.safeParse(JSON.parse(readFileSync(path, 'utf8')))
    if (manifest.success) licences.set(`${manifest.data.name}@${manifest.data.version}`, declaredLicence(manifest.data))
  }
  const realDirectories = (dir: string): string[] =>
    readdirSync(dir).map(name => join(dir, name)).filter(path => lstatSync(path).isDirectory())
  for (const entry of existsSync(store) ? realDirectories(store) : []) {
    const modules = join(entry, 'node_modules')
    if (!existsSync(modules)) continue
    for (const dir of realDirectories(modules)) {
      if (dir.slice(modules.length + 1).startsWith('@')) realDirectories(dir).forEach(read)
      else read(dir)
    }
  }
  return licences
}

/**
 * Read and validate the allow-list file.
 * @param path - the absolute path of the allow-list file.
 * @returns the allowed licences and the exceptions.
 * @throws Error when the file is missing, is not JSON, or does not match the allow-list schema.
 */
export function readLicenceAllowlist(path: string): LicenceAllowlist {
  return allowlistFile.parse(JSON.parse(readFileSync(path, 'utf8')))
}

/**
 * The licence violations of a repository's dependencies: each lockfile package that is neither installed nor skipped,
 * each installed package whose licence is not allowed and has no exception, and each exception that no longer matches
 * (its package is gone, declares other terms, or no longer needs it).
 * @param root - the repository root, holding `pnpm-lock.yaml` and an installed `node_modules`.
 * @returns one message per violation; empty when every dependency's licence is allowed or excepted.
 */
export function dependencyLicenceErrors(root: string): string[] {
  if (!existsSync(join(root, ALLOWLIST_PATH))) return [`${ALLOWLIST_PATH}: missing, so no licence is allowed`]
  if (!existsSync(join(root, LOCKFILE))) return [`${LOCKFILE}: missing, so the dependencies cannot be read`]
  const modulesFile = join(root, 'node_modules', '.modules.yaml')
  if (!existsSync(modulesFile)) return ['node_modules: the dependencies are not installed; run pnpm install']
  const policy = readLicenceAllowlist(join(root, ALLOWLIST_PATH))
  const allowed = new Set(policy.licences)
  const packages = lockfile.parse(yaml.load(readFileSync(join(root, LOCKFILE), 'utf8'))).packages ?? {}
  const modules = modulesState.parse(yaml.load(readFileSync(modulesFile, 'utf8')))
  const skipped = new Set((modules.skipped ?? []).map(id => id.replace(/\(.*$/, '')))
  const installed = installedLicences(join(root, 'node_modules', modules.virtualStoreDir ?? '.pnpm'))

  const errors: string[] = []
  const exceptions = new Map<string, z.infer<typeof exception>>()
  for (const entry of policy.exceptions) {
    const id = `${entry.package}@${entry.version}`
    if (exceptions.has(id)) errors.push(`${ALLOWLIST_PATH}: ${id} is listed twice`)
    exceptions.set(id, entry)
  }
  const locked = new Set<string>()
  for (const [key, entry] of Object.entries(packages)) {
    const { name, version } = lockfilePackage(key, entry?.version)
    const id = `${name}@${version}`
    locked.add(id)
    const licence = installed.get(id)
    if (licence === undefined) {
      if (!skipped.has(id)) errors.push(`${id}: in ${LOCKFILE} but not installed; run pnpm install`)
      continue
    }
    const excepted = exceptions.get(id)
    if (licenceAllowed(licence, allowed)) {
      if (excepted !== undefined) errors.push(`${id}: declares ${licence}, which is allowed, so its exception in ${ALLOWLIST_PATH} is not needed`)
    } else if (excepted === undefined) {
      errors.push(`${id}: declares ${licence}, which is not an allowed licence; add an exception with its reason to ${ALLOWLIST_PATH}, or drop the package`)
    } else if (excepted.licence !== licence) {
      errors.push(`${id}: declares ${licence}, but its exception in ${ALLOWLIST_PATH} records ${excepted.licence}; review the new terms`)
    }
  }
  for (const id of exceptions.keys()) {
    if (!locked.has(id)) errors.push(`${ALLOWLIST_PATH}: the exception for ${id} names no package in ${LOCKFILE}; remove it`)
  }
  return errors
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = repositoryRoot(process.cwd())
  const errors = [...licenceErrors(root), ...dependencyLicenceErrors(root)]
  for (const error of errors) console.error(`gates:licence: ${error}`)
  if (errors.length === 0) console.log('gates:licence: every package under delorun/ and the root LICENSE are MIT, and every dependency\'s licence is allowed or excepted')
  process.exitCode = errors.length === 0 ? 0 : 1
}
