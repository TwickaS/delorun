/**
 * The shake command line, and which scenarios a `--set` selects.
 *
 * @module @delorun/shake/options
 */
import { parseArgs } from 'node:util'
import { REPLAYS_GROUP, REPLAYS_ID_PREFIX, REPLAYS_SETS } from './replays.ts'
import { SHAKE_SETS, type Scenario } from './scenario.ts'

/** The usage text. */
export const USAGE = [
  'usage: pnpm run shake -- [--set <pr|nightly|release|scenario ids>]... [--closure <dir> | --channel <dir> --keys <dir> [--previous <version>]] [--keep] [--report <file>] [--list]',
  '       pnpm run shake -- faults ...   (the planted-fault runner; pnpm run shake -- faults --help)',
  '',
  '  --set       a set, scenario ids or the replays group, comma-separated or repeated; pr when left out',
  '  --closure   install from this built runtime closure instead of the tree\'s cached one',
  '  --channel   install from this signed release channel folder, such as a release cut\'s, instead of signing releases',
  '  --keys      with --channel: the folder holding the channel\'s timestamp.pem, which signs the snapshot the previous release installs from',
  '  --previous  with --channel: the release the update starts from; the newest older one in the channel by default',
  '  --keep      keep the throwaway roots of failed scenarios',
  '  --report    write the JSON report here',
  '  --list      list the scenarios and their sets',
  '  --prepare   build the tree\'s closure and stop',
].join('\n')

/** A command-line mistake. */
export class ShakeUsageError extends Error {
  override name = 'ShakeUsageError'
}

/** The parsed command line. */
export interface ShakeCommandLine {
  readonly sets: readonly string[]
  readonly closure?: string
  /** A signed channel folder to install from instead of the tree's releases. */
  readonly channel?: string
  /** With {@link ShakeCommandLine.channel}: the folder holding its `timestamp.pem`. */
  readonly keys?: string
  /** With {@link ShakeCommandLine.channel}: the release an update starts from. */
  readonly previous?: string
  readonly keep: boolean
  readonly report?: string
  readonly list: boolean
  readonly prepare: boolean
}

/** A release version, as `--previous` names one. */
const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?$/u

/**
 * Parse the command line.
 * @param argv - the arguments after the script.
 * @returns the command line.
 * @throws {ShakeUsageError} on an unknown or misused option.
 */
export function parseShakeArgs(argv: readonly string[]): ShakeCommandLine {
  // `pnpm run shake -- <options>` passes the separator through.
  const args = argv[0] === '--' ? argv.slice(1) : argv
  let values
  try {
    ({ values } = parseArgs({
      args: [...args],
      options: {
        set: { type: 'string', multiple: true },
        closure: { type: 'string' },
        channel: { type: 'string' },
        keys: { type: 'string' },
        previous: { type: 'string' },
        keep: { type: 'boolean', default: false },
        report: { type: 'string' },
        list: { type: 'boolean', default: false },
        prepare: { type: 'boolean', default: false },
      },
      strict: true,
      allowPositionals: false,
    }))
  } catch (error) {
    throw new ShakeUsageError(error instanceof Error ? error.message : String(error))
  }
  const sets = (values.set ?? ['pr']).flatMap(value => value.split(',')).map(value => value.trim()).filter(value => value !== '')
  if (sets.length === 0) throw new ShakeUsageError('--set names nothing')
  if (values.report === '') throw new ShakeUsageError('--report names no file')
  if (values.channel === undefined && (values.keys !== undefined || values.previous !== undefined)) throw new ShakeUsageError('--keys and --previous go with --channel')
  if (values.channel !== undefined && values.closure !== undefined) throw new ShakeUsageError('--channel installs the channel\'s releases, so it takes no --closure')
  if (values.channel !== undefined && (values.keys ?? '') === '') throw new ShakeUsageError('--channel needs --keys <dir>, the folder holding the channel\'s timestamp.pem')
  if (values.channel === '') throw new ShakeUsageError('--channel names no folder')
  if (values.previous !== undefined && !VERSION.test(values.previous)) throw new ShakeUsageError(`--previous is a release version, not ${values.previous}`)
  const channel = values.channel === undefined ? {} : { channel: values.channel, keys: values.keys!, ...values.previous === undefined ? {} : { previous: values.previous } }
  return { sets, ...values.closure === undefined ? {} : { closure: values.closure }, ...channel, keep: values.keep, ...values.report === undefined ? {} : { report: values.report }, list: values.list, prepare: values.prepare }
}

/** What a run's `--set` values select: the scenarios, and whether the recorded-session replays run. */
export interface ShakeSelection {
  /** The scenarios, in the order the scenario list holds them, each once. */
  readonly scenarios: readonly Scenario[]
  /** Whether the {@link REPLAYS_GROUP} group runs: `--set replays`, a set it belongs to, or one of its entries' ids. */
  readonly replays: boolean
}

/**
 * What a run's `--set` values select. A value is a set, a scenario id, the replays group, or the id of one of the
 * group's report entries (`replays:<folder>`), which selects the whole group, so a run can repeat the entry that failed.
 * @param sets - set names, scenario ids or the group.
 * @param scenarios - every scenario.
 * @returns the scenarios and whether the replays run.
 * @throws {ShakeUsageError} when a value is none of these, or the selection is empty.
 */
export function selectRun(sets: readonly string[], scenarios: readonly Scenario[]): ShakeSelection {
  const ids = new Set(scenarios.map(scenario => scenario.id))
  const known: ReadonlySet<string> = new Set(SHAKE_SETS)
  const isReplays = (value: string): boolean => value === REPLAYS_GROUP || value.startsWith(REPLAYS_ID_PREFIX)
  for (const value of sets) {
    if (!known.has(value) && !ids.has(value) && !isReplays(value)) {
      throw new ShakeUsageError(`${JSON.stringify(value)} is neither a set (${SHAKE_SETS.join(', ')}), a scenario id nor the ${REPLAYS_GROUP} group`)
    }
  }
  const selected = scenarios.filter(scenario => sets.includes(scenario.id) || scenario.sets.some(set => sets.includes(set)))
  const replays = sets.some(value => isReplays(value) || REPLAYS_SETS.some(set => set === value))
  if (selected.length === 0 && !replays) throw new ShakeUsageError(`no scenario is in ${sets.join(', ')}`)
  return { scenarios: selected, replays }
}

/**
 * Check a scenario list: ids are unique.
 * @param scenarios - the list.
 * @returns the list.
 * @throws {Error} on a repeated id.
 */
export function checkScenarioList(scenarios: readonly Scenario[]): readonly Scenario[] {
  const seen = new Set<string>()
  for (const scenario of scenarios) {
    if (seen.has(scenario.id)) throw new Error(`two scenarios have the id ${scenario.id}`)
    seen.add(scenario.id)
  }
  return scenarios
}
