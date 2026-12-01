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
 * requests land in. Where the tree cannot tell (a shim keeps the old path or name, a copy lands before the delete, a
 * subpath moves out of a package that stays), the entry names its merge in `at`. The report lists the entries each
 * merge fired, those that never fired, targets missing at the end, and files the map sends where they are not.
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
  /** The merge it takes effect at, when the tree cannot tell: a shim keeps the old path, or a copy lands before the delete. */
  readonly at?: string
}

/** One moved package or `exports` subpath. */
export interface PackageMove {
  /** The specifier before the round: a package name, or a name with a subpath. */
  readonly from: string
  /** The specifier after it. */
  readonly to: string
  /** The merge it takes effect at, when the tree cannot tell: a stub keeps the old name, or the package survives a subpath's move. */
  readonly at?: string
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
    if (move.at !== undefined && (typeof move.at !== 'string' || !/^[0-9a-f]{7,40}$/u.test(move.at))) errors.push(`paths: ${move.from}'s at must be a commit`)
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
    if (move.at !== undefined && (typeof move.at !== 'string' || !/^[0-9a-f]{7,40}$/u.test(move.at))) errors.push(`packages: ${move.from}'s at must be a commit`)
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

/** What a commit's tree holds, read once: its files, every directory above them, and the package names. */
export interface TreeIndex {
  /** Every file path. */
  readonly files: ReadonlySet<string>
  /** Every directory, ending in `/`. */
  readonly dirs: ReadonlySet<string>
  /** Every package name a `package.json` gives. */
  readonly names: ReadonlySet<string>
}

/**
 * A reader of tree indexes that reads each commit once.
 * @param lab - the repository.
 * @returns the reader.
 * @throws {Error} from the reader when git fails; a grep that finds nothing is an empty set, not a failure.
 */
function treeIndexes(lab: string): (commit: string) => TreeIndex {
  const cache = new Map<string, TreeIndex>()
  return (commit) => {
    const known = cache.get(commit)
    if (known !== undefined) return known
    const listing = spawnSync('git', ['ls-tree', '-r', '-z', '--name-only', '--full-tree', commit], { cwd: lab, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, timeout: 600_000 })
    if (listing.status !== 0) throw new Error(`git ls-tree ${commit} failed: ${listing.stderr}`)
    const files = new Set(listing.stdout.split('\0').filter(Boolean))
    const dirs = new Set<string>()
    for (const file of files) {
      for (let slash = file.indexOf('/'); slash !== -1; slash = file.indexOf('/', slash + 1)) dirs.add(file.slice(0, slash + 1))
    }
    const grep = spawnSync('git', ['grep', '-h', '-o', '-E', '"name"[[:space:]]*:[[:space:]]*"[^"]+"', commit, '--', 'package.json', '**/package.json'], { cwd: lab, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 600_000 })
    if (grep.status !== 0 && grep.status !== 1) throw new Error(`git grep for package names in ${commit} failed: ${grep.stderr}`)
    const names = new Set([...grep.stdout.matchAll(/"name"\s*:\s*"([^"]+)"/gu)].map(match => match[1] as string))
    const index = { files, dirs, names }
    cache.set(commit, index)
    return index
  }
}

/**
 * Whether a tree holds an entry's `from`.
 * @param tree - the tree's index.
 * @param kind - a path or a package entry.
 * @param from - the entry's `from`.
 * @returns whether the tree holds it.
 */
function holds(tree: TreeIndex, kind: 'path' | 'package', from: string): boolean {
  if (kind === 'package') return tree.names.has(packageOf(from))
  return from.endsWith('/') ? tree.dirs.has(from) : tree.files.has(from)
}

/** The entries in effect for one step, and the `from` of each, as the report names them. */
export type StepEntries = Pick<MoveMap, 'paths' | 'deleted' | 'packages'> & { readonly fired: readonly string[] }

/**
 * The entries that take effect between two commits: an entry with `at` when `at` lies between them, any other entry
 * when its `from` is in the first tree and gone from the second.
 * @param lab - the repository.
 * @param map - the round's map.
 * @param before - the earlier commit.
 * @param after - the later commit.
 * @param index - the tree reader; one is made when not given.
 * @returns the entries in effect for a carry from `before` to `after`.
 * @throws {Error} when an entry's `at` is not a commit in the repository.
 */
export function entriesBetween(lab: string, map: MoveMap, before: string, after: string, index: (commit: string) => TreeIndex = treeIndexes(lab)): StepEntries {
  const ancestor = (commit: string, of: string): boolean => spawnSync('git', ['merge-base', '--is-ancestor', commit, of], { cwd: lab, timeout: 600_000 }).status === 0
  const fires = (kind: 'path' | 'package', entry: { readonly from: string, readonly at?: string }): boolean => {
    if (entry.at !== undefined) {
      const at = git(lab, ['rev-parse', `${entry.at}^{commit}`])
      return ancestor(at, after) && !ancestor(at, before)
    }
    return holds(index(before), kind, entry.from) && !holds(index(after), kind, entry.from)
  }
  const paths = map.paths.filter(move => fires('path', move))
  const deleted = map.deleted.filter(path => fires('path', { from: path }))
  const packages = map.packages.filter(move => fires('package', move))
  return { paths, deleted, packages, fired: [...paths.map(move => move.from), ...deleted, ...packages.map(move => move.from)] }
}

/**
 * Write a tree with every path and touched file mapped.
 * @param lab - the repository.
 * @param commit - the commit whose tree is mapped.
 * @param map - the entries in effect.
 * @param touched - the paths, before mapping, whose text is rewritten.
 * @returns the new tree, or the touched paths whose destination another file also maps to.
 */
function mapTree(lab: string, commit: string, map: Pick<MoveMap, 'paths' | 'deleted' | 'packages'>, touched: ReadonlySet<string>): { readonly tree: string } | { readonly collisions: string[] } {
  const listing = spawnSync('git', ['ls-tree', '-r', '-z', '--full-tree', commit], { cwd: lab, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, timeout: 600_000 })
  if (listing.status !== 0) throw new Error(`git ls-tree ${commit} failed: ${listing.stderr}`)
  const placed = new Map<string, { readonly source: string, readonly line: string }>()
  const collisions: string[] = []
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
    const taken = placed.get(to)
    if (taken !== undefined) {
      // Two files land on one path: the carry cannot say which the change meant when it touched either.
      if (touched.has(path) || touched.has(taken.source)) collisions.push(`${taken.source} and ${path} both map to ${to}`)
      // A file that never moved keeps its place; otherwise the first file placed stays.
      if (to === path) placed.set(to, { source: path, line: `${mode} ${type} ${sha}\t${to}` })
      continue
    }
    placed.set(to, { source: path, line: `${mode} ${type} ${sha}\t${to}` })
  }
  if (collisions.length > 0) return { collisions }
  const dir = mkdtempSync(join(tmpdir(), 'carry-index-'))
  try {
    const env = { ...process.env, GIT_INDEX_FILE: join(dir, 'index') }
    const update = spawnSync('git', ['update-index', '--add', '-z', '--index-info'], { cwd: lab, env, input: [...placed.values()].map(entry => `${entry.line}\0`).join(''), encoding: 'utf8', timeout: 600_000 })
    if (update.status !== 0) throw new Error(`git update-index failed: ${update.stderr}`)
    const tree = spawnSync('git', ['write-tree'], { cwd: lab, env, encoding: 'utf8', timeout: 600_000 })
    if (tree.status !== 0) throw new Error(`git write-tree failed: ${tree.stderr}`)
    return { tree: tree.stdout.trim() }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/**
 * The paths a carried change edits: its diff against its first parent, the point it was carried onto.
 * @param lab - the repository.
 * @param commit - the carried commit.
 * @returns the parent and the touched paths, unquoted.
 */
function touchedBy(lab: string, commit: string): { readonly parent: string, readonly touched: string[] } {
  const parent = git(lab, ['rev-parse', `${commit}^`])
  const diff = spawnSync('git', ['diff', '--no-renames', '--name-only', '-z', parent, commit], { cwd: lab, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 600_000 })
  if (diff.status !== 0) throw new Error(`git diff ${parent} ${commit} failed: ${diff.stderr}`)
  return { parent, touched: diff.stdout.split('\0').filter(Boolean) }
}

/**
 * The deleted paths a change edits, under the entries in effect.
 * @param lab - the repository.
 * @param commit - the carried commit.
 * @param map - the entries in effect.
 * @returns the touched paths the round deletes; empty when the change survives.
 */
export function droppedBy(lab: string, commit: string, map: Pick<MoveMap, 'deleted'>): string[] {
  if (map.deleted.length === 0) return []
  return touchedBy(lab, commit).touched.filter(path => map.deleted.some(entry => covers(entry, path)))
}

/**
 * Rewrite a carried change through a map: its parent and its commit, both mapped, as a new pair of commits.
 * @param lab - the repository.
 * @param commit - the change's carried commit; its first parent is the point it was carried onto.
 * @param map - the entries in effect.
 * @returns the mapped commit (its parent is the mapped point); `dropped` with the deleted paths the change edits; or
 *   `unmappable` with the destinations two files share, one of them touched.
 */
export function mapChange(lab: string, commit: string, map: Pick<MoveMap, 'paths' | 'deleted' | 'packages'>): { readonly commit: string } | { readonly dropped: string[] } | { readonly unmappable: string[] } {
  const { parent, touched } = touchedBy(lab, commit)
  const dropped = touched.filter(path => mapPath(map, path) === undefined)
  if (dropped.length > 0) return { dropped }
  const touchedSet = new Set(touched)
  const before = mapTree(lab, parent, map, touchedSet)
  if ('collisions' in before) return { unmappable: before.collisions }
  const after = mapTree(lab, commit, map, touchedSet)
  if ('collisions' in after) return { unmappable: after.collisions }
  const base = git(lab, [...IDENTITY, 'commit-tree', before.tree, '-m', 'mapped point'])
  return { commit: git(lab, [...IDENTITY, 'commit-tree', after.tree, '-p', base, '-m', 'mapped change']) }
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

/**
 * How one carry ended: carried; a conflict (then held for the rest of the round on that side); still held; dropped,
 * because the change edits code the round deletes (judged the same on both sides); or unmappable, because two files
 * map to a path the change touches.
 */
export type RoundOutcome = 'clean' | 'conflict' | 'held' | 'dropped' | 'unmappable'

/** The dry run of one round. */
export interface RoundReport {
  /** The schema name. */
  readonly schema: 'delorun.carry-round/1'
  /** The round, from its map. */
  readonly round: string
  /** The commit the round starts from. */
  readonly base: string
  /** One entry per point: the point, the map entries it fired, and every change's carry. */
  readonly points: readonly { readonly point: string, readonly entries: number, readonly fired: readonly string[], readonly carries: readonly RoundCarry[] }[]
  /** Map entries that never fired in the round: a `from` that stayed, or never existed. */
  readonly neverTookEffect: readonly string[]
  /** Map entries whose `to` is not in the round's last commit: no file at or under the path, no package of that name. */
  readonly missingTargets: readonly string[]
  /** Files under a moved `from` at the base that are not where the map sends them at the end (the first 50). */
  readonly misplaced: readonly string[]
  /** How many files `misplaced` found in all. */
  readonly misplacedCount: number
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
 * Check a map against the round's two ends: targets that are missing, and files the map sends somewhere they are not.
 * @param map - the round's map.
 * @param base - the base's tree index.
 * @param end - the last commit's tree index.
 * @returns the missing targets and the misplaced files.
 */
function checkMap(map: MoveMap, base: TreeIndex, end: TreeIndex): { readonly missingTargets: string[], readonly misplaced: string[] } {
  const missingTargets = [
    ...map.paths.filter(move => !holds(end, 'path', move.to)).map(move => `${move.from} -> ${move.to}`),
    ...map.packages.filter(move => !end.names.has(packageOf(move.to))).map(move => `${move.from} -> ${move.to}`),
  ]
  const misplaced: string[] = []
  for (const file of base.files) {
    if (!map.paths.some(move => covers(move.from, file))) continue
    const to = mapPath(map, file)
    if (to !== undefined && !end.files.has(to)) misplaced.push(`${file} -> ${to}`)
  }
  return { missingTargets, misplaced }
}

/**
 * Carry every change across a round's points, chain fashion, once with the map and once without it, and report both.
 * Nothing calls a model and no check runs: a conflict holds the change for the rest of the round on that side.
 * @param options - the round.
 * @returns the round's report.
 */
export function carryRound(options: RoundOptions): RoundReport {
  const { lab, map, base, points, changes } = options
  const index = treeIndexes(lab)
  type Side = { commit: string, held: boolean }
  const sides = new Map(changes.map(change => [change.id, { with: { commit: change.commit, held: false } as Side, without: { commit: change.commit, held: false } as Side }]))
  let previous = base
  const fired = new Set<string>()
  const report: { point: string, entries: number, fired: string[], carries: RoundCarry[] }[] = []
  for (const point of points) {
    const entries = entriesBetween(lab, map, previous, point, index)
    for (const from of entries.fired) fired.add(from)
    const carries = changes.map((change) => {
      const side = sides.get(change.id) as { with: Side, without: Side }
      const step = (current: Side, mapped: boolean): RoundOutcome => {
        if (current.held) return 'held'
        // A change that edits deleted code is dropped on both sides alike, so the map is not credited for a relabel.
        if (droppedBy(lab, current.commit, entries).length > 0) {
          current.held = true
          return 'dropped'
        }
        let commit = current.commit
        if (mapped && entries.fired.length > 0) {
          const result = mapChange(lab, commit, entries)
          if ('dropped' in result) {
            current.held = true
            return 'dropped'
          }
          if ('unmappable' in result) {
            current.held = true
            return 'unmappable'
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
    report.push({ point, entries: entries.fired.length, fired: [...entries.fired], carries })
    previous = point
  }
  const end = points.at(-1) ?? base
  const neverTookEffect = [...map.paths.map(move => move.from), ...map.deleted, ...map.packages.map(move => move.from)].filter(from => !fired.has(from))
  const { missingTargets, misplaced } = checkMap(map, index(base), index(end))
  const renames = git(lab, ['diff', '-M', '--name-status', '--diff-filter=R', base, end]).split('\n').filter(Boolean)
    .map(line => line.split('\t')).map(([, from, to]) => ({ from: from as string, to: to as string }))
  const unmapped = renames.filter(rename => mapPath(map, rename.from) !== rename.to).map(rename => `${rename.from} -> ${rename.to}`)
  const needsHand = (key: 'with' | 'without') => report.filter(entry => entry.carries.some(carry => carry[key] === 'conflict' || carry[key] === 'unmappable')).length
  return {
    schema: 'delorun.carry-round/1', round: map.round, base, points: report, neverTookEffect, missingTargets,
    misplaced: misplaced.slice(0, 50), misplacedCount: misplaced.length, unmapped,
    withoutHand: { with: report.length - needsHand('with'), without: report.length - needsHand('without'), of: report.length },
  }
}
