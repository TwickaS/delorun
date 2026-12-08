/**
 * The shake command line, and which scenarios a `--set` selects.
 *
 * @module @delorun/shake/options
 */
import { parseArgs } from 'node:util'
import { SHAKE_SETS, type Scenario } from './scenario.ts'

/** The usage text. */
export const USAGE = [
  'usage: pnpm run shake -- [--set <pr|nightly|release|scenario ids>]... [--closure <dir>] [--keep] [--report <file>] [--list]',
  '       pnpm run shake -- faults ...   (the planted-fault runner; pnpm run shake -- faults --help)',
  '',
  '  --set       a set, or scenario ids, comma-separated or repeated; pr when left out',
  '  --closure   install from this built runtime closure instead of the tree\'s cached one',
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
  readonly keep: boolean
  readonly report?: string
  readonly list: boolean
  readonly prepare: boolean
}

/** The options that come later in the plan; named here so the refusal says when. */
const LATER: Readonly<Record<string, string>> = {
  channel: '#319 (installing from a signed channel folder, for the release cut)',
  launcher: '#319',
  keys: '#319',
  previous: '#319',
}

/**
 * Parse the command line.
 * @param argv - the arguments after the script.
 * @returns the command line.
 * @throws {ShakeUsageError} on an unknown or misused option.
 */
export function parseShakeArgs(argv: readonly string[]): ShakeCommandLine {
  // `pnpm run shake -- <options>` passes the separator through.
  const args = argv[0] === '--' ? argv.slice(1) : argv
  for (const [name, when] of Object.entries(LATER)) {
    if (args.some(arg => arg === `--${name}` || arg.startsWith(`--${name}=`))) throw new ShakeUsageError(`--${name} is not built yet; it comes with ${when}`)
  }
  let values
  try {
    ({ values } = parseArgs({
      args: [...args],
      options: {
        set: { type: 'string', multiple: true },
        closure: { type: 'string' },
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
  return { sets, ...values.closure === undefined ? {} : { closure: values.closure }, keep: values.keep, ...values.report === undefined ? {} : { report: values.report }, list: values.list, prepare: values.prepare }
}

/**
 * The scenarios a run's `--set` values select, in the order the scenario list holds them, each once.
 * @param sets - set names or scenario ids.
 * @param scenarios - every scenario.
 * @returns the selected scenarios.
 * @throws {ShakeUsageError} when a value is neither a set nor a scenario id, or the selection is empty.
 */
export function selectScenarios(sets: readonly string[], scenarios: readonly Scenario[]): readonly Scenario[] {
  const ids = new Set(scenarios.map(scenario => scenario.id))
  const known: ReadonlySet<string> = new Set(SHAKE_SETS)
  for (const value of sets) {
    if (!known.has(value) && !ids.has(value)) throw new ShakeUsageError(`${JSON.stringify(value)} is neither a set (${SHAKE_SETS.join(', ')}) nor a scenario id`)
  }
  const selected = scenarios.filter(scenario => sets.includes(scenario.id) || scenario.sets.some(set => sets.includes(set)))
  if (selected.length === 0) throw new ShakeUsageError(`no scenario is in ${sets.join(', ')}`)
  return selected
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
