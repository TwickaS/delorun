/**
 * The tree the check runner plans over: Delorun's packages under `delorun/apps` and `delorun/packages` with their tsconfig
 * programs, and upstream's packages under `packages/<group>` and `apps` with their dependencies, spec counts and
 * `security` ledger marks. The runner and the batch tool both read it here.
 *
 * @module @delorun/tools/checks/tree
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { MANIFEST_PATH, parseManifest } from '../fork-boundary.ts'
import { entriesOf, parseList, pathMatcher, SECURITY_CORE_LIST } from '../security-core.ts'
import { declaredBuildOutputs, REGISTRY_SPECS, SHAKE_COMMAND, withSecurityPackages, type ForkPackage, type ForkTree, type Program, type UpstreamPackage } from './plan.ts'
import { readWebSpecs } from './web.ts'

/** The `package.json` fields the tree reading uses. */
const ManifestSchema = z.object({
  name: z.string(),
  dependencies: z.record(z.string(), z.string()).optional(),
  devDependencies: z.record(z.string(), z.string()).optional(),
  peerDependencies: z.record(z.string(), z.string()).optional(),
  scripts: z.record(z.string(), z.string()).optional(),
  exports: z.unknown().optional(),
  files: z.array(z.string()).optional(),
})

const SPEC = /\.(?:spec|test)\.[cm]?[jt]sx?$/

/** An import of a Delorun package in a spec file, a subpath import included: its package name is group 1. */
const DELORUN_IMPORT = /(?:\bfrom\s*|\bimport\s*\(?\s*)['"](@delorun\/[^/'"]+)(?:\/[^'"]*)?['"]/gu

/**
 * The security-core list's expressions, one per path, and for each fork package that holds one of its paths the spec
 * files of other fork packages that import it ({@link ForkPackage.securityImporters}).
 * @param root - the repository root.
 * @param packages - the fork's packages.
 * @returns the expressions and the packages with their importers; none of either without a readable list.
 */
function withSecurityImporters(root: string, packages: readonly ForkPackage[]): { readonly securityCore: RegExp[], readonly packages: ForkPackage[] } {
  const file = join(root, SECURITY_CORE_LIST)
  const list = existsSync(file) ? parseList(readFileSync(file, 'utf8')).list : undefined
  if (list === undefined) return { securityCore: [], packages: [...packages] }
  const paths = entriesOf(list, 'security-core').flatMap(entry => entry.paths)
  const held = new Set(packages.filter(pkg => paths.some(path => path.startsWith(`${pkg.dir}/`))).map(pkg => pkg.name))
  const importers = new Map<string, string[]>()
  for (const pkg of packages) {
    for (const entry of testEntries(root, pkg.dir).filter(name => SPEC.test(name))) {
      const spec = `${pkg.dir}/tests/${entry}`
      for (const match of readFileSync(join(root, spec), 'utf8').matchAll(DELORUN_IMPORT)) {
        const name = match[1] ?? ''
        if (name === pkg.name || !held.has(name)) continue
        importers.set(name, [...new Set([...importers.get(name) ?? [], spec])])
      }
    }
  }
  return {
    securityCore: paths.map(pathMatcher),
    packages: packages.map(pkg => held.has(pkg.name) ? { ...pkg, securityImporters: (importers.get(pkg.name) ?? []).sort() } : pkg),
  }
}

/**
 * Parse a workspace package's manifest.
 * @param root - the repository root.
 * @param dir - the package's directory.
 * @returns its fields, or undefined when the directory has no `package.json`.
 */
function manifestOf(root: string, dir: string): z.infer<typeof ManifestSchema> | undefined {
  const path = join(root, dir, 'package.json')
  return existsSync(path) ? ManifestSchema.parse(JSON.parse(readFileSync(path, 'utf8'))) : undefined
}

/**
 * The subdirectories of a repository directory.
 * @param root - the repository root.
 * @param dir - the directory.
 * @returns their repository-relative paths, sorted; none when the directory does not exist.
 */
function children(root: string, dir: string): string[] {
  return existsSync(join(root, dir)) ? readdirSync(join(root, dir), { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => `${dir}/${entry.name}`).sort() : []
}

/**
 * The files under a package's `tests`.
 * @param root - the repository root.
 * @param dir - the package's directory.
 * @returns the relative entries; none without a `tests` directory.
 */
function testEntries(root: string, dir: string): string[] {
  const tests = join(root, dir, 'tests')
  return existsSync(tests) ? readdirSync(tests, { recursive: true, encoding: 'utf8' }) : []
}

/**
 * The tree's packages and programs, as the check runner reads them: Delorun's packages under `delorun/apps` and
 * `delorun/packages` with their tsconfig programs, and upstream's under `packages/<group>` and `apps`.
 * @param root - the repository root.
 * @returns the tree.
 */
export function readTree(root: string): ForkTree {
  const packages: ForkPackage[] = []
  const programs: Program[] = []
  for (const dir of [...children(root, 'delorun/apps'), ...children(root, 'delorun/packages')]) {
    const manifest = manifestOf(root, dir)
    if (manifest === undefined) continue
    const dependencies = Object.keys({ ...manifest.dependencies, ...manifest.devDependencies, ...manifest.peerDependencies })
    const ownWorkspace = existsSync(join(root, dir, 'pnpm-workspace.yaml'))
    packages.push({
      name: manifest.name,
      dir,
      forkDependencies: dependencies.filter(name => name.startsWith('@delorun/')),
      upstreamDependencies: dependencies.filter(name => name.startsWith('@deepseek-ai/')),
      ownWorkspace,
      dockerSpecs: testEntries(root, dir).some(entry => entry.endsWith('.docker.spec.ts')),
      buildOutputs: declaredBuildOutputs(manifest),
    })
    if (!ownWorkspace) programs.push(...readdirSync(join(root, dir)).filter(entry => /^tsconfig(\..+)?\.json$/.test(entry)).sort().map(file => ({ config: `${dir}/${file}` })))
  }
  const upstream: UpstreamPackage[] = []
  for (const dir of [...children(root, 'packages').flatMap(group => children(root, group)), ...children(root, 'apps')].sort()) {
    const manifest = manifestOf(root, dir)
    if (manifest === undefined) continue
    const upstreamOnly = (names: readonly string[]): string[] => names.filter(name => name.startsWith('@deepseek-ai/'))
    upstream.push({
      name: manifest.name,
      dir,
      dependencies: upstreamOnly(Object.keys({ ...manifest.dependencies, ...manifest.devDependencies, ...manifest.peerDependencies })),
      runtimeDependencies: upstreamOnly(Object.keys({ ...manifest.dependencies, ...manifest.peerDependencies })),
      specs: testEntries(root, dir).filter(entry => SPEC.test(entry)).length,
    })
  }
  const patches = existsSync(join(root, MANIFEST_PATH)) ? parseManifest(readFileSync(join(root, MANIFEST_PATH), 'utf8')).patches : []
  const marked = withSecurityPackages(upstream, patches)
  const security = withSecurityImporters(root, packages)
  return { packages: security.packages, programs, upstream: marked, webSpecs: readWebSpecs(root, marked), shake: existsSync(join(root, SHAKE_COMMAND)), registrySpecs: REGISTRY_SPECS.filter(spec => existsSync(join(root, spec))), securityCore: security.securityCore }
}
