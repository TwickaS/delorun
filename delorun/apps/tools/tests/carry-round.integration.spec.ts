import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { dryRunRound, parseRoundArgs } from '../src/carry/round.ts'

let state: string
let lab: string

const git = (args: readonly string[]): string => execFileSync('git', args, {
  cwd: lab, encoding: 'utf8', timeout: 60_000,
  env: { ...process.env, GIT_AUTHOR_DATE: '2026-12-01T10:00:00Z', GIT_COMMITTER_DATE: '2026-12-01T10:00:00Z' },
}).trim()
const write = (files: Record<string, string>): void => {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(lab, path)), { recursive: true })
    writeFileSync(join(lab, path), text)
  }
}
const commit = (message: string): string => {
  git(['add', '-A'])
  git(['-c', 'user.name=t', '-c', 'user.email=t@t.invalid', 'commit', '--quiet', '-m', message])
  return git(['rev-parse', 'HEAD'])
}
const numbered = (prefix: string, count: number, edits: Record<number, string> = {}): string =>
  `${Array.from({ length: count }, (_, index) => edits[index + 1] ?? `${prefix} ${index + 1}`).join('\n')}\n`
/** A change carried onto `base`, as the nightly leaves it: a commit whose parent is `base`. */
const change = (base: string, files: Record<string, string>): string => {
  git(['checkout', '--quiet', '--detach', base])
  write(files)
  const made = commit('change')
  git(['checkout', '--quiet', 'main'])
  return made
}

const MAP = JSON.stringify({ schema: 'delorun.move-map/1', round: 'toy', paths: [{ from: 'pkg/', to: 'core/' }], deleted: [], packages: [] })

beforeEach(() => {
  state = mkdtempSync(join(tmpdir(), 'carry-round-state-'))
  lab = join(state, 'lab')
  mkdirSync(lab)
  git(['init', '--quiet', '--initial-branch', 'main'])
})

afterEach(() => {
  rmSync(state, { recursive: true, force: true })
})

describe('dryRunRound', () => {
  it('carries the changes standing at the nightly\'s last point across the round, leaving the lab as it was', () => {
    write({ 'pkg/src/a.ts': numbered('export const a', 12), 'app/use.ts': numbered('u', 6) })
    const base = commit('base')
    const x = change(base, { 'pkg/src/a.ts': numbered('export const a', 12, { 3: 'export const a3 = 3' }) })
    const y = change(base, { 'app/use.ts': numbered('u', 6, { 2: 'u two' }) })
    const z = change(base, { 'app/use.ts': numbered('u', 6, { 5: 'u five' }) })
    writeFileSync(join(state, 'state.json'), JSON.stringify({
      schema: 'delorun.carry-state/1', point: base, nights: [],
      changes: {
        x: { commit: x, point: base, status: 'clean' },
        y: { commit: y, point: base, status: 'clean' },
        z: { commit: z, point: base, status: 'redo-needed', target: base, reason: 'conflict' },
      },
    }))
    git(['mv', 'pkg', 'core'])
    write({ 'core/src/a.ts': `${numbered('// header', 20)}${numbered('export const a', 12)}` })
    const end = commit('round: move pkg to core')
    git(['checkout', '--quiet', '--detach', base])
    const before = { head: git(['rev-parse', 'HEAD']), refs: git(['for-each-ref']) }

    const result = dryRunRound({ state, end, map: MAP })
    expect(result.leftOut).toEqual([{ id: 'z', reason: 'redo needed (conflict)' }])
    expect(result.report.points.map(point => point.carries.map(carry => `${carry.id}:${carry.without}/${carry.with}`))).toEqual([['x:conflict/clean', 'y:clean/clean']])
    expect(result.lines).toEqual([
      `round toy ${end.slice(0, 10)}: entries pkg/, clean with the map 2/2, without 1/2`,
      `round toy dry run ${base.slice(0, 10)}..${end.slice(0, 10)}: 2 changes, updates without hand resolution with the map 1/1, without 0/1, dropped none, left out 1, never took effect none, missing targets 0, misplaced files 0, unmapped renames 0`,
    ])
    expect({ head: git(['rev-parse', 'HEAD']), refs: git(['for-each-ref']) }).toEqual(before)
  })

  it('refuses a state with no night and an end that does not descend from the base', () => {
    write({ 'a.ts': 'a\n' })
    const base = commit('base')
    expect(() => dryRunRound({ state, end: base, map: MAP })).toThrow(/no night yet/u)
    git(['checkout', '--quiet', '--orphan', 'other'])
    write({ 'b.ts': 'b\n' })
    const other = commit('unrelated')
    writeFileSync(join(state, 'state.json'), JSON.stringify({ schema: 'delorun.carry-state/1', point: base, nights: [], changes: {} }))
    expect(() => dryRunRound({ state, end: other, map: MAP })).toThrow(/does not descend/u)
  })
})

describe('parseRoundArgs', () => {
  it('needs the state, the end and the map', () => {
    expect(parseRoundArgs(['--state', 's', '--end', 'e', '--move-map', 'm.json'])).toEqual({ state: 's', end: 'e', map: 'm.json' })
    expect(parseRoundArgs(['--state', 's', '--end', 'e'])).toEqual({ error: '--state, --end and --move-map are required' })
    expect(parseRoundArgs(['--state'])).toEqual({ error: 'unknown or incomplete argument --state' })
  })
})
