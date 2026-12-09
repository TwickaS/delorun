/**
 * Licence gate. Two checks:
 *
 * - Delorun's own: every package manifest under `delorun/` declares `"license": "MIT"`, and the repository's root
 *   `LICENSE` is the MIT licence text.
 * - The dependencies of every pnpm root: the root workspace and the separate installs of the documentation site, the
 *   product website and the release channel's deploy tooling ({@link LOCKFILE_ROOTS}, kept in `lockfile-roots.ts`,
 *   which the worktree setup also reads to install them). Every package in each root's `pnpm-lock.yaml` declares a
 *   licence on the allowed list in `licence.allowlist.json`, or is listed there by name and
 *   version, with the licence it declares and a reason. Exceptions and records are keyed by name and version, so one
 *   entry covers a package in every root, and an entry is stale only when no root needs it.
 *   The licence is read from the installed manifest. A platform-only package (a build that declares an operating
 *   system, processor or C library, or a package only such builds depend on) also has its declared licence recorded
 *   under `platforms`, because pnpm installs it only on a matching machine: the gate judges the record where the
 *   package is not installed, and refuses a record that differs from the installed manifest where it is. Every
 *   manifest in a root's virtual store must map to a lockfile entry, and one `name@version` installed twice must
 *   declare one licence. A package's bundled dependencies (its own `node_modules`, outside the lockfile) are not judged.
 *
 * Run from anywhere inside the repository: `node_modules/.bin/tsx delorun/apps/tools/src/checks/gates/licence.ts`. It
 * prints one line per violation and exits 1. A separate root that has no `node_modules` (the root workspace's setup
 * installs only the documentation site and the product website) is first installed with
 * {@link sideRootInstall}: only from packages already in the pnpm store, never from the network, never changing the
 * root's lockfile, and running no dependency's install script or `.pnpmfile.cjs` hook, because the gate reads only manifests. It writes that
 * root's `node_modules` and pnpm's own bookkeeping in the store (which projects use it); it adds no package to the store.
 * When the store lacks a package the install fails, nothing is used from it, and the gate reports the install command
 * to run. Every tracked `pnpm-lock.yaml` outside a test fixture must belong to a root in {@link LOCKFILE_ROOTS}, so a new
 * pnpm root is not skipped silently. `--record` rewrites `platforms` instead: it keeps the records that still apply,
 * adds the missing ones from the installed manifests and, for packages this machine does not install, from the npm
 * registry (a network request), and drops the rest. Review the diff before committing it.
 *
 * @module @delorun/tools/checks/gates/licence
 */
import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, posix, relative } from 'node:path'
import { pathToFileURL } from 'node:url'
import yaml from 'js-yaml'
import { z } from 'zod'
import { git, repositoryRoot } from '../../git.ts'
import { LOCKFILE_ROOTS } from './lockfile-roots.ts'

/** The licence every Delorun package and the root `LICENSE` must carry. */
const LICENCE = 'MIT'

/** The first line and the grant sentence of the MIT licence text. */
const MIT_FIRST_LINE = 'MIT License'
const MIT_GRANT = 'Permission is hereby granted, free of charge'

/** The gate's own path from the repository root, named in its messages. */
export const GATE_PATH = 'delorun/apps/tools/src/checks/gates/licence.ts'

/** The allowed licences and the documented exceptions, relative to the repository root. */
export const ALLOWLIST_PATH = 'delorun/apps/tools/src/checks/gates/licence.allowlist.json'

/** The lockfile's name in each pnpm root. */
const LOCKFILE = 'pnpm-lock.yaml'

export { LOCKFILE_ROOTS }

/** What a package declares when its manifest names no licence at all. */
export const NO_LICENCE = 'none'

/** What the gate prints for a manifest whose licence field it cannot read. */
export const UNREADABLE_LICENCE = 'an unreadable licence field'

const manifestFields = z.looseObject({ license: z.unknown().optional() })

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

/**
 * Where an excepted package runs: `shipped` when a Delorun release (the runtime closure, the plugin packs and the
 * browser bundles) carries it, `development` when only development and build tooling does. The separate roots'
 * dependencies count as development tooling even where they build a published site, because a site carries its built
 * output, not the packages. `scripts/gen-third-party-notices.ts` refuses a `development` exception for a package a
 * release ships.
 */
export const EXCEPTION_SCOPES = ['development', 'shipped'] as const

const exception = z.strictObject({
  package: z.string().min(1),
  version: z.string().min(1),
  licence: z.string().min(1),
  scope: z.enum(EXCEPTION_SCOPES),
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
    const { license } = manifestFields.parse(JSON.parse(readFileSync(manifest, 'utf8')))
    if (license !== LICENCE) {
      const declared = typeof license === 'string' ? license : license === undefined ? 'no licence' : UNREADABLE_LICENCE
      errors.push(`${relative(root, manifest)}: declares ${declared}, not ${LICENCE}`)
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

/** pnpm's record of what an install holds, which it writes into the virtual store on every install. */
const CURRENT_LOCKFILE = 'lock.yaml'

/** A plain semantic version, as pnpm writes in a registry package's key. */
const PLAIN_SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/

/**
 * The name and version of a lockfile package key, such as `@scope/name@1.2.3` or `name@https://host/name-1.2.3.tgz`.
 * The version the entry records itself counts only when the key holds no plain semantic version, as a tarball
 * dependency's key does, so an entry cannot rename a registry package's id.
 * @param key - the key under the lockfile's `packages`.
 * @param recorded - the entry's own `version` field, when it has one.
 * @returns the package's name and version.
 */
function lockfilePackage(key: string, recorded: string | undefined): { name: string; version: string } {
  const bare = key.replace(/\(.*$/, '')
  const split = bare.indexOf('@', 1)
  const keyed = bare.slice(split + 1)
  return { name: bare.slice(0, split), version: PLAIN_SEMVER.test(keyed) ? keyed : recorded ?? keyed }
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

/** A package that another package ships inside its own `node_modules`, which no lockfile entry names. */
interface BundledPackage {
  /** Its declared licence. */
  readonly licence: string
  /** The `name@version` of each installed package that ships it. */
  readonly hosts: Set<string>
}

/** What pnpm's virtual store holds: each installed package's licence, and what the store makes ambiguous. */
interface StoreContents {
  /** The declared licence of each installed package, keyed by `name@version`. */
  readonly licences: Map<string, string>
  /**
   * The packages installed packages bundle (`bundledDependencies`), keyed by `name@version`: pnpm unpacks them inside
   * their host's own directory, under its `node_modules`, and the lockfile has no entry for them (#207).
   */
  readonly bundled: Map<string, BundledPackage>
  /** One line per `name@version` installed twice with different licences, and per store entry, link or package directory the store leaves unread. */
  readonly problems: string[]
}

/** The folder pnpm keeps inside its virtual store for hoisted links; it is not a store entry. */
const HOISTED_LINKS = 'node_modules'

/**
 * Read every package manifest in pnpm's virtual store. Each store entry is a directory holding its own package as a
 * directory and its dependencies as links to other entries, so links are not read; the hoisting folder holds links
 * only, and any directory in it is read as a package too. Anything that would leave an installed package unread is a
 * problem instead: a store entry or scope folder that is a link, an entry with no package directory of its own, and a
 * package directory without a manifest. A link in place of an entry's own package beside another real package
 * directory looks like a dependency link, so only an entry with no real package directory at all shows it. Each
 * package's own `node_modules` is read too, at any depth: a real package directory there is one the package bundles.
 * @param store - the virtual store directory.
 * @returns the licences, the bundled packages and the problems.
 */
function readStore(store: string): StoreContents {
  const licences = new Map<string, string>()
  const bundled = new Map<string, BundledPackage>()
  const problems: string[] = []
  const readBundled = (dir: string, host: string): void => {
    for (const nested of packageDirectories(join(dir, 'node_modules'))) {
      const path = join(nested, 'package.json')
      if (!existsSync(path)) {
        problems.push(`${nested}: a directory inside ${host}'s own node_modules without a package.json, so a package it may bundle cannot be judged`)
        continue
      }
      const manifest = installedManifest.safeParse(JSON.parse(readFileSync(path, 'utf8')))
      if (!manifest.success) {
        problems.push(`${path}: a manifest ${host} bundles without a name and version, so its licence cannot be judged`)
        continue
      }
      const id = `${manifest.data.name}@${manifest.data.version}`
      const licence = declaredLicence(manifest.data)
      const earlier = bundled.get(id)
      if (earlier !== undefined && earlier.licence !== licence) problems.push(`${id}: bundled twice, declaring ${earlier.licence} and ${licence}`)
      const entry = earlier ?? { licence, hosts: new Set<string>() }
      entry.hosts.add(host)
      bundled.set(id, entry)
      readBundled(nested, host)
    }
  }
  const read = (dir: string): void => {
    const path = join(dir, 'package.json')
    if (!existsSync(path)) {
      problems.push(`${dir}: a package directory in pnpm's store without a package.json, so its licence cannot be judged`)
      return
    }
    const manifest = installedManifest.safeParse(JSON.parse(readFileSync(path, 'utf8')))
    if (!manifest.success) {
      problems.push(`${path}: an installed manifest without a name and version, so its licence cannot be judged`)
      return
    }
    const id = `${manifest.data.name}@${manifest.data.version}`
    const licence = declaredLicence(manifest.data)
    const earlier = licences.get(id)
    if (earlier !== undefined && earlier !== licence) problems.push(`${id}: installed twice, declaring ${earlier} and ${licence}`)
    licences.set(id, earlier ?? licence)
    readBundled(dir, id)
  }
  const realDirectories = (dir: string): string[] =>
    readdirSync(dir).map(name => join(dir, name)).filter(path => lstatSync(path).isDirectory())
  // The package directories in a node_modules folder; pnpm always writes a scope folder as a directory. A dot folder,
  // such as `.bin` or a tool's `.cache`, holds no package.
  function packageDirectories(modules: string): string[] {
    if (!existsSync(modules)) return []
    return readdirSync(modules).filter(name => !name.startsWith('.')).flatMap((name) => {
      const path = join(modules, name)
      const kind = lstatSync(path)
      if (!name.startsWith('@')) return kind.isDirectory() ? [path] : []
      if (kind.isSymbolicLink()) problems.push(`${path}: a link where pnpm's store holds a scope folder, so the packages behind it are not judged`)
      return kind.isDirectory() ? realDirectories(path) : []
    })
  }
  for (const name of existsSync(store) ? readdirSync(store) : []) {
    const entry = join(store, name)
    if (name === HOISTED_LINKS) {
      packageDirectories(entry).forEach(read)
      continue
    }
    const kind = lstatSync(entry)
    if (kind.isSymbolicLink()) {
      problems.push(`${entry}: a link where pnpm's store holds a directory, so the packages behind it are not judged`)
      continue
    }
    if (!kind.isDirectory()) continue
    const own = packageDirectories(join(entry, 'node_modules'))
    if (own.length === 0) problems.push(`${entry}: a store entry with no package directory of its own, only links, so its package is not judged`)
    own.forEach(read)
  }
  return { licences, bundled, problems }
}

/**
 * The licence of every package installed in pnpm's virtual store, keyed by `name@version`.
 * @param store - the virtual store directory.
 * @returns the declared licence of each installed package.
 */
export function installedLicences(store: string): Map<string, string> {
  return readStore(store).licences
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

/** What the dependency check reads from one pnpm root: its lockfile and what this machine installed. */
interface RootState {
  /** The pnpm root, relative to the repository root. */
  readonly dir: string
  /** The root's lockfile, relative to the repository root. */
  readonly lockfile: string
  /** Each locked package by `name@version`, with whether it is platform-only. */
  readonly locked: ReadonlyMap<string, { readonly platformOnly: boolean }>
  /** The `name@version` of each package pnpm skipped on this machine. */
  readonly skipped: ReadonlySet<string>
  /** The declared licence of each installed package, by `name@version`; a package pnpm left behind is not one. */
  readonly installed: ReadonlyMap<string, string>
  /** The packages the installed packages bundle, with the hosts among them that ship each. */
  readonly bundled: ReadonlyMap<string, BundledPackage>
  /** How many packages pnpm left in its store that its record of the install no longer lists. */
  readonly leftBehind: number
  /** The store's record of the install (`lock.yaml` in the virtual store), relative to the repository root, when it is missing or unreadable. */
  readonly missingRecord?: string
  /** What leaves the root's licences ambiguous: two lockfile entries naming one id, a package installed twice with different licences, or anything in the store the gate cannot read. */
  readonly problems: readonly string[]
}

/** What the dependency check reads from a repository: the policy and each pnpm root. */
interface DependencyState {
  readonly policy: LicenceAllowlist
  readonly roots: readonly RootState[]
}

/**
 * The command that installs a pnpm root.
 * @param dir - the root, relative to the repository root.
 * @returns the command to print.
 */
function installCommand(dir: string): string {
  return dir === '.' ? 'pnpm install' : `pnpm --dir ${dir} install --frozen-lockfile`
}

/**
 * Read one pnpm root's lockfile and install, or say what is missing.
 * @param root - the repository root.
 * @param dir - the pnpm root, relative to the repository root.
 * @returns the state, or the one message that stops the check.
 */
function readRootState(root: string, dir: string): RootState | string {
  const lockPath = dir === '.' ? LOCKFILE : `${dir}/${LOCKFILE}`
  if (!existsSync(join(root, lockPath))) return `${lockPath}: missing, so the dependencies cannot be read`
  const modulesFile = join(root, dir, 'node_modules', '.modules.yaml')
  if (!existsSync(modulesFile)) return `${dir === '.' ? '' : `${dir}/`}node_modules: the dependencies are not installed; run ${installCommand(dir)}`
  const lock = lockfile.parse(yaml.load(readFileSync(join(root, lockPath), 'utf8')))
  const platformOnly = platformOnlyPackages(lock)
  const locked = new Map<string, { platformOnly: boolean }>()
  const lockedBy = new Map<string, string>()
  const problems: string[] = []
  for (const [key, entry] of Object.entries(lock.packages ?? {})) {
    const { name, version } = lockfilePackage(key, entry?.version)
    const id = `${name}@${version}`
    const bare = key.replace(/\(.*$/, '')
    const earlier = lockedBy.get(id)
    // A tarball entry's recorded version could name a registry package's id, and the two would share one judgement.
    if (earlier !== undefined && earlier !== bare) {
      const [tarball, other] = earlier === id ? [bare, earlier] : [earlier, bare]
      problems.push(`${lockPath}: ${tarball} records version ${version}, so it and ${other} both name ${id}, and their licences cannot be told apart`)
    }
    lockedBy.set(id, earlier ?? bare)
    locked.set(id, { platformOnly: (locked.get(id)?.platformOnly ?? false) || platformOnly.has(bare) })
  }
  const modules = modulesState.parse(yaml.load(readFileSync(modulesFile, 'utf8')))
  const skipped = new Set((modules.skipped ?? []).map(id => id.replace(/\(.*$/, '')))
  const storeDir = join(dir, 'node_modules', modules.virtualStoreDir ?? '.pnpm')
  const store = readStore(join(root, storeDir))
  // pnpm keeps a package an earlier install needed in its store until it ages out, and neither `pnpm install` nor
  // `pnpm prune` removes it; its record of the install lists only what the install reaches, so the rest is skipped.
  const recordPath = join(storeDir, CURRENT_LOCKFILE)
  const record = existsSync(join(root, recordPath)) ? lockfile.safeParse(yaml.load(readFileSync(join(root, recordPath), 'utf8'))) : undefined
  if (record?.success !== true) return { dir, lockfile: lockPath, locked, skipped, installed: store.licences, bundled: store.bundled, leftBehind: 0, missingRecord: recordPath, problems: [...problems, ...store.problems] }
  const reached = new Set(Object.entries(record.data.packages ?? {}).map(([key, entry]) => {
    const { name, version } = lockfilePackage(key, entry?.version)
    return `${name}@${version}`
  }))
  const installed = new Map([...store.licences].filter(([id]) => reached.has(id) || locked.has(id)))
  // A package bundled only by packages the install left behind is left behind with them.
  const bundled = new Map([...store.bundled].flatMap(([id, entry]) => {
    const hosts = new Set([...entry.hosts].filter(host => installed.has(host)))
    return hosts.size === 0 ? [] : [[id, { licence: entry.licence, hosts }] as const]
  }))
  return { dir, lockfile: lockPath, locked, skipped, installed, bundled, leftBehind: store.licences.size - installed.size, problems: [...problems, ...store.problems] }
}

/**
 * The pnpm roots present in a repository: the root workspace, and each separate root whose `package.json` exists.
 * @param root - the repository root.
 * @returns the roots, relative to the repository root.
 */
export function presentRoots(root: string): string[] {
  return LOCKFILE_ROOTS.filter(dir => dir === '.' || existsSync(join(root, dir, 'package.json')))
}

/**
 * Read the policy and every pnpm root, or say what is missing.
 * @param root - the repository root.
 * @param dirs - the pnpm roots to read.
 * @returns the state, or the messages that stop the check.
 */
function readDependencyState(root: string, dirs: readonly string[]): DependencyState | string[] {
  if (!existsSync(join(root, ALLOWLIST_PATH))) return [`${ALLOWLIST_PATH}: missing, so no licence is allowed`]
  const policy = readLicenceAllowlist(join(root, ALLOWLIST_PATH))
  const read = dirs.map(dir => readRootState(root, dir))
  const missing = read.filter(each => typeof each === 'string')
  return missing.length > 0 ? missing : { policy, roots: read.filter(each => typeof each !== 'string') }
}

/**
 * Whether a root's package needs a recorded licence: it is platform-only there, or this machine skipped it there.
 * @param state - the root's state.
 * @param id - the package's `name@version`.
 * @returns whether `platforms` must record it.
 */
function needsRecord(state: RootState, id: string): boolean {
  return state.locked.get(id)?.platformOnly === true || state.skipped.has(id)
}

/**
 * The `name@version` of each package some root needs a record for.
 * @param state - the dependency state.
 * @returns the ids.
 */
function recordsNeeded(state: DependencyState): Set<string> {
  return new Set(state.roots.flatMap(each => [...each.locked.keys()].filter(id => needsRecord(each, id))))
}

/**
 * The licence violations of the pnpm roots' dependencies: each lockfile package that is neither installed nor skipped,
 * each platform-only or skipped package with no recorded licence or a record that differs from its installed
 * manifest, each package whose licence is not allowed and has no exception, each exception that no longer matches (its
 * package is in no lockfile, declares other terms, or no longer needs it) and each record no root needs. A package pnpm
 * left in its store that its record of the install no longer lists is not a dependency: it is skipped and counted.
 * @param root - the repository root, holding each root's lockfile and installed `node_modules`.
 * @param dirs - the pnpm roots to read, relative to the repository root; by default every root present.
 * @param note - receives one line per root that had packages skipped.
 * @returns one message per violation; empty when every dependency's licence is allowed or excepted.
 */
export function dependencyLicenceErrors(root: string, dirs: readonly string[] = presentRoots(root), note: (line: string) => void = () => {}): string[] {
  const state = readDependencyState(root, dirs)
  if (Array.isArray(state)) return state
  const { policy } = state
  const allowed = new Set(policy.licences)
  const needed = recordsNeeded(state)

  const errors = new Set<string>()
  const exceptions = new Map<string, z.infer<typeof exception>>()
  for (const entry of policy.exceptions) {
    const id = `${entry.package}@${entry.version}`
    if (exceptions.has(id)) errors.add(`${ALLOWLIST_PATH}: ${id} is listed twice`)
    exceptions.set(id, entry)
  }
  const installedAnywhere = (id: string): string | undefined => state.roots.map(each => each.installed.get(id)).find(licence => licence !== undefined)
  const lockedAnywhere = new Set<string>()
  const bundledAnywhere = new Set<string>()
  /**
   * Judge one package's licence against the allowed list and its exception. An exception names a package by name and
   * version wherever it is installed, so one exception covers it both in a lockfile and bundled inside another package.
   * @param id - the package's `name@version`.
   * @param licence - its declared licence.
   * @param where - how a bundled package is reached, or nothing for one a lockfile names.
   */
  const judge = (id: string, licence: string, where: string): void => {
    const excepted = exceptions.get(id)
    if (licenceAllowed(licence, allowed)) {
      if (excepted !== undefined) errors.add(`${id}: declares ${licence}, which is allowed, so its exception in ${ALLOWLIST_PATH} is not needed`)
    } else if (excepted === undefined) {
      errors.add(`${id}${where}: declares ${licence}, which is not an allowed licence; add an exception with its reason to ${ALLOWLIST_PATH}, or drop the package`)
    } else if (excepted.licence !== licence) {
      errors.add(`${id}${where}: declares ${licence}, but its exception in ${ALLOWLIST_PATH} records ${excepted.licence}; review the new terms`)
    }
  }
  for (const each of state.roots) {
    for (const problem of each.problems) errors.add(problem)
    const modules = `${each.dir === '.' ? '' : `${each.dir}/`}node_modules`
    if (each.leftBehind > 0) note(`${modules}: skipped ${String(each.leftBehind)} package(s) pnpm left in its store that the install no longer reaches`)
    const unmapped = [...each.installed.keys()].filter(id => !each.locked.has(id))
    if (each.missingRecord !== undefined) {
      const named = `${unmapped.slice(0, 3).join(', ')}${unmapped.length > 3 ? ', …' : ''}`
      if (unmapped.length > 0) errors.add(`${modules}: ${String(unmapped.length)} installed package(s) that no entry in ${each.lockfile} maps to (${named}), and pnpm's record of the install, ${each.missingRecord}, is missing or unreadable, so they cannot be told from packages pnpm left behind; remove ${modules} and run ${installCommand(each.dir)}`)
    } else {
      for (const id of unmapped) errors.add(`${id}: installed under ${modules}, but no entry in ${each.lockfile} maps to it, so its licence is not judged; run ${installCommand(each.dir)}`)
    }
    for (const id of each.locked.keys()) {
      lockedAnywhere.add(id)
      const recorded = policy.platforms[id]
      let licence = each.installed.get(id)
      if (needsRecord(each, id)) {
        if (recorded === undefined) {
          errors.add(`${id}: pnpm installs it only on some platforms, and ${ALLOWLIST_PATH} records no licence for it under platforms; run the gate with --record`)
          continue
        }
        const declared = licence ?? installedAnywhere(id)
        if (declared !== undefined && declared !== recorded) {
          errors.add(`${id}: declares ${declared}, but ${ALLOWLIST_PATH} records ${recorded} under platforms; review the new terms and run the gate with --record`)
          continue
        }
        licence = recorded
      } else if (recorded !== undefined && !needed.has(id)) {
        errors.add(`${ALLOWLIST_PATH}: ${id} is installed on every platform, so its record under platforms is not needed; run the gate with --record`)
      }
      if (licence === undefined) {
        errors.add(`${id}: in ${each.lockfile} but not installed; run ${installCommand(each.dir)}`)
        continue
      }
      judge(id, licence, '')
    }
    for (const [id, { licence, hosts }] of each.bundled) {
      bundledAnywhere.add(id)
      judge(id, licence, ` (bundled inside ${[...hosts].sort().join(', ')}, which ${hosts.size === 1 ? 'ships' : 'ship'} it in ${hosts.size === 1 ? 'its' : 'their'} own node_modules)`)
    }
  }
  const lockfiles = state.roots.map(each => each.lockfile).join(', ')
  for (const id of exceptions.keys()) {
    // An exception a bundled package needs is not stale, though no lockfile names it.
    if (!lockedAnywhere.has(id) && !bundledAnywhere.has(id)) errors.add(`${ALLOWLIST_PATH}: the exception for ${id} names no package in ${lockfiles}; remove it`)
  }
  for (const id of Object.keys(policy.platforms)) {
    if (!lockedAnywhere.has(id)) errors.add(`${ALLOWLIST_PATH}: the record for ${id} under platforms names no package in ${lockfiles}; run the gate with --record`)
  }
  return [...errors]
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
  const state = readDependencyState(root, presentRoots(root))
  if (Array.isArray(state)) throw new Error(state.join('\n'))
  const installedAnywhere = (id: string): string | undefined => state.roots.map(each => each.installed.get(id)).find(licence => licence !== undefined)
  const records: Record<string, string> = {}
  let added = 0
  for (const id of [...recordsNeeded(state)].sort()) {
    const kept = state.policy.platforms[id]
    if (kept !== undefined && (installedAnywhere(id) ?? kept) === kept) {
      records[id] = kept
      continue
    }
    records[id] = installedAnywhere(id) ?? await registryLicence(id)
    added++
  }
  const dropped = Object.keys(state.policy.platforms).filter(id => !(id in records)).length
  const path = join(root, ALLOWLIST_PATH)
  const raw = readFileSync(path, 'utf8')
  writeFileSync(path, `${JSON.stringify({ ...state.policy, platforms: records }, null, 2)}${raw.endsWith('\n') ? '\n' : ''}`)
  return { added, dropped }
}

/**
 * The pnpm arguments that install a separate root for the gate: from the pnpm store only, with the lockfile as it is,
 * without running any dependency's install script and without loading the root's `.pnpmfile.cjs`.
 * @param dir - the root's directory, relative to the repository root.
 * @returns the arguments after `pnpm`.
 */
export function sideRootInstall(dir: string): string[] {
  return ['--dir', dir, 'install', '--frozen-lockfile', '--offline', '--ignore-scripts', '--ignore-pnpmfile']
}

/** What a pnpm run ended with: its exit status, and what it printed on stdout and stderr together. */
export interface PnpmRun {
  readonly status: number | null
  readonly output: string
  /** Why pnpm could not run or finish, such as a missing binary or a signal, when it did not exit by itself. */
  readonly error?: string
}

/** One separate root the gate tried to install, and the lines its report carries when the install failed. */
export interface SideRootInstall {
  readonly dir: string
  readonly errors: readonly string[]
}

/** The pnpm errors of a store that lacks a package or its metadata, which an offline install cannot fetch. */
const STORE_MISSES = ['ERR_PNPM_NO_OFFLINE_TARBALL', 'ERR_PNPM_NO_OFFLINE_META']

/**
 * The report lines of a failed offline install: pnpm's own error lines, from stdout and stderr alike, or its last lines
 * when none names an error; and, when the store lacks what the root locks, the one online install that fills it.
 * @param dir - the root, relative to the repository root.
 * @param run - how the install ended.
 * @returns the lines; empty when the install succeeded.
 */
export function sideRootInstallErrors(dir: string, run: PnpmRun): string[] {
  if (run.status === 0) return []
  // pnpm colours its output when the environment asks for it; the codes are not part of what it said.
  const lines = run.output.replace(/\u001b\[[0-9;]*m/gu, '').split('\n').map(line => line.trim()).filter(line => line !== '')
  const named = lines.filter(line => line.includes('ERR_PNPM_'))
  const said = [...new Set(named.length > 0 ? named : lines.slice(-3))]
  const errors = said.map(line => `${dir}: the offline install failed: ${line}`)
  if (run.error !== undefined) errors.unshift(`${dir}: the offline install did not finish: ${run.error}`)
  else if (errors.length === 0) errors.push(`${dir}: the offline install failed with status ${String(run.status)} and printed nothing`)
  if (STORE_MISSES.some(code => run.output.includes(code))) {
    errors.push(`${dir}: the pnpm store lacks packages this root locks, and an offline install cannot fetch them; run pnpm --dir ${dir} install --frozen-lockfile --ignore-scripts --ignore-pnpmfile once while online, which fills the store`)
  }
  return errors
}

/**
 * Install each present separate root that has no `node_modules`, with {@link sideRootInstall}. A failed install leaves no
 * `.modules.yaml`, so {@link dependencyLicenceErrors} then reports the root as not installed; the install's own errors
 * come back here, as {@link sideRootInstallErrors} words them.
 * @param root - the repository root.
 * @param run - runs `pnpm` with the given arguments from the repository root and says how it ended.
 * @returns each directory it tried to install, with the lines a failed install adds to the report.
 */
export function installSideRoots(root: string, run: (args: readonly string[]) => PnpmRun): SideRootInstall[] {
  const missing = presentRoots(root).filter(dir => dir !== '.' && !existsSync(join(root, dir, 'node_modules', '.modules.yaml')))
  return missing.map(dir => ({ dir, errors: sideRootInstallErrors(dir, run(sideRootInstall(dir))) }))
}

/**
 * Report each tracked `pnpm-lock.yaml` whose directory is not in {@link LOCKFILE_ROOTS}. A path with a `tests` or
 * `fixtures` segment is a test fixture and is not reported.
 * @param root - the repository root, a git checkout.
 * @returns one line per unread lockfile.
 */
export function unreadLockfileErrors(root: string): string[] {
  const listed = new Set<string>(LOCKFILE_ROOTS)
  return git(root, ['ls-files', '-z', '--', ':(glob)**/pnpm-lock.yaml']).split('\0')
    .filter(path => path !== '' && !path.split('/').some(part => part === 'tests' || part === 'fixtures'))
    .filter(path => !listed.has(posix.dirname(path)))
    .map(path => `${path}: a pnpm root the licence gate does not read; add ${posix.dirname(path)} to LOCKFILE_ROOTS in ${GATE_PATH}`)
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = repositoryRoot(process.cwd())
  const installErrors = installSideRoots(root, (args) => {
    console.log(`gates:licence: installing ${args[1] ?? ''} from its lockfile and the pnpm store, offline, without install scripts`)
    // pnpm prints some of its errors on stdout, so both streams are kept for the report.
    const result = spawnSync('pnpm', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 })
    const stopped = result.error?.message ?? (result.signal === null ? undefined : `pnpm was stopped by ${result.signal}`)
    return { status: result.status, output: `${result.stdout ?? ''}\n${result.stderr ?? ''}`, ...stopped === undefined ? {} : { error: stopped } }
  }).flatMap(each => each.errors)
  if (process.argv.includes('--record')) {
    for (const error of installErrors) console.error(`gates:licence: ${error}`)
    const { added, dropped } = await recordPlatformLicences(root)
    console.log(`gates:licence: recorded ${String(added)} platform licence(s) and dropped ${String(dropped)} in ${ALLOWLIST_PATH}`)
  } else {
    const errors = [...installErrors, ...licenceErrors(root), ...unreadLockfileErrors(root), ...dependencyLicenceErrors(root, undefined, line => { console.log(`gates:licence: ${line}`) })]
    for (const error of errors) console.error(`gates:licence: ${error}`)
    if (errors.length === 0) console.log('gates:licence: every package under delorun/ and the root LICENSE are MIT, and every dependency of every pnpm root has an allowed or excepted licence')
    process.exitCode = errors.length === 0 ? 0 : 1
  }
}
