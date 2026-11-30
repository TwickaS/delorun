/**
 * Licence gate. Two checks:
 *
 * - Delorun's own: every package manifest under `delorun/` declares `"license": "MIT"`, and the repository's root
 *   `LICENSE` is the MIT licence text.
 * - The root workspace's dependencies: every package in the root `pnpm-lock.yaml` declares a licence on the allowed list
 *   in `licence.allowlist.json`, or is listed there by name and version, with the licence it declares and a reason.
 *   The licence is read from the installed manifest. A platform-only package (a build that declares an operating
 *   system, processor or C library, or a package only such builds depend on) also has its declared licence recorded
 *   under `platforms`, because pnpm installs it only on a matching machine: the gate judges the record where the
 *   package is not installed, and refuses a record that differs from the installed manifest where it is.
 *
 * Run from anywhere inside the repository: `node_modules/.bin/tsx delorun/apps/tools/src/checks/gates/licence.ts`. It
 * prints one line per violation and exits 1. `--record` rewrites `platforms` instead: it keeps the records that still
 * apply, adds the missing ones from the installed manifests and, for packages this machine does not install, from the
 * npm registry, and drops the rest. Review the diff before committing it.
 *
 * @module @delorun/tools/checks/gates/licence
 */
import { existsSync, lstatSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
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

/** The root workspace's lockfile, whose packages the dependency check reads, relative to the repository root. */
const LOCKFILE = 'pnpm-lock.yaml'

/** What a package declares when its manifest names no licence at all. */
export const NO_LICENCE = 'none'

/** What the gate prints for a manifest whose licence field it cannot read. */
export const UNREADABLE_LICENCE = 'an unreadable licence field'

const manifestFields = z.looseObject({ license: z.string().optional() })

const legacyLicence = z.looseObject({ type: z.string() })

const installedManifest = z.looseObject({
  name: z.string(),
  version: z.string(),
  license: z.unknown().optional(),
  licenses: z.unknown().optional(),
})

const dependencySection = z.record(z.string(), z.string()).optional()

const lockfile = z.looseObject({
  importers: z.record(z.string(), z.looseObject({
    dependencies: z.record(z.string(), z.looseObject({ version: z.string() })).optional(),
    devDependencies: z.record(z.string(), z.looseObject({ version: z.string() })).optional(),
    optionalDependencies: z.record(z.string(), z.looseObject({ version: z.string() })).optional(),
  }).nullable()).optional(),
  packages: z.record(z.string(), z.looseObject({
    version: z.string().optional(),
    os: z.array(z.string()).optional(),
    cpu: z.array(z.string()).optional(),
    libc: z.array(z.string()).optional(),
  }).nullable()).optional(),
  snapshots: z.record(z.string(), z.looseObject({ dependencies: dependencySection, optionalDependencies: dependencySection }).nullable()).optional(),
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
  platforms: z.record(z.string(), z.string().min(1)),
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
 * fails closed. A slash between identifiers is read as `OR`, as several older manifests write a choice, but only in an
 * expression with no other operator or parenthesis, so `GPL-3.0 AND MIT/ISC` is refused rather than misread.
 * @param expression - the licence a manifest declares.
 * @param allowed - the allowed SPDX identifiers.
 * @returns true when the expression's terms are all allowed.
 */
export function licenceAllowed(expression: string, allowed: ReadonlySet<string>): boolean {
  if (expression.includes('/') && /[()]|\b(?:AND|OR|WITH)\b/.test(expression)) return false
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
 * The licence a manifest declares, as the gate prints it: the `license` string, the `type` of a legacy licence object,
 * the legacy `licenses` array joined with `AND`, {@link NO_LICENCE} when it declares none, or
 * {@link UNREADABLE_LICENCE} when the field is there but is none of these.
 * @param manifest - the manifest's `license` and `licenses` fields.
 * @returns the declared licence.
 */
export function declaredLicence(manifest: { readonly license?: unknown, readonly licenses?: unknown }): string {
  if (typeof manifest.license === 'string') return manifest.license
  if (manifest.license !== undefined && manifest.license !== null) {
    const legacy = legacyLicence.safeParse(manifest.license)
    return legacy.success ? legacy.data.type : UNREADABLE_LICENCE
  }
  if (manifest.licenses !== undefined && manifest.licenses !== null) {
    const list = z.array(legacyLicence).min(1).safeParse(manifest.licenses)
    return list.success ? list.data.map(entry => entry.type).join(' AND ') : UNREADABLE_LICENCE
  }
  return manifest.license === null ? UNREADABLE_LICENCE : NO_LICENCE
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
 * The `packages` key a resolved dependency names: the version itself when it is an alias (`real@version`), otherwise
 * `name@version`, in both cases without the peer suffix.
 * @param name - the dependency's name.
 * @param version - its resolved version.
 * @returns the key under the lockfile's `packages`.
 */
function packageKey(name: string, version: string): string {
  const key = /^@?[^@(]+@/.test(version) ? version : `${name}@${version}`
  return key.replace(/\(.*$/, '')
}

/**
 * The lockfile packages pnpm installs only on some machines: each build that declares `os`, `cpu` or `libc`, and each
 * package that no workspace importer reaches without passing through such a build.
 * @param lock - the parsed lockfile.
 * @returns the `packages` keys of the platform-only packages.
 */
export function platformOnlyPackages(lock: z.infer<typeof lockfile>): Set<string> {
  const packages = lock.packages ?? {}
  const isBuild = (key: string): boolean => {
    const entry = packages[key]
    return entry?.os !== undefined || entry?.cpu !== undefined || entry?.libc !== undefined
  }
  const reached = new Set<string>()
  const entered = new Set<string>()
  const pending: string[] = []
  const reach = (name: string, version: string): void => {
    if (version.startsWith('link:')) return
    const key = packageKey(name, version)
    const snapshot = /^@?[^@(]+@/.test(version) ? version : `${name}@${version}`
    if (isBuild(key) || entered.has(snapshot)) return
    reached.add(key)
    entered.add(snapshot)
    pending.push(snapshot)
  }
  for (const importer of Object.values(lock.importers ?? {})) {
    for (const section of [importer?.dependencies, importer?.devDependencies, importer?.optionalDependencies]) {
      for (const [name, entry] of Object.entries(section ?? {})) reach(name, entry.version)
    }
  }
  while (pending.length > 0) {
    const snapshot = lock.snapshots?.[pending.pop()!]
    for (const section of [snapshot?.dependencies, snapshot?.optionalDependencies]) {
      for (const [name, version] of Object.entries(section ?? {})) reach(name, version)
    }
  }
  return new Set(Object.keys(packages).filter(key => !reached.has(key)))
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

/** What the dependency check reads from a repository: the policy, the lockfile and what this machine installed. */
interface DependencyState {
  readonly policy: LicenceAllowlist
  /** Each locked package by `name@version`, with whether it is platform-only. */
  readonly locked: ReadonlyMap<string, { readonly platformOnly: boolean }>
  /** The `name@version` of each package pnpm skipped on this machine. */
  readonly skipped: ReadonlySet<string>
  /** The declared licence of each installed package, by `name@version`. */
  readonly installed: ReadonlyMap<string, string>
}

/**
 * Read the policy, the lockfile and the install, or say what is missing.
 * @param root - the repository root.
 * @returns the state, or the one message that stops the check.
 */
function readDependencyState(root: string): DependencyState | string {
  if (!existsSync(join(root, ALLOWLIST_PATH))) return `${ALLOWLIST_PATH}: missing, so no licence is allowed`
  if (!existsSync(join(root, LOCKFILE))) return `${LOCKFILE}: missing, so the dependencies cannot be read`
  const modulesFile = join(root, 'node_modules', '.modules.yaml')
  if (!existsSync(modulesFile)) return 'node_modules: the dependencies are not installed; run pnpm install'
  const policy = readLicenceAllowlist(join(root, ALLOWLIST_PATH))
  const lock = lockfile.parse(yaml.load(readFileSync(join(root, LOCKFILE), 'utf8')))
  const platformOnly = platformOnlyPackages(lock)
  const locked = new Map<string, { platformOnly: boolean }>()
  for (const [key, entry] of Object.entries(lock.packages ?? {})) {
    const { name, version } = lockfilePackage(key, entry?.version)
    locked.set(`${name}@${version}`, { platformOnly: platformOnly.has(key.replace(/\(.*$/, '')) })
  }
  const modules = modulesState.parse(yaml.load(readFileSync(modulesFile, 'utf8')))
  const skipped = new Set((modules.skipped ?? []).map(id => id.replace(/\(.*$/, '')))
  const installed = installedLicences(join(root, 'node_modules', modules.virtualStoreDir ?? '.pnpm'))
  return { policy, locked, skipped, installed }
}

/**
 * Whether a locked package needs a recorded licence: it is platform-only, or this machine skipped it.
 * @param state - the dependency state.
 * @param id - the package's `name@version`.
 * @returns whether `platforms` must record it.
 */
function needsRecord(state: DependencyState, id: string): boolean {
  return state.locked.get(id)?.platformOnly === true || state.skipped.has(id)
}

/**
 * The licence violations of the root workspace's dependencies: each lockfile package that is neither installed nor
 * skipped, each platform-only or skipped package with no recorded licence or a record that differs from its installed
 * manifest, each package whose licence is not allowed and has no exception, each exception that no longer matches (its
 * package is gone, declares other terms, or no longer needs it) and each record that no longer applies.
 * @param root - the repository root, holding `pnpm-lock.yaml` and an installed `node_modules`.
 * @returns one message per violation; empty when every dependency's licence is allowed or excepted.
 */
export function dependencyLicenceErrors(root: string): string[] {
  const state = readDependencyState(root)
  if (typeof state === 'string') return [state]
  const { policy, installed } = state
  const allowed = new Set(policy.licences)

  const errors: string[] = []
  const exceptions = new Map<string, z.infer<typeof exception>>()
  for (const entry of policy.exceptions) {
    const id = `${entry.package}@${entry.version}`
    if (exceptions.has(id)) errors.push(`${ALLOWLIST_PATH}: ${id} is listed twice`)
    exceptions.set(id, entry)
  }
  for (const id of state.locked.keys()) {
    const recorded = policy.platforms[id]
    let licence = installed.get(id)
    if (needsRecord(state, id)) {
      if (recorded === undefined) {
        errors.push(`${id}: pnpm installs it only on some platforms, and ${ALLOWLIST_PATH} records no licence for it under platforms; run the gate with --record`)
        continue
      }
      if (licence !== undefined && licence !== recorded) {
        errors.push(`${id}: declares ${licence}, but ${ALLOWLIST_PATH} records ${recorded} under platforms; review the new terms and run the gate with --record`)
        continue
      }
      licence = recorded
    } else if (recorded !== undefined) {
      errors.push(`${ALLOWLIST_PATH}: ${id} is installed on every platform, so its record under platforms is not needed; run the gate with --record`)
    }
    if (licence === undefined) {
      errors.push(`${id}: in ${LOCKFILE} but not installed; run pnpm install`)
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
    if (!state.locked.has(id)) errors.push(`${ALLOWLIST_PATH}: the exception for ${id} names no package in ${LOCKFILE}; remove it`)
  }
  for (const id of Object.keys(policy.platforms)) {
    if (!state.locked.has(id)) errors.push(`${ALLOWLIST_PATH}: the record for ${id} under platforms names no package in ${LOCKFILE}; run the gate with --record`)
  }
  return errors
}

/**
 * The declared licence of a package version, from the npm registry.
 * @param id - the package's `name@version`.
 * @returns the declared licence.
 * @throws Error when the registry does not answer with the version's manifest.
 */
async function registryLicence(id: string): Promise<string> {
  const at = id.indexOf('@', 1)
  const response = await fetch(`https://registry.npmjs.org/${id.slice(0, at).replace('/', '%2F')}/${id.slice(at + 1)}`)
  if (!response.ok) throw new Error(`the npm registry answered ${String(response.status)} for ${id}`)
  return declaredLicence(z.looseObject({ license: z.unknown().optional(), licenses: z.unknown().optional() }).parse(await response.json()))
}

/**
 * Rewrite the allow-list's `platforms` records: keep each record that still applies, add each missing one from the
 * installed manifest or the npm registry, and drop the records no package needs.
 * @param root - the repository root.
 * @returns the number of records added and dropped.
 * @throws Error when the repository cannot be read or the registry does not answer.
 */
export async function recordPlatformLicences(root: string): Promise<{ added: number, dropped: number }> {
  const state = readDependencyState(root)
  if (typeof state === 'string') throw new Error(state)
  const records: Record<string, string> = {}
  let added = 0
  for (const id of [...state.locked.keys()].filter(each => needsRecord(state, each)).sort()) {
    const kept = state.policy.platforms[id]
    if (kept !== undefined && (state.installed.get(id) ?? kept) === kept) {
      records[id] = kept
      continue
    }
    records[id] = state.installed.get(id) ?? await registryLicence(id)
    added++
  }
  const dropped = Object.keys(state.policy.platforms).filter(id => !(id in records)).length
  const path = join(root, ALLOWLIST_PATH)
  const raw = readFileSync(path, 'utf8')
  writeFileSync(path, `${JSON.stringify({ ...state.policy, platforms: records }, null, 2)}${raw.endsWith('\n') ? '\n' : ''}`)
  return { added, dropped }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href && process.argv.includes('--record')) {
  const { added, dropped } = await recordPlatformLicences(repositoryRoot(process.cwd()))
  console.log(`gates:licence: recorded ${String(added)} platform licence(s) and dropped ${String(dropped)} in ${ALLOWLIST_PATH}`)
} else if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = repositoryRoot(process.cwd())
  const errors = [...licenceErrors(root), ...dependencyLicenceErrors(root)]
  for (const error of errors) console.error(`gates:licence: ${error}`)
  if (errors.length === 0) console.log('gates:licence: every package under delorun/ and the root LICENSE are MIT, and every dependency of the root workspace has an allowed or excepted licence')
  process.exitCode = errors.length === 0 ? 0 : 1
}
