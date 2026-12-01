/**
 * The `carry` measures (stage 1, and stage 2 with `CARRY_SET=2`): carry a corpus of sample changes from `main` as it stood about sixty days ago onto later
 * points of its history, by git alone and then loaded and tested. The method and the numbers are in the ops note
 * `plans/v1/stage1/carry.md`; this file is the rerunnable part.
 *
 * Subcommands (run from the repository root of the `proto/carry` worktree):
 * - `points`: print the points as JSON.
 * - `lab`: make the lab clone under `.proto/lab` and commit each corpus change onto the base there.
 * - `git`: carry every change from the base directly onto every point, by git alone.
 * - `chain`: carry every change step by step along the weekly chain, continuing past a conflict only where a redo
 *   exists in the corpus.
 * - `mergiraf`: retry each conflicting chain carry with mergiraf under bubblewrap (`.proto/tools/bin/mergiraf`).
 * - `without`: run each rung-4 check on the bare base, in the base's clone, to prove it fails without its change.
 * - `test <point>`: in the point's own clone under `.proto/points/<point>`, apply each change that carried cleanly and run
 *   its check. Run it inside a `with-slots` grant; the clone must be installed first.
 *
 * Every clone is a standalone `git clone --shared`, never a worktree, so that an old point's install cannot write the
 * shared hooks directory of the clone the team works in.
 *
 * @module @delorun/tools/carry
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

/**
 * The two measures. Stage 1 (the default) carries `corpus/` from `main` on 2026-10-01 over weekly points. Stage 2
 * (`CARRY_SET=2`) carries `corpus2/` from `main` at 14:00 UTC on 2026-11-15, after the Delorun rename, over daily points
 * that stand in for nightlies until the nightly channel has a history. Stage 2's exposure stratum (`CARRY_SET=3`) carries
 * `corpus3/` over the same points: requests in the source files edited most in the 30 days before that base.
 */
const SETS = {
  '1': {
    base: 'e1c49269b2',
    corpus: 'corpus',
    proto: '.proto',
    prefix: 'w',
    dates: ['2026-10-08', '2026-10-15', '2026-10-22', '2026-10-29', '2026-11-05', '2026-11-12', '2026-11-19', '2026-11-26'],
  },
  '2': {
    base: 'e7fcb39157',
    corpus: 'corpus2',
    proto: '.proto/s2',
    prefix: 'd',
    dates: Array.from({ length: 16 }, (_, index) => new Date(Date.UTC(2026, 10, 16 + index)).toISOString().slice(0, 10)),
  },
  '3': {
    base: 'e7fcb39157',
    corpus: 'corpus3',
    proto: '.proto/s3',
    prefix: 'd',
    dates: Array.from({ length: 16 }, (_, index) => new Date(Date.UTC(2026, 10, 16 + index)).toISOString().slice(0, 10)),
  },
} as const
const SET = SETS[process.env.CARRY_SET === '2' || process.env.CARRY_SET === '3' ? process.env.CARRY_SET : '1']

/** The base of the selected measure. */
export const BASE: string = SET.base

/** One point of history a change is carried onto. */
export interface Point {
  readonly name: string
  readonly commit: string
  readonly kind: 'base' | 'weekly' | 'daily' | 'main' | 'release' | 'upstream-release'
  /** Whether the point is in the weekly chain, the per-update measure. */
  readonly chain: boolean
  /** Whether the point is loaded and tested, not only carried by git. */
  readonly tested: boolean
}

/** The outcome of one carry by git. */
export interface GitCarry {
  readonly change: string
  readonly point: string
  readonly from: string
  readonly outcome: 'clean' | 'conflict' | 'blocked'
  /** Git's conflict lines, such as `CONFLICT (content): Merge conflict in <path>`. */
  readonly conflicts: readonly string[]
  /** The commit holding the carried tree, for a clean carry or a redo. */
  readonly result?: string
  /** Whether the result came from a redo in the corpus rather than from git. */
  readonly redo?: boolean
}

const ROOT = resolve(import.meta.dirname, '../../../../..')
const CORPUS = join(ROOT, 'delorun/apps/tools/src/carry', SET.corpus)
const PROTO = join(ROOT, SET.proto)
const LAB = join(PROTO, 'lab')
const RESULTS = join(PROTO, 'results')
/** The clone the team works in; the lab and the point clones borrow its objects. */
const SOURCE = resolve(ROOT, '../../code')
const IDENTITY = ['-c', 'user.name=Carry lab', '-c', 'user.email=carry@delorun.invalid'] as const

/**
 * Run git and return its result without throwing.
 * @param cwd - the repository.
 * @param args - the arguments.
 * @returns the status and the combined output.
 */
function run(cwd: string, args: readonly string[]): { readonly status: number; readonly output: string } {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 600_000 })
  return { status: result.status ?? 1, output: `${result.stdout}${result.stderr}` }
}

/**
 * Run git and return its trimmed standard output, throwing on failure.
 * @param cwd - the repository.
 * @param args - the arguments.
 * @returns the output.
 * @throws Error naming the command when git fails.
 */
function git(cwd: string, args: readonly string[]): string {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 600_000 })
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed in ${cwd}: ${result.stderr}`)
  return result.stdout.trim()
}

/**
 * The newest commit on `main`'s first-parent history, up to the pinned end, before 14:00 UTC on a date. A bare date
 * would mean that day at the current time of day (git's approxidate), so the points would move with the time of the run.
 * @param date - an ISO date.
 * @param end - the commit of `main` the run ends at.
 * @returns the abbreviated commit.
 */
function mainBefore(date: string, end: string): string {
  return git(SOURCE, ['rev-list', '-1', '--first-parent', '--abbrev-commit', '--abbrev=10', `--before=${date}T14:00:00Z`, end])
}

/**
 * The points: the base, the weekly heads of `main`, `main` at the pinned end, and each release tag in the range.
 * @param end - the commit of `main` the run ends at.
 * @returns the points in time order within each kind.
 */
export function points(end: string): Point[] {
  const tags = git(SOURCE, ['tag', '--sort=creatordate', '--merged', end, '--contains', BASE]).split('\n').filter(tag => tag !== '')
  return [
    { name: 'p00-base', commit: BASE, kind: 'base', chain: true, tested: true },
    ...SET.dates
      .map((date, index): Point => ({ name: `${SET.prefix}${String(index + 1).padStart(2, '0')}-${date}`, commit: mainBefore(date, end), kind: SET.prefix === 'w' ? 'weekly' : 'daily', chain: true, tested: true }))
      // A day whose head is the previous day's, or is already the pinned end, adds no update.
      .filter((point, index, all) => point.commit !== (index === 0 ? BASE : all[index - 1]?.commit) && point.commit !== end),
    { name: 'main-end', commit: end, kind: 'main', chain: true, tested: true },
    ...tags.map((tag): Point => ({
      name: tag,
      commit: git(SOURCE, ['rev-parse', '--short=10', `${tag}^{commit}`]),
      kind: tag.startsWith('v') ? 'release' : 'upstream-release',
      chain: false,
      tested: tag.startsWith('v'),
    })),
  ]
}

/**
 * The corpus change ids, in order.
 * @returns the directory names under the corpus.
 */
export function changes(): string[] {
  return readdirSync(CORPUS, { withFileTypes: true }).filter(entry => entry.isDirectory() && existsSync(join(CORPUS, entry.name, 'rung'))).map(entry => entry.name).sort()
}

/**
 * The pinned end of the run, from `.proto/results/end`, written once by `lab`.
 * @returns the commit.
 */
function end(): string {
  return readFileSync(join(RESULTS, 'end'), 'utf8').trim()
}

/** Make the lab clone and commit each change onto the base there. */
function lab(): void {
  mkdirSync(RESULTS, { recursive: true })
  if (!existsSync(join(RESULTS, 'end'))) writeFileSync(join(RESULTS, 'end'), `${git(SOURCE, ['rev-parse', '--short=10', 'origin/main'])}\n`)
  if (!existsSync(LAB)) git(PROTO, ['clone', '--quiet', '--shared', '--no-checkout', SOURCE, LAB])
  git(LAB, ['fetch', '--quiet', '--tags', SOURCE, '+refs/remotes/origin/main:refs/heads/source-main'])
  const commits: Record<string, string> = {}
  for (const id of changes()) {
    git(LAB, ['checkout', '--quiet', '--force', '--detach', BASE])
    git(LAB, ['clean', '-fdxq'])
    git(LAB, ['apply', '--index', '--binary', join(CORPUS, id, 'change.patch')])
    git(LAB, [...IDENTITY, 'commit', '--quiet', '-m', `carry ${id}`])
    commits[id] = git(LAB, ['rev-parse', 'HEAD'])
  }
  writeFileSync(join(RESULTS, 'commits.json'), `${JSON.stringify(commits, null, 2)}\n`)
  console.log(`carry lab: ${Object.keys(commits).length} changes committed onto ${BASE}; end ${end()}`)
}

/**
 * Cherry-pick a change commit onto a point in the lab, without committing, and record the outcome.
 * @param change - the change id.
 * @param commit - the change commit, whose parent is the version it was made against.
 * @param point - the point.
 * @param from - the name of the version the change was made against.
 * @returns the carry, with a result commit for a clean carry.
 */
function carryOnce(change: string, commit: string, point: Point, from: string): GitCarry {
  git(LAB, ['checkout', '--quiet', '--force', '--detach', point.commit])
  git(LAB, ['clean', '-fdxq'])
  const pick = run(LAB, ['-c', 'merge.directoryRenames=true', '-c', 'merge.renames=true', '-c', 'rerere.enabled=false', ...IDENTITY, 'cherry-pick', '--no-commit', commit])
  const conflicts = pick.output.split('\n').filter(line => line.startsWith('CONFLICT') || line.startsWith('error:'))
  if (pick.status !== 0 || conflicts.length > 0) {
    run(LAB, ['cherry-pick', '--abort'])
    run(LAB, ['reset', '--quiet', '--hard'])
    return { change, point: point.name, from, outcome: 'conflict', conflicts: conflicts.length > 0 ? conflicts : [pick.output.trim().split('\n').at(-1) ?? 'failed'] }
  }
  git(LAB, [...IDENTITY, 'commit', '--quiet', '--allow-empty', '-m', `carry ${change} onto ${point.name}`])
  const result = git(LAB, ['rev-parse', 'HEAD'])
  return { change, point: point.name, from, outcome: 'clean', conflicts: [], result }
}

/** Carry every change from the base directly onto every point. */
function direct(): void {
  const commits = JSON.parse(readFileSync(join(RESULTS, 'commits.json'), 'utf8')) as Record<string, string>
  const all = points(end()).filter(point => point.kind !== 'base')
  const carries = changes().flatMap(id => all.map(point => carryOnce(id, commits[id] ?? '', point, 'p00-base')))
  writeFileSync(join(RESULTS, 'git-direct.json'), `${JSON.stringify(carries, null, 2)}\n`)
  summarise('direct', carries)
}

/**
 * The redo of a change at a point, if the corpus holds one: `corpus/<id>/redo/<point>.patch`, a diff against the point.
 * @param id - the change id.
 * @param point - the point.
 * @returns the commit holding the redo, or undefined.
 */
function redoCommit(id: string, point: Point): string | undefined {
  const patch = join(CORPUS, id, 'redo', `${point.name}.patch`)
  if (!existsSync(patch)) return undefined
  git(LAB, ['checkout', '--quiet', '--force', '--detach', point.commit])
  git(LAB, ['clean', '-fdxq'])
  git(LAB, ['apply', '--index', '--binary', patch])
  git(LAB, [...IDENTITY, 'commit', '--quiet', '-m', `redo ${id} at ${point.name}`])
  return git(LAB, ['rev-parse', 'HEAD'])
}

/** Carry every change step by step along the weekly chain. */
function chain(): void {
  const commits = JSON.parse(readFileSync(join(RESULTS, 'commits.json'), 'utf8')) as Record<string, string>
  const steps = points(end()).filter(point => point.chain)
  const carries: GitCarry[] = []
  for (const id of changes()) {
    let current: string | undefined = commits[id]
    for (let index = 1; index < steps.length; index += 1) {
      const point = steps[index] as Point
      const from = (steps[index - 1] as Point).name
      if (current === undefined) {
        carries.push({ change: id, point: point.name, from, outcome: 'blocked', conflicts: [] })
        continue
      }
      const carry = carryOnce(id, current, point, from)
      if (carry.outcome === 'clean') {
        carries.push(carry)
        current = carry.result
        continue
      }
      const redo = redoCommit(id, point)
      carries.push(redo === undefined ? carry : { ...carry, result: redo, redo: true })
      current = redo
    }
  }
  writeFileSync(join(RESULTS, 'git-chain.json'), `${JSON.stringify(carries, null, 2)}\n`)
  summarise('chain', carries)
}

/**
 * Print the counts of a set of carries.
 * @param label - the measure's name.
 * @param carries - the carries.
 */
function summarise(label: string, carries: readonly GitCarry[]): void {
  const count = (outcome: GitCarry['outcome']): number => carries.filter(carry => carry.outcome === outcome).length
  console.log(`carry ${label}: ${carries.length} carries: ${count('clean')} clean, ${count('conflict')} conflicting, ${count('blocked')} blocked`)
}

/**
 * Apply each clean carry at a point in its installed clone and run the change's check.
 * @param name - the point's name.
 */
function test(name: string): void {
  const point = points(end()).find(candidate => candidate.name === name)
  if (point === undefined) throw new Error(`no point named ${name}`)
  const clone = join(PROTO, 'points', name)
  if (!existsSync(join(clone, 'node_modules'))) throw new Error(`${clone} is not installed; clone and install it first`)
  const carries = [
    ...['git-direct.json', 'git-chain.json']
      .filter(file => existsSync(join(RESULTS, file)))
      .flatMap(file => JSON.parse(readFileSync(join(RESULTS, file), 'utf8')) as GitCarry[]),
    ...existsSync(join(RESULTS, 'mergiraf.json'))
      ? (JSON.parse(readFileSync(join(RESULTS, 'mergiraf.json'), 'utf8')) as MergirafCarry[])
        .filter(carry => carry.result !== undefined)
        .map((carry): GitCarry => ({ change: carry.change, point: carry.point, from: 'mergiraf', outcome: 'clean', conflicts: [], ...carry.result === undefined ? {} : { result: carry.result } }))
      : [],
  ].filter(carry => carry.point === name && carry.result !== undefined)
  const commits = JSON.parse(readFileSync(join(RESULTS, 'commits.json'), 'utf8')) as Record<string, string>
  const base = point.kind === 'base' ? changes().map((id): GitCarry => ({ change: id, point: name, from: name, outcome: 'clean', conflicts: [], result: commits[id] ?? '' })) : []
  git(clone, ['fetch', '--quiet', LAB, '+refs/heads/*:refs/carry-lab/*'])
  const tested = new Map<string, { readonly tree: string; readonly pass: boolean; readonly output: string }>()
  const records = []
  for (const carry of [...base, ...carries]) {
    const result = carry.result ?? ''
    run(clone, ['fetch', '--quiet', LAB, result])
    const tree = git(clone, ['rev-parse', `${result}^{tree}`])
    const key = `${carry.change}:${tree}`
    let outcome = tested.get(key)
    if (outcome === undefined) {
      git(clone, ['checkout', '--quiet', '--force', '--detach', point.commit])
      git(clone, ['clean', '-fdq'])
      git(clone, ['read-tree', '-u', '--reset', tree])
      const specs = git(clone, ['diff', '--name-only', '--cached', point.commit]).split('\n').filter(path => new RegExp(`(^|/)carry-${carry.change}(\\.client)?\\.spec\\.tsx?$`, 'u').test(path))
      if (specs.length === 0) {
        outcome = { tree, pass: false, output: 'the check is missing from the carried tree' }
      } else {
        const vitest = vitestRun(clone, specs)
        const output = `${vitest.stdout}${vitest.stderr}`
        outcome = { tree, pass: vitest.status === 0, output: output.split('\n').filter(line => /Tests |FAIL|Error|×/u.test(line)).slice(0, 12).join('\n') }
      }
      tested.set(key, outcome)
      git(clone, ['checkout', '--quiet', '--force', '--detach', point.commit])
      git(clone, ['clean', '-fdq'])
    }
    records.push({ change: carry.change, point: name, from: carry.from, redo: carry.redo === true, pass: outcome.pass, output: outcome.output })
    console.log(`carry test ${name}: ${carry.change} from ${carry.from}${carry.redo === true ? ' (redo)' : ''}: ${outcome.pass ? 'pass' : 'FAIL'}`)
  }
  writeFileSync(join(RESULTS, `test-${name}.json`), `${JSON.stringify(records, null, 2)}\n`)
}

/**
 * Prove each rung-4 check depends on its change: in the base's installed clone, apply only the check files of each
 * change (the paths matching `carry-<id>`) and run them on the bare base. A check that passes there proves nothing.
 * Run it inside a `with-slots` grant.
 */
function without(): void {
  const clone = join(PROTO, 'points', 'p00-base')
  if (!existsSync(join(clone, 'node_modules'))) throw new Error(`${clone} is not installed`)
  const records = []
  for (const id of changes().filter(change => readFileSync(join(CORPUS, change, 'rung'), 'utf8').trim() === '4')) {
    git(clone, ['checkout', '--quiet', '--force', '--detach', BASE])
    git(clone, ['clean', '-fdq'])
    git(clone, ['apply', `--include=*carry-${id}*`, join(CORPUS, id, 'change.patch')])
    const specs = git(clone, ['ls-files', '--others', '--exclude-standard']).split('\n').filter(path => path !== '')
    const vitest = vitestRun(clone, specs)
    const summary = `${vitest.stdout}${vitest.stderr}`.split('\n').filter(line => /Tests {2}/u.test(line)).join(' ').trim()
    records.push({ change: id, specs, failsWithoutChange: vitest.status !== 0, summary })
    console.log(`carry without ${id}: ${vitest.status !== 0 ? 'fails without the change' : 'PASSES without the change'} (${summary})`)
  }
  git(clone, ['checkout', '--quiet', '--force', '--detach', BASE])
  git(clone, ['clean', '-fdq'])
  writeFileSync(join(RESULTS, 'without.json'), `${JSON.stringify(records, null, 2)}\n`)
}

/** Where the pinned mergiraf binary is kept: a measuring tool only, downloaded into the scratch and never on PATH. */
const MERGIRAF = join(ROOT, '.proto/tools/bin/mergiraf')

/** The outcome of one syntax-aware merge of a conflicting carry. */
export interface MergirafCarry {
  readonly change: string
  readonly point: string
  readonly outcome: 'resolved' | 'conflict'
  /** Per conflicting path: whether mergiraf merged it without conflict markers. */
  readonly paths: readonly { readonly path: string; readonly merged: boolean; readonly ms: number }[]
  /** The commit holding the merged tree, when every path merged. */
  readonly result?: string
}

/**
 * Run mergiraf on three versions of one file under bubblewrap: no network, no home, only the folder holding the three
 * files bound in, and the binary read-only.
 * @param dir - the folder holding `base`, `left` and `right` with the file's extension.
 * @param name - the file's name, which picks the language.
 * @returns whether it merged without conflict, and the milliseconds it took.
 */
function mergirafOne(dir: string, name: string): { readonly merged: boolean; readonly ms: number } {
  const began = performance.now()
  const result = spawnSync('bwrap', ['--unshare-all', '--die-with-parent', '--ro-bind', '/usr', '/usr', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
    '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--ro-bind', MERGIRAF, '/mergiraf', '--bind', dir, '/work', '--chdir', '/work',
    '/mergiraf', 'merge', '--path-name', name, '--output', `/work/merged-${name}`, `/work/base-${name}`, `/work/left-${name}`, `/work/right-${name}`], { encoding: 'utf8', timeout: 120_000 })
  const ms = performance.now() - began
  const output = join(dir, `merged-${name}`)
  const merged = result.status === 0 && existsSync(output) && !/^(<{7}|>{7})/mu.test(readFileSync(output, 'utf8'))
  return { merged, ms }
}

/**
 * Retry each conflicting chain carry with mergiraf, the syntax-aware merge, on every path git left in conflict.
 * Needs `chain` first and the pinned binary under `.proto/tools/bin/`.
 */
function mergiraf(): void {
  if (!existsSync(MERGIRAF)) throw new Error(`${MERGIRAF} is missing`)
  const commits = JSON.parse(readFileSync(join(RESULTS, 'commits.json'), 'utf8')) as Record<string, string>
  const chainCarries = JSON.parse(readFileSync(join(RESULTS, 'git-chain.json'), 'utf8')) as GitCarry[]
  const byName = new Map(points(end()).map(point => [point.name, point]))
  const records: MergirafCarry[] = []
  for (const [index, carry] of chainCarries.entries()) {
    if (carry.outcome !== 'conflict') continue
    const previous = chainCarries.slice(0, index).findLast(candidate => candidate.change === carry.change)
    const carried = previous === undefined ? commits[carry.change] : previous.result
    const point = byName.get(carry.point)
    if (carried === undefined || point === undefined) continue
    git(LAB, ['checkout', '--quiet', '--force', '--detach', point.commit])
    git(LAB, ['clean', '-fdxq'])
    run(LAB, ['-c', 'merge.directoryRenames=true', '-c', 'merge.renames=true', '-c', 'rerere.enabled=false', ...IDENTITY, 'cherry-pick', '--no-commit', carried])
    const unmerged = git(LAB, ['diff', '--name-only', '--diff-filter=U']).split('\n').filter(path => path !== '')
    const paths = []
    for (const path of unmerged) {
      const dir = join(PROTO, 'mergiraf', `${carry.change}-${carry.point}`, String(paths.length))
      rmSync(dir, { recursive: true, force: true })
      mkdirSync(dir, { recursive: true })
      const name = path.split('/').at(-1) ?? 'file'
      for (const [stage, side] of [['1', 'base'], ['2', 'left'], ['3', 'right']] as const) {
        const version = run(LAB, ['show', `:${stage}:${path}`])
        writeFileSync(join(dir, `${side}-${name}`), version.status === 0 ? version.output : '')
      }
      const outcome = mergirafOne(dir, name)
      if (outcome.merged) {
        writeFileSync(join(LAB, path), readFileSync(join(dir, `merged-${name}`)))
        git(LAB, ['add', path])
      }
      paths.push({ path, ...outcome })
    }
    const resolved = paths.length > 0 && paths.every(path => path.merged)
    let result: string | undefined
    if (resolved) {
      git(LAB, [...IDENTITY, 'commit', '--quiet', '--allow-empty', '-m', `mergiraf ${carry.change} onto ${carry.point}`])
      result = git(LAB, ['rev-parse', 'HEAD'])
    } else {
      run(LAB, ['cherry-pick', '--abort'])
      run(LAB, ['reset', '--quiet', '--hard'])
    }
    records.push({ change: carry.change, point: carry.point, outcome: resolved ? 'resolved' : 'conflict', paths, ...result === undefined ? {} : { result } })
    console.log(`carry mergiraf ${carry.change} at ${carry.point}: ${resolved ? 'resolved' : 'still conflicting'} (${paths.map(path => `${path.path} ${path.merged ? 'merged' : 'conflict'} ${Math.round(path.ms)} ms`).join('; ')})`)
  }
  writeFileSync(join(RESULTS, 'mergiraf.json'), `${JSON.stringify(records, null, 2)}\n`)
}

/**
 * Run check specs under the vitest config that owns them: Delorun's packages have their own (`delorun/vitest.config.ts`),
 * and stage 2 uses `vitest.carry.config.ts` beside this file.
 * @param clone - the installed clone.
 * @param specs - the spec paths, relative to the clone; all under `delorun/` or none.
 * @returns vitest's result.
 */
function vitestRun(clone: string, specs: readonly string[]): ReturnType<typeof spawnSync<string>> {
  // Stage 2's checks import Delorun packages by name; its config resolves them to source, so a point needs no build.
  const config = SET.prefix === 'd'
    ? join(import.meta.dirname, 'vitest.carry.config.ts')
    : specs.every(spec => spec.startsWith('delorun/')) ? 'delorun/vitest.config.ts' : 'vitest.config.ts'
  const options = { cwd: clone, encoding: 'utf8', timeout: 600_000, env: { ...process.env, CI: '1' } } as const
  const args = ['run', '--root', '.', '--config', config, ...specs]
  if (SET.prefix !== 'd') return spawnSync('node_modules/.bin/vitest', args, options)
  // Some stage 2 checks listen on loopback; they run in their own network namespace, so no listener reaches the machine's.
  return spawnSync('unshare', ['--user', '--map-root-user', '--net', 'sh', '-c', 'ip link set lo up && exec node_modules/.bin/vitest "$@"', 'vitest', ...args], options)
}

/**
 * Make a point's standalone clone, detached at the point, ready for `pnpm install --frozen-lockfile`.
 * @param name - the point's name.
 */
function prepare(name: string): void {
  const point = points(end()).find(candidate => candidate.name === name)
  if (point === undefined) throw new Error(`no point named ${name}`)
  const clone = join(PROTO, 'points', name)
  if (!existsSync(clone)) git(PROTO, ['clone', '--quiet', '--shared', '--no-checkout', SOURCE, clone])
  git(clone, ['fetch', '--quiet', '--tags', SOURCE, '+refs/remotes/origin/main:refs/heads/source-main'])
  git(clone, ['checkout', '--quiet', '--force', '--detach', point.commit])
  console.log(clone)
}

/**
 * Remove a point's clone.
 * @param name - the point's name.
 */
function drop(name: string): void {
  if (!/^[\w.-]+$/u.test(name)) throw new Error(`not a point name: ${name}`)
  rmSync(join(PROTO, 'points', name), { recursive: true, force: true })
}

const [command, argument] = process.argv.slice(2)
if (command === 'points') console.log(JSON.stringify(points(existsSync(join(RESULTS, 'end')) ? end() : git(SOURCE, ['rev-parse', '--short=10', 'origin/main'])), null, 2))
else if (command === 'lab') lab()
else if (command === 'git') direct()
else if (command === 'chain') chain()
else if (command === 'test' && argument !== undefined) test(argument)
else if (command === 'prepare' && argument !== undefined) prepare(argument)
else if (command === 'without') without()
else if (command === 'mergiraf') mergiraf()
else if (command === 'drop' && argument !== undefined) drop(argument)
else {
  console.error('usage: carry.ts points | lab | git | chain | without | mergiraf | prepare <point> | test <point> | drop <point>')
  process.exitCode = 2
}
