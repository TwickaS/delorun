/** Which upstream packages need `build:artifacts` before a lane runs their built code: never built, or older than their sources. */
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { readTree } from '../src/checks/tree.ts'
import { staleRuntime } from '../src/run-checks.ts'

const temporary: string[] = []
afterEach(() => {
  for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/**
 * Write a file with a modification time.
 * @param root - the repository root.
 * @param path - the repository-relative path.
 * @param seconds - its modification time, in seconds since the epoch.
 * @param text - its content.
 */
function file(root: string, path: string, seconds: number, text = 'x\n'): void {
  mkdirSync(dirname(join(root, path)), { recursive: true })
  writeFileSync(join(root, path), text)
  utimesSync(join(root, path), seconds, seconds)
}

/**
 * An upstream package with a source file.
 * @param root - the repository root.
 * @param dir - its directory.
 * @param exports - its manifest's `exports`.
 * @param source - its source's modification time.
 * @param fields - other manifest fields, such as `main`.
 */
function upstreamPackage(root: string, dir: string, exports: unknown, source: number, fields: Record<string, unknown> = {}): void {
  file(root, `${dir}/package.json`, source, JSON.stringify({ name: `@deepseek-ai/dsh-${dir.split('/').at(-1) ?? ''}`, exports, ...fields }))
  file(root, `${dir}/src/index.ts`, source)
}

const RUNTIME = { '.': { types: './lib/types/index.d.ts', default: './lib/index.js' } }
const DECLARATIONS = { '.': { types: './lib/types/index.d.ts' } }

describe('the stale runtime build', () => {
  it('stale-runtime-never-built: names a runtime package with no lib/ as never built, and leaves a declarations-only package out', () => {
    const root = mkdtempSync(join(tmpdir(), 'delorun-stale-runtime-'))
    temporary.push(root)
    file(root, 'apps/cli/lib/bin.js', 2000)
    // Built after its sources: current.
    upstreamPackage(root, 'packages/group/fresh', RUNTIME, 1000)
    file(root, 'packages/group/fresh/lib/index.js', 2000)
    // Built before its sources changed: older than its sources.
    upstreamPackage(root, 'packages/group/older', RUNTIME, 3000)
    file(root, 'packages/group/older/lib/index.js', 2000)
    // Names runtime code and has no lib/ at all: never built.
    upstreamPackage(root, 'packages/group/unbuilt', RUNTIME, 1000)
    // Names its runtime only through `main` and `bin`, as an app does: never built.
    upstreamPackage(root, 'packages/group/main', undefined, 1000, { main: './lib/main.js', bin: { tool: './lib/tool.js' } })
    // Names runtime code and its lib/ holds only the typecheck's declarations: never built either.
    upstreamPackage(root, 'packages/group/typed', RUNTIME, 1000)
    file(root, 'packages/group/typed/lib/types/index.d.ts', 2000)
    // Declarations only, with and without lib/: never part of the runtime build.
    upstreamPackage(root, 'packages/group/declared', DECLARATIONS, 1000)
    file(root, 'packages/group/declared/lib/types/index.d.ts', 2000)
    upstreamPackage(root, 'packages/group/undeclared', DECLARATIONS, 1000)

    const tree = readTree(root)
    expect(tree.upstream.map(pkg => [pkg.dir, pkg.runtimeOutputs])).toEqual([
      ['packages/group/declared', []],
      ['packages/group/fresh', ['lib/index.js']],
      ['packages/group/main', ['lib/main.js', 'lib/tool.js']],
      ['packages/group/older', ['lib/index.js']],
      ['packages/group/typed', ['lib/index.js']],
      ['packages/group/unbuilt', ['lib/index.js']],
      ['packages/group/undeclared', []],
    ])
    expect(staleRuntime(root, tree.upstream)).toEqual([
      'packages/group/main has never been built',
      'packages/group/older is older than its sources',
      'packages/group/typed has never been built',
      'packages/group/unbuilt has never been built',
    ])
  })

  it('names only the CLI when the checkout was never built', () => {
    const root = mkdtempSync(join(tmpdir(), 'delorun-stale-runtime-'))
    temporary.push(root)
    upstreamPackage(root, 'packages/group/unbuilt', RUNTIME, 1000)
    expect(staleRuntime(root, readTree(root).upstream)).toEqual(['apps/cli has never been built'])
  })
})
