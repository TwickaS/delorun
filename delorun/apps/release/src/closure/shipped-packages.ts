/**
 * The external npm packages a release ships, read from the repository's `pnpm-lock.yaml` before any build: the
 * production dependency closure of `closure.json`'s deploy root (`@delorun/runtime-closure`), which the recipe deploys
 * as each platform's runtime closure, and of every plugin pack the release builds, chosen as `packs.ts` chooses them
 * (`./plugin-set.ts`), and of each package the browser builds embed, wherever a workspace package declares it (in any
 * dependency section, since a bundle takes its code from `devDependencies` too). A pack's walk stops at the packages
 * `closure.json` names in `packExternals`, because the client fetches those from the npm registry and the pack does
 * not carry them. Workspace packages are followed but not listed:
 * they are Delorun's or upstream's own code. Every platform build the lockfile resolves is listed, whatever the
 * release's platforms, so the list is the same on every machine; `platformSpecific` marks a build that declares an
 * operating system, processor or C library, which pnpm installs only on a matching machine.
 *
 * {@link shippedNotices} attaches each package's declared licence and refuses a licence-gate exception that calls a
 * shipped package development-only. `scripts/gen-third-party-notices.ts` runs this module's command line
 * (`--json --bundled <names>`) and renders the rows into `THIRD_PARTY_NOTICES.md`, so upstream's generator imports no
 * Delorun code. The release SBOM (`../sbom/spdx.ts`) remains the record of what one built archive holds.
 *
 * @module @delorun/release/closure/shipped-packages
 */
import { readFileSync } from 'node:fs'
import { join, posix, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { ALLOWLIST_PATH, installedLicences, readLicenceAllowlist, type LicenceAllowlist } from '@delorun/tools/src/checks/gates/licence.ts'
import { parse as parseYaml } from 'yaml'
import { licenceTexts, SPDX_TEXTS_DIR, storePackageDirectories } from './licence-texts.ts'
import { packCandidates, readWorkspacePackages, selectClosurePackages } from './plugin-set.ts'

/** One external package version a release ships. */
export interface ShippedPackage {
  readonly name: string
  readonly version: string
  /** Whether the lockfile entry declares `os`, `cpu` or `libc`, so pnpm skips it on another machine. */
  readonly platformSpecific: boolean
}

/** The lockfile fields the walk reads. */
export interface ShippedLockfile {
  readonly importers: Readonly<Record<string, LockfileImporter>>
  readonly packages?: Readonly<Record<string, { readonly os?: readonly string[], readonly cpu?: readonly string[], readonly libc?: readonly string[], readonly version?: string }>>
  readonly snapshots?: Readonly<Record<string, LockfileSnapshot>>
}

interface LockfileImporter {
  readonly dependencies?: Readonly<Record<string, { readonly version: string }>>
  readonly devDependencies?: Readonly<Record<string, { readonly version: string }>>
  readonly optionalDependencies?: Readonly<Record<string, { readonly version: string }>>
}

interface LockfileSnapshot {
  readonly dependencies?: Readonly<Record<string, string>>
  readonly optionalDependencies?: Readonly<Record<string, string>>
}

/** What one walk found: the external snapshots it reached and the workspace importers it passed through. */
interface Walk {
  readonly snapshots: Set<string>
  readonly importers: Set<string>
}

/**
 * The snapshot key a dependency resolves to: `name@version`, or the version itself when the dependency is an alias
 * (`real@version`, as `@openai/codex-<platform>` is).
 * @param name - the dependency's name.
 * @param version - its resolved version, with any peer suffix.
 * @returns the snapshot key.
 */
function snapshotKey(name: string, version: string): string {
  return /^@?[^@(]+@/u.test(version) ? version : `${name}@${version}`
}

/**
 * The `packages` key of a snapshot key: the snapshot key without its peer suffix.
 * @param key - the snapshot key.
 * @returns the package key.
 */
function packageKey(key: string): string {
  const peers = key.indexOf('(')
  return peers === -1 ? key : key.slice(0, peers)
}

/**
 * Split a package key into name and version. The version an entry records itself, as a tarball dependency's does,
 * wins over the key's.
 * @param key - the key under the lockfile's `packages`.
 * @param recorded - the entry's own `version` field.
 * @returns the name and version.
 */
function nameAndVersion(key: string, recorded: string | undefined): { name: string, version: string } {
  const at = key.indexOf('@', 1)
  return { name: key.slice(0, at), version: recorded ?? key.slice(at + 1) }
}

/**
 * Walk the production closure (`dependencies` and `optionalDependencies`) of workspace importers, and of single
 * dependencies an importer declares in any section.
 * @param lock - the parsed lockfile.
 * @param roots - repository-relative importer directories to start from.
 * @param stop - names whose packages the walk neither lists nor enters.
 * @param entries - single dependencies to start from: an importer directory and a dependency name it declares.
 * @returns the snapshots and importers reached.
 * @throws Error when a root or a linked workspace package has no importer, or a resolved version has no snapshot.
 */
function walk(lock: ShippedLockfile, roots: readonly string[], stop: (name: string) => boolean, entries: readonly (readonly [string, string])[] = []): Walk {
  const found: Walk = { snapshots: new Set(), importers: new Set() }
  const pending: { readonly name: string, readonly version: string, readonly from: string }[] = []
  const enterImporter = (dir: string): void => {
    if (found.importers.has(dir)) return
    const importer = lock.importers[dir]
    if (importer === undefined) throw new Error(`pnpm-lock.yaml has no importer ${dir}`)
    found.importers.add(dir)
    for (const section of [importer.dependencies, importer.optionalDependencies]) {
      for (const [name, entry] of Object.entries(section ?? {})) pending.push({ name, version: entry.version, from: dir })
    }
  }
  for (const root of roots) enterImporter(root)
  for (const [dir, name] of entries) {
    const importer = lock.importers[dir]
    const entry = importer?.dependencies?.[name] ?? importer?.optionalDependencies?.[name] ?? importer?.devDependencies?.[name]
    if (entry !== undefined) pending.push({ name, version: entry.version, from: dir })
  }
  while (pending.length > 0) {
    const { name, version, from } = pending.pop()!
    if (stop(name)) continue
    if (version.startsWith('link:')) {
      enterImporter(posix.normalize(posix.join(from, version.slice('link:'.length))))
      continue
    }
    const key = snapshotKey(name, version)
    if (found.snapshots.has(key)) continue
    const snapshot = lock.snapshots?.[key]
    if (snapshot === undefined) throw new Error(`pnpm-lock.yaml resolves ${name} to ${version}, which has no snapshot`)
    found.snapshots.add(key)
    for (const section of [snapshot.dependencies, snapshot.optionalDependencies]) {
      for (const [dependency, resolved] of Object.entries(section ?? {})) pending.push({ name: dependency, version: resolved, from })
    }
  }
  return found
}

/**
 * Whether a name matches one of `closure.json`'s `packExternals` patterns, where a trailing `*` matches any rest.
 * @param name - a package name.
 * @param patterns - the patterns.
 * @returns whether it matches.
 */
export function matchesPackExternal(name: string, patterns: readonly string[]): boolean {
  return patterns.some(pattern => (pattern.endsWith('*') ? name.startsWith(pattern.slice(0, -1)) : name === pattern))
}

/**
 * The external packages the lockfile resolves for the deploy root and the packs, one entry per name and version.
 * @param lock - the parsed lockfile.
 * @param closureRoot - the deploy root's importer directory.
 * @param importerNames - each workspace importer's package name, by directory.
 * @param packs - each pack's importer directory, given the package names the closure carries.
 * @param packExternals - `closure.json`'s `packExternals` patterns.
 * @param bundled - the names of the external packages the browser builds embed.
 * @returns the packages, sorted by name and version.
 */
export function shippedFromLockfile(
  lock: ShippedLockfile,
  closureRoot: string,
  importerNames: ReadonlyMap<string, string>,
  packs: (carried: ReadonlySet<string>) => readonly string[],
  packExternals: readonly string[],
  bundled: ReadonlySet<string> = new Set(),
): ShippedPackage[] {
  const closure = walk(lock, [closureRoot], () => false)
  const carried = new Set<string>()
  for (const key of closure.snapshots) carried.add(nameAndVersion(packageKey(key), undefined).name)
  for (const dir of closure.importers) {
    const name = importerNames.get(dir)
    if (name !== undefined) carried.add(name)
  }
  const packWalk = walk(lock, packs(carried), name => matchesPackExternal(name, packExternals))
  const declared = Object.entries(lock.importers).flatMap(([dir, importer]) =>
    [importer.dependencies, importer.devDependencies, importer.optionalDependencies].flatMap(section =>
      Object.keys(section ?? {}).filter(name => bundled.has(name)).map(name => [dir, name] as const)))
  const bundleWalk = walk(lock, [], () => false, declared)
  const result = new Map<string, ShippedPackage>()
  for (const key of [...closure.snapshots, ...packWalk.snapshots, ...bundleWalk.snapshots]) {
    const base = packageKey(key)
    const entry = lock.packages?.[base]
    const { name, version } = nameAndVersion(base, entry?.version)
    const platformSpecific = entry?.os !== undefined || entry?.cpu !== undefined || entry?.libc !== undefined
    result.set(`${name}@${version}`, { name, version, platformSpecific })
  }
  return [...result.values()].sort((a, b) => (a.name === b.name ? (a.version < b.version ? -1 : 1) : (a.name < b.name ? -1 : 1)))
}

/**
 * The external packages the release ships, for the repository at `root`.
 * @param root - the repository root.
 * @param bundled - the names of the external packages the browser builds embed.
 * @returns the packages, sorted by name and version.
 * @throws Error when the lockfile does not describe the deploy root or a pack.
 */
export function shippedPackages(root: string, bundled: ReadonlySet<string>): ShippedPackage[] {
  const recipe = JSON.parse(readFileSync(join(root, 'delorun/apps/release/closure.json'), 'utf8')) as { deployRoot: string, packExternals?: readonly string[] }
  const packages = readWorkspacePackages(root)
  const lock = parseYaml(readFileSync(join(root, 'pnpm-lock.yaml'), 'utf8')) as ShippedLockfile
  const importerNames = new Map(Object.keys(lock.importers).flatMap(dir => {
    const name = readName(root, dir)
    return name === undefined ? [] : [[dir, name] as const]
  }))
  const closureDir = [...importerNames].find(([, name]) => name === recipe.deployRoot)?.[0]
  if (closureDir === undefined) throw new Error(`pnpm-lock.yaml has no importer for ${recipe.deployRoot}`)
  const selection = selectClosurePackages(packages)
  return shippedFromLockfile(lock, closureDir, importerNames, carried => packCandidates(packages, selection, carried).map(each => each.dir), recipe.packExternals ?? [], bundled)
}

function readName(root: string, dir: string): string | undefined {
  try {
    return (JSON.parse(readFileSync(join(root, dir, 'package.json'), 'utf8')) as { name?: string }).name
  } catch {
    // An importer without a manifest on disk (a removed member the lockfile still lists) names nothing.
    return undefined
  }
}

/** One external package version a release ships, with the licence its manifest declares. */
export interface ShippedRow {
  readonly name: string
  readonly version: string
  readonly license: string
}

/**
 * Attach a licence to every shipped package: the licence gate's record for a platform-only package, which pnpm
 * installs only on some machines, and the installed manifest's for any other. `gates:licence` checks that each record
 * equals the manifest wherever the package is installed, so every machine gives the same rows.
 * @param shipped - the shipped packages.
 * @param platforms - the licence gate's recorded licences of platform-only packages, keyed `name@version`.
 * @param installed - the installed manifests' declared licences, keyed `name@version`.
 * @returns the rows, in the order given.
 * @throws Error when a shipped package has neither a record nor an installed manifest.
 */
export function shippedRows(shipped: readonly ShippedPackage[], platforms: Readonly<Record<string, string>>, installed: ReadonlyMap<string, string>): ShippedRow[] {
  return shipped.map((pkg) => {
    const id = `${pkg.name}@${pkg.version}`
    const license = platforms[id] ?? installed.get(id)
    if (license === undefined) throw new Error(`cannot read the licence of shipped ${id}; run pnpm install, or record it with licence.ts --record`)
    return { name: pkg.name, version: pkg.version, license }
  })
}

/**
 * Refuse a licence-gate exception that calls a package development-only while a release ships it, so an exception's
 * reason cannot outlive a package moving into the product.
 * @param rows - the shipped packages.
 * @param exceptions - the licence gate's exceptions.
 * @throws Error when a shipped package's exception has scope `development`.
 */
export function assertShippedExceptionScopes(rows: readonly ShippedRow[], exceptions: LicenceAllowlist['exceptions']): void {
  const development = new Set(exceptions.filter(each => each.scope === 'development').map(each => `${each.package}@${each.version}`))
  const wrong = rows.map(row => `${row.name}@${row.version}`).filter(id => development.has(id))
  if (wrong.length > 0) throw new Error(`a Delorun release ships ${wrong.join(', ')}, but ${wrong.length === 1 ? 'its exception' : 'their exceptions'} in ${ALLOWLIST_PATH} say development only; review the reason and set the scope to shipped`)
}

/**
 * The packages a release ships, each with its declared licence, after checking the licence gate's exception scopes and
 * that each installed one has a licence text the closure can carry (`./licence-texts.ts`).
 * @param root - the repository root, installed.
 * @param bundled - the names of the external packages the browser builds embed.
 * @returns the rows, sorted by name and version.
 * @throws Error when a licence cannot be read, an exception's scope is wrong, or a package has no licence text.
 */
export function shippedNotices(root: string, bundled: ReadonlySet<string>): ShippedRow[] {
  const allowlist = readLicenceAllowlist(join(root, ALLOWLIST_PATH))
  const store = join(root, 'node_modules', '.pnpm')
  const rows = shippedRows(shippedPackages(root, bundled), allowlist.platforms, installedLicences(store))
  assertShippedExceptionScopes(rows, allowlist.exceptions)
  const { problems } = licenceTexts(rows, storePackageDirectories(store), new Set(Object.keys(allowlist.platforms)), join(root, SPDX_TEXTS_DIR))
  if (problems.length > 0) throw new Error(`a Delorun release cannot carry the licence text of every package it ships:\n${problems.join('\n')}`)
  return rows
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href && process.argv.includes('--json')) {
  const at = process.argv.indexOf('--bundled')
  const bundled = new Set(at === -1 ? [] : (process.argv[at + 1] ?? '').split(',').filter(name => name !== ''))
  process.stdout.write(`${JSON.stringify(shippedNotices(resolve(import.meta.dirname, '../../../../..'), bundled))}\n`)
}
