/**
 * The dry run of a stage 3 round against the nightly carry's state: `round.ts --state <carry state> --end <commit>
 * --move-map <file> [--source <repository>] [--out <report.json>]`.
 *
 * It takes every change where the nightly carry left it, which must be the round's base (the state's last point), and
 * carries it across the round's merges, from the base to `--end` on the first-parent line, with the move map and
 * without it (`move-map.ts`). A change the nightly holds for a redo is left out and listed: the gate carries only
 * changes standing clean at the base. The run works in a throwaway clone of the nightly's lab that shares its objects,
 * so it never moves the lab's checkout or refs and can run beside a night. `--source` fetches the round's commits into
 * that clone first. Nothing calls a model and no check runs: a conflict holds the change for the rest of the round on
 * that side.
 *
 * It prints one line per merge and a summary line, and writes the full report (`delorun.carry-round/1`) to `--out`.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { carryRound, parseMoveMap, roundPoints, type RoundReport } from './move-map.ts'
import { git, readState, run } from './nightly.ts'

/** The inputs of a dry run. */
export interface DryRunOptions {
  /** The nightly carry's state directory: `state.json` and `lab/`. */
  readonly state: string
  /** The round's last merge. */
  readonly end: string
  /** The move map's JSON text. */
  readonly map: string
  /** A repository to fetch the round's commits from, when the lab may not have them yet. */
  readonly source?: string
}

/** A dry run's result: the round's report, and the changes left out because the nightly holds them. */
export interface DryRunResult {
  /** The round's report. */
  readonly report: RoundReport
  /** The changes held for a redo, which the round does not carry. */
  readonly leftOut: readonly { readonly id: string, readonly reason: string }[]
  /** The printed lines: one per merge, then the summary. */
  readonly lines: readonly string[]
}

/**
 * Dry-run a round from the nightly state.
 * @param options - the run's inputs.
 * @returns the report, the changes left out and the printed lines.
 * @throws {Error} when the state has no night yet, or the map is malformed, or `--end` does not descend from the base.
 */
export function dryRunRound(options: DryRunOptions): DryRunResult {
  const state = readState(options.state)
  if (state.point === undefined) throw new Error('round: the nightly state has no night yet; its last point is the round\'s base')
  const map = parseMoveMap(options.map)
  const scratch = mkdtempSync(join(tmpdir(), 'carry-round-'))
  try {
    const lab = join(scratch, 'lab')
    git(scratch, ['clone', '--quiet', '--shared', '--no-checkout', resolve(options.state, 'lab'), lab])
    git(lab, ['config', 'gc.auto', '0'])
    if (options.source !== undefined) git(lab, ['fetch', '--quiet', resolve(options.source), '+refs/heads/*:refs/remotes/source/*'])
    const base = state.point
    const end = git(lab, ['rev-parse', `${options.end}^{commit}`])
    if (run(lab, ['merge-base', '--is-ancestor', base, end]).status !== 0) throw new Error(`round: ${options.end} does not descend from the nightly's last point ${base.slice(0, 10)}`)
    const entries = Object.entries(state.changes)
    const leftOut = entries.filter(([, change]) => change.status !== 'clean' || change.point !== base)
      .map(([id, change]) => ({ id, reason: change.status === 'clean' ? `at ${change.point.slice(0, 10)}, not the base` : `redo needed (${change.reason ?? 'conflict'})` }))
    const changes = entries.filter(([, change]) => change.status === 'clean' && change.point === base).map(([id, change]) => ({ id, commit: change.commit }))
    const report = carryRound({ lab, map, base, points: roundPoints(lab, base, end), changes })
    const clean = (point: RoundReport['points'][number], side: 'with' | 'without'): number => point.carries.filter(carry => carry[side] === 'clean').length
    const lines = report.points.map(point => `round ${map.round} ${point.point.slice(0, 10)}: entries ${point.entries === 0 ? 'none' : point.fired.join(' ')}, clean with the map ${clean(point, 'with')}/${changes.length}, without ${clean(point, 'without')}/${changes.length}`)
    const dropped = report.points.flatMap(point => point.carries).filter(carry => carry.with === 'dropped').map(carry => carry.id)
    lines.push(`round ${map.round} dry run ${base.slice(0, 10)}..${end.slice(0, 10)}: ${changes.length} changes, updates without hand resolution with the map ${report.withoutHand.with}/${report.withoutHand.of}, without ${report.withoutHand.without}/${report.withoutHand.of}`
      + `, dropped ${dropped.length === 0 ? 'none' : dropped.join(' ')}, left out ${leftOut.length}`
      + `, never took effect ${report.neverTookEffect.length === 0 ? 'none' : report.neverTookEffect.join(' ')}, missing targets ${report.missingTargets.length}, misplaced files ${report.misplacedCount}, unmapped renames ${report.unmapped.length}`)
    return { report, leftOut, lines }
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

/**
 * Parse the command line.
 * @param argv - the arguments after the script.
 * @returns the options, or a usage error.
 */
export function parseRoundArgs(argv: readonly string[]): { readonly state: string, readonly end: string, readonly map: string, readonly source?: string, readonly out?: string } | { readonly error: string } {
  const values = new Map<string, string>()
  for (let index = 0; index < argv.length; index += 2) {
    const name = argv[index] ?? ''
    const value = argv[index + 1]
    if (!['--state', '--end', '--move-map', '--source', '--out'].includes(name) || value === undefined) return { error: `unknown or incomplete argument ${name}` }
    values.set(name, value)
  }
  const state = values.get('--state')
  const end = values.get('--end')
  const map = values.get('--move-map')
  if (state === undefined || end === undefined || map === undefined) return { error: '--state, --end and --move-map are required' }
  const source = values.get('--source')
  const out = values.get('--out')
  return { state, end, map, ...source === undefined ? {} : { source }, ...out === undefined ? {} : { out } }
}

/**
 * Run the command line.
 * @param argv - the arguments after the script.
 * @returns the exit code.
 */
function main(argv: readonly string[]): number {
  const options = parseRoundArgs(argv)
  if ('error' in options) {
    console.error(`carry round: ${options.error}\nusage: round.ts --state <carry state> --end <commit> --move-map <file> [--source <repository>] [--out <report.json>]`)
    return 2
  }
  const result = dryRunRound({ state: options.state, end: options.end, map: readFileSync(options.map, 'utf8'), ...options.source === undefined ? {} : { source: options.source } })
  if (options.out !== undefined) writeFileSync(options.out, `${JSON.stringify({ ...result.report, leftOut: result.leftOut }, null, 2)}\n`)
  for (const held of result.leftOut) console.log(`carry round: left out ${held.id}: ${held.reason}`)
  for (const line of result.lines) console.log(line)
  return 0
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) process.exitCode = main(process.argv.slice(2))
