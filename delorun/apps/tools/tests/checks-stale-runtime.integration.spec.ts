/**
 * Which upstream packages the runner reports as built out of date: a runtime package never built, a runtime package
 * older than its sources, and not a package whose build emits only declarations. An integration spec because the
 * runner's module starts processes.
 */
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { UpstreamPackage } from '../src/checks/plan.ts'
import { staleRuntime } from '../src/run-checks.ts'

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

/**
 * Write a file, making its directories, with a modification time.
 * @param root - the repository root.
 * @param path - the repository-relative path.
 * @param seconds - the modification time in seconds since the epoch.
 * @param text - the contents.
 */
function put(root: string, path: string, seconds: number, text = ''): void {
  mkdirSync(dirname(join(root, path)), { recursive: true })
  writeFileSync(join(root, path), text)
  utimesSync(join(root, path), seconds, seconds)
}

/**
 * A repository whose CLI has been built.
 * @returns its root.
 */
function builtRepo(): string {
  const root = mkdtempSync(join(tmpdir(), 'delorun-stale-runtime-'))
  roots.push(root)
  put(root, 'apps/cli/lib/bin.js', 2000)
  return root
}

/**
 * An upstream package as the runner reads it.
 * @param dir - its repository-relative directory.
 * @returns the package.
 */
function upstream(dir: string): UpstreamPackage {
  return { name: `@deepseek-ai/${dir.split('/').at(-1) ?? ''}`, dir, dependencies: [], runtimeDependencies: [], specs: 0 }
}

describe('the upstream packages built out of date', () => {
  it('reports a package whose manifest names a runtime file under lib/ and whose lib/ does not exist', () => {
    const root = builtRepo()
    put(root, 'packages/added/package.json', 1000, JSON.stringify({ name: '@deepseek-ai/added', exports: { '.': { types: './lib/types/index.d.ts', default: './lib/index.js' } } }))
    put(root, 'packages/added/src/index.ts', 1000)
    expect(staleRuntime(root, [upstream('packages/added')])).toEqual(['packages/added has never been built'])
  })

  it('reports a runtime package whose lib/ holds only declarations, as the typecheck leaves it', () => {
    const root = builtRepo()
    put(root, 'packages/typed/package.json', 1000, JSON.stringify({ main: 'lib/index.cjs', bin: { typed: './lib/bin.mjs' } }))
    put(root, 'packages/typed/src/index.ts', 1000)
    put(root, 'packages/typed/lib/types/index.d.ts', 1500)
    expect(staleRuntime(root, [upstream('packages/typed')])).toEqual(['packages/typed has never been built'])
  })

  it('reads a runtime entry from a string bin, a module entry and a subpath pattern', () => {
    const root = builtRepo()
    const manifests = { bin: { bin: './lib/cli.mjs' }, module: { module: 'lib/index.js' }, pattern: { exports: { './*': './lib/*.js' } } }
    for (const [name, manifest] of Object.entries(manifests)) {
      put(root, `packages/${name}/package.json`, 1000, JSON.stringify(manifest))
      put(root, `packages/${name}/src/index.ts`, 1000)
    }
    expect(staleRuntime(root, Object.keys(manifests).map(name => upstream(`packages/${name}`)))).toEqual(['packages/bin has never been built', 'packages/module has never been built', 'packages/pattern has never been built'])
  })

  it('leaves out a package whose build emits only declarations, or whose entry is not under lib/', () => {
    const root = builtRepo()
    put(root, 'packages/declarations/package.json', 1000, JSON.stringify({ types: './lib/types/index.d.ts', exports: { './types': './lib/types/index.d.ts' } }))
    put(root, 'packages/declarations/src/index.ts', 1000)
    put(root, 'packages/sources/package.json', 1000, JSON.stringify({ exports: { '.': './src/index.ts' } }))
    put(root, 'packages/sources/src/index.ts', 1000)
    put(root, 'packages/no-manifest/src/index.ts', 1000)
    put(root, 'packages/no-sources/package.json', 1000, JSON.stringify({ main: './lib/index.js' }))
    expect(staleRuntime(root, ['packages/declarations', 'packages/sources', 'packages/no-manifest', 'packages/no-sources'].map(upstream))).toEqual([])
  })

  it('reports a built package older than its sources, and not one built after them', () => {
    const root = builtRepo()
    for (const name of ['older', 'current']) put(root, `packages/${name}/package.json`, 1000, JSON.stringify({ main: './lib/index.js' }))
    put(root, 'packages/older/lib/index.js', 1000)
    put(root, 'packages/older/src/index.ts', 1500)
    put(root, 'packages/current/src/index.ts', 1000)
    put(root, 'packages/current/lib/index.js', 1500)
    expect(staleRuntime(root, [upstream('packages/older'), upstream('packages/current')])).toEqual(['packages/older is older than its sources'])
  })

  it('reports a package whose bundle is older than its sources although a typecheck rewrote its build info since (#374)', () => {
    const root = builtRepo()
    put(root, 'packages/typechecked/package.json', 1000, JSON.stringify({ main: './lib/index.js' }))
    put(root, 'packages/typechecked/lib/index.js', 1000)
    put(root, 'packages/typechecked/src/index.ts', 1500)
    put(root, 'packages/typechecked/lib/tsconfig.tsbuildinfo', 2000)
    expect(staleRuntime(root, [upstream('packages/typechecked')])).toEqual(['packages/typechecked is older than its sources'])
  })

  it('reports a runtime package whose lib/ holds only the typecheck\'s declarations and build info as never built', () => {
    const root = builtRepo()
    put(root, 'packages/typed/package.json', 1000, JSON.stringify({ main: './lib/index.js' }))
    put(root, 'packages/typed/src/index.ts', 1000)
    put(root, 'packages/typed/lib/types/index.d.ts', 1500)
    put(root, 'packages/typed/lib/tsconfig.tsbuildinfo', 1500)
    expect(staleRuntime(root, [upstream('packages/typed')])).toEqual(['packages/typed has never been built'])
  })

  it('reports only the CLI when the checkout has never been built', () => {
    const root = mkdtempSync(join(tmpdir(), 'delorun-stale-runtime-'))
    roots.push(root)
    put(root, 'packages/added/package.json', 1000, JSON.stringify({ main: './lib/index.js' }))
    put(root, 'packages/added/src/index.ts', 1000)
    expect(staleRuntime(root, [upstream('packages/added')])).toEqual(['apps/cli has never been built'])
  })
})
