/**
 * The move map of a stage 3 round, and a dry run of the carry across the round with the map and without it.
 *
 * A round that moves code ships a move map: a JSON file, schema `delorun.move-map/1`, that says where each moved path
 * and package went. The carry rewrites each person's change through the map before it merges the change onto the
 * round's next commit, so a change made before a move lands where the code went. A round that moves nothing ships a map
 * with empty lists.
 *
 * ```json
 * {
 *   "schema": "delorun.move-map/1",
 *   "round": "3-name",
 *   "paths": [
 *     { "from": "packages/core/", "to": "delorun/packages/kernel/" },
 *     { "from": "packages/core/src/old.ts", "to": "delorun/packages/kernel/src/new.ts" }
 *   ],
 *   "deleted": ["docs/site/"],
 *   "packages": [
 *     { "from": "@deepseek-ai/dsh-core", "to": "@delorun/kernel" },
 *     { "from": "@deepseek-ai/dsh-util", "to": "@delorun/kernel/util" }
 *   ]
 * }
 * ```
 *
 * - `paths`: repository-relative paths. An entry ending in `/` moves a directory and everything under it; any other
 *   entry moves one file. A directory entry's `to` also ends in `/`. The longest matching `from` wins, so a file entry
 *   inside a moved directory overrides the directory's.
 * - `deleted`: paths, in the same form, that the round removes with nothing in their place. A change that edits one
 *   is reported *dropped*, not as a conflict.
 * - `packages`: module specifiers. `from` is a package name, or a name with an `exports` subpath; `to` is the
 *   specifier that replaces it, and a merge into another package names that package's subpath. The longest matching
 *   `from` wins, and the rest of a longer specifier is kept: with the map above, `@deepseek-ai/dsh-util/fs` becomes
 *   `@delorun/kernel/util/fs`.
 *
 * Each entry takes effect at the first commit of the round whose tree no longer holds its `from`: a path with no file
 * at or under it, a package that no `package.json` names. So one map serves the whole round, whatever order its pull
 * requests land in, and an entry whose `from` never goes is reported as never taking effect.
 *
 * Through the map, a change's touched files keep their place relative to the moved code. Its import and `vi.mock`
 * specifiers in code files, and its dependency names in `package.json` files, are rewritten too. The change and its
 * parent are both rewritten, so an import line the round's codemod changed the same way meets no conflict.
 */
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { git, IDENTITY, pick } from './nightly.ts'

/** One moved path: a directory when both ends end in `/`, else one file. */
export interface PathMove {
  /** The path before the round. */
  readonly from: string
  /** The path after it. */
  readonly to: string
}

/** One moved package or `exports` subpath. */
export interface PackageMove {
  /** The specifier before the round: a package name, or a name with a subpath. */
  readonly from: string
  /** The specifier after it. */
  readonly to: string
}

/** A round's move map, `delorun.move-map/1`. */
export interface MoveMap {
  /** The schema name. */
  readonly schema: 'delorun.move-map/1'
  /** The round it belongs to, as plan §4 numbers it, such as `1-delete`. */
  readonly round: string
  /** The moved paths. */
  readonly paths: readonly PathMove[]
  /** The paths the round deletes outright. */
  readonly deleted: readonly string[]
  /** The moved packages and subpaths. */
  readonly packages: readonly PackageMove[]
}

const PATH = /^(?!\/)(?!.*(?:^|\/)\.\.?(?:\/|$))[^\\\0]+$/u
const SPECIFIER = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*(?:\/[A-Za-z0-9._-]+)*$/u

/**
 * Whether a path is a map path or under one: equal to a file entry, or under a directory entry.
 * @param entry - the map path; a directory ends in `/`.
 * @param path - the repository path.
 * @returns whether the entry covers the path.
 */
function covers(entry: string, path: string): boolean {
  return entry.endsWith('/') ? path.startsWith(entry) || `${path}/` === entry : path === entry
}

/**
 * Read and check a move map.
 * @param text - the map's JSON text.
 * @returns the map.
 * @throws {Error} listing every problem, when the map is malformed or ambiguous.
 */
export function parseMoveMap(text: string): MoveMap {
  const raw = JSON.parse(text) as Partial<Record<keyof MoveMap, unknown>>
  const errors: string[] = []
  if (raw.schema !== 'delorun.move-map/1') errors.push('schema must be delorun.move-map/1')
  if (typeof raw.round !== 'string' || raw.round === '') errors.push('round must name the round')
  const list = <T>(name: string, value: unknown): T[] => {
    if (value === undefined) return []
    if (!Array.isArray(value)) {
      errors.push(`${name} must be a list`)
      return []
    }
    return value as T[]
  }
  const paths = list<PathMove>('paths', raw.paths)
  const deleted = list<string>('deleted', raw.deleted)
  const packages = list<PackageMove>('packages', raw.packages)
  const seen = new Set<string>()
  for (const move of paths) {
    if (typeof move?.from !== 'string' || typeof move.to !== 'string' || !PATH.test(move.from) || !PATH.test(move.to)) {
      errors.push(`paths: ${JSON.stringify(move)} needs repository-relative from and to`)
      continue
    }
    if (move.from.endsWith('/') !== move.to.endsWith('/')) errors.push(`paths: ${move.from} and ${move.to} must both be directories (ending in /) or both files`)
    if (move.from === move.to) errors.push(`paths: ${move.from} moves nowhere`)
    if (seen.has(move.from)) errors.push(`paths: ${move.from} appears twice`)
    seen.add(move.from)
  }
  for (const path of deleted) {
    if (typeof path !== 'string' || !PATH.test(path)) {
      errors.push(`deleted: ${JSON.stringify(path)} is not a repository-relative path`)
      continue
    }
    for (const move of paths) {
      if (typeof move?.from !== 'string') continue
      if (covers(path, move.from) || covers(move.from, path)) errors.push(`deleted: ${path} overlaps the move of ${move.from}`)
      if (typeof move.to === 'string' && covers(path, move.to)) errors.push(`deleted: ${path} holds the destination ${move.to}`)
    }
  }
  const named = new Set<string>()
  for (const move of packages) {
    if (typeof move?.from !== 'string' || typeof move.to !== 'string' || !SPECIFIER.test(move.from) || !SPECIFIER.test(move.to)) {
      errors.push(`packages: ${JSON.stringify(move)} needs a package specifier in from and to`)
      continue
    }
    if (named.has(move.from)) errors.push(`packages: ${move.from} appears twice`)
    named.add(move.from)
  }
  if (errors.length > 0) throw new Error(`move map: ${errors.join('; ')}`)
  return { schema: 'delorun.move-map/1', round: raw.round as string, paths, deleted, packages }
}

/**
 * Where a path goes under a map.
 * @param map - the entries in effect.
 * @param path - the repository path.
 * @returns the new path, or `undefined` when the round deletes it.
 */
export function mapPath(map: Pick<MoveMap, 'paths' | 'deleted'>, path: string): string | undefined {
  if (map.deleted.some(entry => covers(entry, path))) return undefined
  const move = map.paths.filter(entry => covers(entry.from, path)).sort((left, right) => right.from.length - left.from.length)[0]
  return move === undefined ? path : `${move.to}${path.slice(move.from.length)}`
}

/**
 * What a module specifier becomes under a map.
 * @param map - the entries in effect.
 * @param specifier - the specifier as written.
 * @returns the new specifier, or the same one when no entry covers it.
 */
export function mapSpecifier(map: Pick<MoveMap, 'packages'>, specifier: string): string {
  const move = map.packages.filter(entry => specifier === entry.from || specifier.startsWith(`${entry.from}/`))
    .sort((left, right) => right.from.length - left.from.length)[0]
  return move === undefined ? specifier : `${move.to}${specifier.slice(move.from.length)}`
}

/**
 * The package a specifier names, without its subpath.
 * @param specifier - a module specifier.
 * @returns the package name.
 */
function packageOf(specifier: string): string {
  const parts = specifier.split('/')
  return parts.slice(0, specifier.startsWith('@') ? 2 : 1).join('/')
}

const CODE = /\.(?:[cm]?[jt]sx?)$/u
const IMPORT = /(\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*|\bvi\.(?:mock|doMock|unmock|importActual|importMock)\s*\(\s*)(['"])([^'"\n]+)\2/gu

/**
 * Rewrite a file's package references through a map: import, `require` and `vi.mock` specifiers in a code file, and
 * dependency names in a `package.json`.
 * @param map - the entries in effect.
 * @param path - the file's path, which decides its kind.
 * @param text - the file's text.
 * @returns the rewritten text.
 */
export function rewriteReferences(map: Pick<MoveMap, 'packages'>, path: string, text: string): string {
  if (map.packages.length === 0) return text
  if (CODE.test(path)) return text.replace(IMPORT, (_whole, lead: string, quote: string, specifier: string) => `${lead}${quote}${mapSpecifier(map, specifier)}${quote}`)
  if (path === 'package.json' || path.endsWith('/package.json')) {
    return map.packages.filter(move => packageOf(move.from) === move.from)
      .reduce((current, move) => current.replaceAll(`"${move.from}"`, `"${packageOf(move.to)}"`), text)
  }
  return text
}

/**
 * Whether a tree still holds a map entry's `from`.
 * @param lab - the repository.
 * @param commit - the commit whose tree is read.
 * @param kind - a path or a package entry.
 * @param from - the entry's `from`.
 * @returns whether the tree holds it.
 */
function holds(lab: string, commit: string, kind: 'path' | 'package', from: string): boolean {
  if (kind === 'path') return git(lab, ['ls-tree', '-r', '--name-only', commit, '--', from.replace(/\/$/u, '')]) !== ''
  const name = packageOf(from).replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
  const result = spawnSync('git', ['grep', '-q', '-E', `"name"[[:space:]]*:[[:space:]]*"${name}"`, commit, '--', 'package.json', '**/package.json'], { cwd: lab, timeout: 600_000 })
  return result.status === 0
}

/**
 * The entries that take effect between two commits: their `from` is in the first tree and gone from the second.
 * @param lab - the repository.
 * @param map - the round's map.
 * @param before - the earlier commit.
 * @param after - the later commit.
 * @returns the entries in effect for a carry from `before` to `after`.
 */
export function entriesBetween(lab: string, map: MoveMap, before: string, after: string): Pick<MoveMap, 'paths' | 'deleted' | 'packages'> {
  const gone = (kind: 'path' | 'package', from: string): boolean => holds(lab, before, kind, from) && !holds(lab, after, kind, from)
  return {
    paths: map.paths.filter(move => gone('path', move.from)),
    deleted: map.deleted.filter(path => gone('path', path)),
    packages: map.packages.filter(move => gone('package', move.from)),
  }
}

/**
 * Write a tree with every path and touched file mapped.
 * @param lab - the repository.
 * @param commit - the commit whose tree is mapped.
 * @param map - the entries in effect.
 * @param touched - the paths, before mapping, whose text is rewritten.
 * @returns the new tree.
 */
function mapTree(lab: string, commit: string, map: Pick<MoveMap, 'paths' | 'deleted' | 'packages'>, touched: ReadonlySet<string>): string {
  const listing = spawnSync('git', ['ls-tree', '-r', '-z', '--full-tree', commit], { cwd: lab, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, timeout: 600_000 })
  if (listing.status !== 0) throw new Error(`git ls-tree ${commit} failed: ${listing.stderr}`)
  const lines: string[] = []
  for (const record of listing.stdout.split('\0').filter(Boolean)) {
    const tab = record.indexOf('\t')
    const [mode, type, blob] = record.slice(0, tab).split(' ') as [string, string, string]
    const path = record.slice(tab + 1)
    const to = mapPath(map, path)
    if (to === undefined) continue
    let sha = blob
    if (type === 'blob' && touched.has(path) && map.packages.length > 0 && (CODE.test(path) || path.endsWith('package.json'))) {
      const text = spawnSync('git', ['cat-file', 'blob', blob], { cwd: lab, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 600_000 }).stdout
      const rewritten = rewriteReferences(map, path, text)
      if (rewritten !== text) sha = git(lab, ['hash-object', '-w', '--stdin'], rewritten)
    }
    lines.push(`${mode} ${type} ${sha}\t${to}`)
  }
  const dir = mkdtempSync(join(tmpdir(), 'carry-index-'))
  try {
    const env = { ...process.env, GIT_INDEX_FILE: join(dir, 'index') }
    const update = spawnSync('git', ['update-index', '--add', '-z', '--index-info'], { cwd: lab, env, input: lines.map(line => `${line}\0`).join(''), encoding: 'utf8', timeout: 600_000 })
    if (update.status !== 0) throw new Error(`git update-index failed: ${update.stderr}`)
    const tree = spawnSync('git', ['write-tree'], { cwd: lab, env, encoding: 'utf8', timeout: 600_000 })
    if (tree.status !== 0) throw new Error(`git write-tree failed: ${tree.stderr}`)
    return tree.stdout.trim()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/**
 * Rewrite a carried change through a map: its parent and its commit, both mapped, as a new pair of commits.
 * @param lab - the repository.
 * @param commit - the change's carried commit; its first parent is the point it was carried onto.
 * @param map - the entries in effect.
 * @returns the mapped commit (its parent is the mapped point), or `dropped` with the deleted paths the change edits.
 */
export function mapChange(lab: string, commit: string, map: Pick<MoveMap, 'paths' | 'deleted' | 'packages'>): { readonly commit: string } | { readonly dropped: string[] } {
  const parent = git(lab, ['rev-parse', `${commit}^`])
  const touched = git(lab, ['diff', '--no-renames', '--name-only', parent, commit]).split('\n').filter(Boolean)
  const dropped = touched.filter(path => mapPath(map, path) === undefined)
  if (dropped.length > 0) return { dropped }
  const touchedSet = new Set(touched)
  const base = git(lab, [...IDENTITY, 'commit-tree', mapTree(lab, parent, map, touchedSet), '-m', 'mapped point'])
  return { commit: git(lab, [...IDENTITY, 'commit-tree', mapTree(lab, commit, map, touchedSet), '-p', base, '-m', 'mapped change']) }
}

/** One change's carry onto one point of the round, with the map and without it. */
export interface RoundCarry {
  /** The change. */
  readonly id: string
  /** The carry without the map. */
  readonly without: RoundOutcome
  /** The carry with the map. */
  readonly with: RoundOutcome
}

/** How one carry ended: carried, a conflict (then held for a redo), still held, or dropped with its deleted paths. */
export type RoundOutcome = 'clean' | 'conflict' | 'held' | 'dropped'

/** The dry run of one round. */
export interface RoundReport {
  /** The schema name. */
  readonly schema: 'delorun.carry-round/1'
  /** The round, from its map. */
  readonly round: string
  /** The commit the round starts from. */
  readonly base: string
  /** One entry per point: the point and every change's carry. */
  readonly points: readonly { readonly point: string, readonly entries: number, readonly carries: readonly RoundCarry[] }[]
  /** Map entries whose `from` is still in the round's last commit. */
  readonly neverTookEffect: readonly string[]
  /** Renames git finds across the round that no map entry covers. */
  readonly unmapped: readonly string[]
  /** Per point, with the map and without it: how many points needed no hand resolution. */
  readonly withoutHand: { readonly with: number, readonly without: number, readonly of: number }
}

/** The inputs of a round's dry run. */
export interface RoundOptions {
  /** The repository holding the round's commits and every change's commit. */
  readonly lab: string
  /** The round's map. */
  readonly map: MoveMap
  /** The commit the round starts from: every change is carried there already. */
  readonly base: string
  /** The round's merges, oldest first; each is one point, and the last is the round's end. */
  readonly points: readonly string[]
  /** Each change's commit at `base`. */
  readonly changes: readonly { readonly id: string, readonly commit: string }[]
}

/**
 * The round's merges on the first-parent line, oldest first.
 * @param lab - the repository.
 * @param base - the round's base.
 * @param end - the round's last merge.
 * @returns the points.
 */
export function roundPoints(lab: string, base: string, end: string): string[] {
  return git(lab, ['rev-list', '--first-parent', '--reverse', `${base}..${end}`]).split('\n').filter(Boolean)
}

/**
 * Carry every change across a round's points, chain fashion, once with the map and once without it, and report both.
 * Nothing calls a model: a conflict holds the change for the rest of the round on that side.
 * @param options - the round.
 * @returns the round's report.
 */
export function carryRound(options: RoundOptions): RoundReport {
  const { lab, map, base, points, changes } = options
  type Side = { commit: string, held: boolean }
  const sides = new Map(changes.map(change => [change.id, { with: { commit: change.commit, held: false } as Side, without: { commit: change.commit, held: false } as Side }]))
  let previous = base
  const report: { point: string, entries: number, carries: RoundCarry[] }[] = []
  for (const point of points) {
    const entries = entriesBetween(lab, map, previous, point)
    const carries = changes.map((change) => {
      const side = sides.get(change.id) as { with: Side, without: Side }
      const step = (current: Side, mapped: boolean): RoundOutcome => {
        if (current.held) return 'held'
        let commit = current.commit
        if (mapped && entries.paths.length + entries.deleted.length + entries.packages.length > 0) {
          const result = mapChange(lab, commit, entries)
          if ('dropped' in result) {
            current.held = true
            return 'dropped'
          }
          commit = result.commit
        }
        const picked = pick(lab, commit, point, `change ${change.id}`)
        if ('conflicts' in picked) {
          current.held = true
          return 'conflict'
        }
        current.commit = picked.commit
        return 'clean'
      }
      return { id: change.id, without: step(side.without, false), with: step(side.with, true) }
    })
    report.push({ point, entries: entries.paths.length + entries.deleted.length + entries.packages.length, carries })
    previous = point
  }
  const end = points.at(-1) ?? base
  const neverTookEffect = [
    ...map.paths.filter(move => holds(lab, end, 'path', move.from)).map(move => move.from),
    ...map.deleted.filter(path => holds(lab, end, 'path', path)),
    ...map.packages.filter(move => holds(lab, end, 'package', move.from)).map(move => move.from),
  ]
  const renames = git(lab, ['diff', '-M', '--name-status', '--diff-filter=R', base, end]).split('\n').filter(Boolean)
    .map(line => line.split('\t')).map(([, from, to]) => ({ from: from as string, to: to as string }))
  const unmapped = renames.filter(rename => mapPath(map, rename.from) !== rename.to).map(rename => `${rename.from} -> ${rename.to}`)
  const needsHand = (key: 'with' | 'without') => report.filter(entry => entry.carries.some(carry => carry[key] === 'conflict')).length
  return {
    schema: 'delorun.carry-round/1', round: map.round, base, points: report, neverTookEffect, unmapped,
    withoutHand: { with: report.length - needsHand('with'), without: report.length - needsHand('without'), of: report.length },
  }
}
