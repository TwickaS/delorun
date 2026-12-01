import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { carryRound, entriesBetween, mapPath, mapSpecifier, parseMoveMap, rewriteReferences, roundPoints, type MoveMap } from '../src/carry/move-map.ts'

let repo: string

const git = (args: readonly string[]): string => execFileSync('git', args, {
  cwd: repo, encoding: 'utf8', timeout: 60_000,
  env: { ...process.env, GIT_AUTHOR_DATE: '2026-12-01T10:00:00Z', GIT_COMMITTER_DATE: '2026-12-01T10:00:00Z' },
}).trim()
const write = (files: Record<string, string>): void => {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true })
    writeFileSync(join(repo, path), text)
  }
}
const commit = (message: string): string => {
  git(['add', '-A'])
  git(['-c', 'user.name=t', '-c', 'user.email=t@t.invalid', 'commit', '--quiet', '-m', message])
  return git(['rev-parse', 'HEAD'])
}
const numbered = (prefix: string, count: number, edits: Record<number, string> = {}): string =>
  `${Array.from({ length: count }, (_, index) => edits[index + 1] ?? `${prefix} ${index + 1}`).join('\n')}\n`
const use = (edits: Record<number, string> = {}): string => numbered('export const u', 12, { 1: "import { a1 } from '@toy/pkg'", ...edits })

/** A change made on `base`: its own commit, with `base` as its parent. */
const change = (base: string, id: string, files: Record<string, string>): { id: string, commit: string } => {
  git(['checkout', '--quiet', '--detach', base])
  write(files)
  const made = commit(`change ${id}`)
  git(['checkout', '--quiet', 'main'])
  return { id, commit: made }
}

const MAP: MoveMap = {
  schema: 'delorun.move-map/1', round: 'toy',
  paths: [{ from: 'pkg/', to: 'core/' }], deleted: ['legacy/'], packages: [{ from: '@toy/pkg', to: '@toy/core' }],
}

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'carry-move-map-'))
  git(['init', '--quiet', '--initial-branch', 'main'])
})

afterEach(() => {
  rmSync(repo, { recursive: true, force: true })
})

describe('parseMoveMap', () => {
  it('reads a map and fills empty lists', () => {
    expect(parseMoveMap(JSON.stringify({ schema: 'delorun.move-map/1', round: '1-delete', deleted: ['docs/site/'] })))
      .toEqual({ schema: 'delorun.move-map/1', round: '1-delete', paths: [], deleted: ['docs/site/'], packages: [] })
  })

  it('refuses a malformed or ambiguous map, naming every problem', () => {
    const text = JSON.stringify({
      schema: 'delorun.move-map/1', round: 'x',
      paths: [{ from: 'a/', to: 'b' }, { from: '../x', to: 'y' }, { from: 'c/', to: 'd/' }, { from: 'c/', to: 'e/', at: 'main' }],
      deleted: ['c/sub/', 'd/'],
      packages: [{ from: '@a/b', to: 'Bad Name' }],
    })
    expect(() => parseMoveMap(text)).toThrow(/a\/ and b must both be directories.*\.\.\/x.*c\/'s at must be a commit.*c\/ appears twice.*c\/sub\/ overlaps the move of c\/.*d\/ holds the destination d\/.*Bad Name/u)
  })
})

describe('mapPath, mapSpecifier and rewriteReferences', () => {
  const map = {
    paths: [{ from: 'pkg/', to: 'core/' }, { from: 'pkg/src/old.ts', to: 'core/src/new.ts' }],
    deleted: ['legacy/'],
    packages: [{ from: '@toy/pkg', to: '@toy/core' }, { from: '@toy/util', to: '@toy/core/util' }],
  }

  it('moves by the longest entry, keeps unmapped paths and deletes', () => {
    expect(mapPath(map, 'pkg/src/a.ts')).toBe('core/src/a.ts')
    expect(mapPath(map, 'pkg/src/old.ts')).toBe('core/src/new.ts')
    expect(mapPath(map, 'pkgx/a.ts')).toBe('pkgx/a.ts')
    expect(mapPath(map, 'legacy/old.ts')).toBeUndefined()
  })

  it('maps a package, a subpath and a merge into another package\'s subpath', () => {
    expect(mapSpecifier(map, '@toy/pkg')).toBe('@toy/core')
    expect(mapSpecifier(map, '@toy/pkg/a')).toBe('@toy/core/a')
    expect(mapSpecifier(map, '@toy/util/fs')).toBe('@toy/core/util/fs')
    expect(mapSpecifier(map, '@toy/pkgx')).toBe('@toy/pkgx')
  })

  it('rewrites imports, mocks and dependency names, and leaves other files alone', () => {
    const code = "import { a } from '@toy/pkg'\nimport '@toy/util/side'\nconst b = await import(\"@toy/pkg/b\")\nvi.mock('@toy/util', () => ({}))\nconst s = '@toy/pkg'\n"
    expect(rewriteReferences(map, 'x/a.spec.ts', code)).toBe("import { a } from '@toy/core'\nimport '@toy/core/util/side'\nconst b = await import(\"@toy/core/b\")\nvi.mock('@toy/core/util', () => ({}))\nconst s = '@toy/pkg'\n")
    expect(rewriteReferences(map, 'app/package.json', '{"dependencies":{"@toy/pkg":"workspace:*","@toy/util":"workspace:*"}}'))
      .toBe('{"dependencies":{"@toy/core":"workspace:*","@toy/core":"workspace:*"}}')
    expect(rewriteReferences(map, 'README.md', "from '@toy/pkg'")).toBe("from '@toy/pkg'")
  })
})

describe('carryRound, a dry run on a toy round', () => {
  it('carries each change with the map and without it, and reports both', () => {
    write({
      'pkg/package.json': '{ "name": "@toy/pkg" }\n',
      'pkg/src/a.ts': numbered('export const a', 12),
      'app/package.json': '{ "name": "@toy/app" }\n',
      'app/src/use.ts': use(),
      'legacy/old.ts': numbered('export const old', 6),
    })
    const base = commit('base')
    const changes = [
      // x edits a file the round moves and rewrites past git's rename detection; its check imports the moved package.
      change(base, 'x', { 'pkg/src/a.ts': numbered('export const a', 12, { 3: 'export const a3 = 3' }), 'pkg/tests/carry-x.spec.ts': "import { a3 } from '@toy/pkg/a'\n" }),
      // y edits nothing the round touches.
      change(base, 'y', { 'app/src/use.ts': use({ 6: 'export const u6 = 6' }) }),
      // w edits the line next to an import the round's codemod rewrites.
      change(base, 'w', { 'app/src/use.ts': use({ 2: "import { a2 } from '@toy/pkg'" }) }),
      // z edits a directory the round deletes.
      change(base, 'z', { 'legacy/old.ts': numbered('export const old', 6, { 2: 'export const old2 = 2' }) }),
    ]

    write({ 'app/src/use.ts': use({ 12: 'export const u12 = 12' }) })
    const p1 = commit('round: an unrelated edit')
    git(['mv', 'pkg', 'core'])
    write({
      'core/package.json': '{ "name": "@toy/core" }\n',
      'core/src/a.ts': `${numbered('// header', 20)}${numbered('export const a', 12)}`,
      'app/src/use.ts': use({ 1: "import { a1 } from '@toy/core'", 12: 'export const u12 = 12' }),
    })
    const p2 = commit('round: move pkg to core, with its codemod')
    git(['rm', '--quiet', '-r', 'legacy'])
    const p3 = commit('round: delete legacy')

    expect(roundPoints(repo, base, p3)).toEqual([p1, p2, p3])
    expect(entriesBetween(repo, MAP, p1, p2)).toEqual({ paths: MAP.paths, deleted: [], packages: MAP.packages, fired: ['pkg/', '@toy/pkg'] })
    const report = carryRound({ lab: repo, map: MAP, base, points: [p1, p2, p3], changes })
    const table = report.points.map(point => [point.entries, ...point.carries.map(carry => `${carry.id}:${carry.without}/${carry.with}`)])
    expect(table).toEqual([
      [0, 'x:clean/clean', 'y:clean/clean', 'w:clean/clean', 'z:clean/clean'],
      [2, 'x:conflict/clean', 'y:clean/clean', 'w:conflict/clean', 'z:clean/clean'],
      [1, 'x:held/clean', 'y:clean/clean', 'w:held/clean', 'z:dropped/dropped'],
    ])
    expect(report.points.map(point => point.fired)).toEqual([[], ['pkg/', '@toy/pkg'], ['legacy/']])
    expect(report.withoutHand).toEqual({ with: 3, without: 2, of: 3 })
    expect(report).toMatchObject({ neverTookEffect: [], missingTargets: [], misplaced: [], misplacedCount: 0, unmapped: [] })
  })

  it('carries a mapped change to where the code went, with its check\'s imports rewritten', () => {
    write({ 'pkg/package.json': '{ "name": "@toy/pkg" }\n', 'pkg/src/a.ts': numbered('export const a', 12) })
    const base = commit('base')
    const x = change(base, 'x', { 'pkg/src/a.ts': numbered('export const a', 12, { 3: 'export const a3 = 3' }), 'pkg/tests/carry-x.spec.ts': "import { a3 } from '@toy/pkg/a'\n" })
    git(['mv', 'pkg', 'core'])
    write({ 'core/package.json': '{ "name": "@toy/core" }\n', 'core/src/a.ts': `${numbered('// header', 20)}${numbered('export const a', 12)}` })
    const p1 = commit('round: move pkg to core')
    carryRound({ lab: repo, map: MAP, base, points: [p1], changes: [x] })
    const carried = git(['rev-parse', 'HEAD'])
    expect(git(['show', `${carried}:core/tests/carry-x.spec.ts`])).toBe("import { a3 } from '@toy/core/a'")
    expect(git(['show', `${carried}:core/src/a.ts`]).split('\n')[22]).toBe('export const a3 = 3')
    expect(git(['ls-tree', '-r', '--name-only', carried, '--', 'pkg'])).toBe('')
  })

  it('checks the map: entries that never fired, missing targets, misplaced files and renames it does not cover', () => {
    write({ 'pkg/src/a.ts': numbered('export const a', 12), 'tools/run.ts': numbered('run', 8) })
    const base = commit('base')
    git(['mv', 'tools/run.ts', 'tools/main.ts'])
    const p1 = commit('round: a rename the map forgot')
    // pkg/ stays, and no package.json ever named @toy/pkg, as with a typo in the map.
    const report = carryRound({ lab: repo, map: { ...MAP, deleted: [] }, base, points: [p1], changes: [] })
    expect(report).toMatchObject({
      neverTookEffect: ['pkg/', '@toy/pkg'],
      missingTargets: ['pkg/ -> core/', '@toy/pkg -> @toy/core'],
      misplaced: ['pkg/src/a.ts -> core/src/a.ts'],
      unmapped: ['tools/run.ts -> tools/main.ts'],
    })
  })

  it('fires an entry at its own merge when a shim keeps the old path', () => {
    write({ 'pkg/src/a.ts': numbered('export const a', 12) })
    const base = commit('base')
    write({ 'core/src/a.ts': numbered('export const a', 12) })
    const copy = commit('round: copy pkg to core, pkg stays as a shim')
    write({ 'pkg/src/a.ts': "export * from '../../core/src/a.ts'\n" })
    const shim = commit('round: pkg becomes a shim')
    const map = parseMoveMap(JSON.stringify({ schema: 'delorun.move-map/1', round: 'toy', paths: [{ from: 'pkg/', to: 'core/', at: copy.slice(0, 12) }] }))
    expect(entriesBetween(repo, map, base, copy).fired).toEqual(['pkg/'])
    expect(entriesBetween(repo, map, copy, shim).fired).toEqual([])
    expect(entriesBetween(repo, { ...map, paths: [{ from: 'pkg/', to: 'core/' }] }, base, shim).fired).toEqual([])
  })

  it('reports a change as unmappable when a moved file lands on a file that is already there', () => {
    write({ 'pkg/src/a.ts': numbered('export const a', 12), 'core/src/a.ts': numbered('export const core', 4) })
    const base = commit('base')
    const x = change(base, 'x', { 'pkg/src/a.ts': numbered('export const a', 12, { 3: 'export const a3 = 3' }) })
    git(['rm', '--quiet', '-r', 'pkg'])
    const p1 = commit('round: pkg goes; core already had its own a.ts')
    const report = carryRound({ lab: repo, map: { ...MAP, deleted: [], packages: [] }, base, points: [p1], changes: [x] })
    expect(report.points[0]?.carries).toEqual([{ id: 'x', without: 'conflict', with: 'unmappable' }])
    expect(report.withoutHand).toEqual({ with: 0, without: 0, of: 1 })
  })
})
