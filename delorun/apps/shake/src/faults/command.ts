/**
 * `pnpm run shake -- faults`: the planted-fault runner's command line. It plants each patch of a folder on a pinned base
 * and appends a result line per fault, runs the unplanted base a number of times (`--baseline`), or counts a result file
 * (`--summary`).
 *
 * @module @delorun/shake/faults/command
 */
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { run, outputTail } from '../harness/processes.ts'
import { removeTree } from '../harness/roots.ts'
import { createInterrupt, interruptOnSignals } from '../interrupt.ts'
import { summarise, summaryText, type ChecksResult, type ResultLine } from './results.ts'
import { runFaults } from './runner.ts'
import { commandSteps } from './steps.ts'

/** The usage text. */
export const FAULTS_USAGE = [
  'usage: pnpm run shake -- faults <dir> --base <commit> [options]',
  '       pnpm run shake -- faults --baseline <n> --base <commit> [options]',
  '       pnpm run shake -- faults --summary <file>',
  '',
  '  <dir>        the fault patches (*.patch, *.diff), planted one at a time in name order',
  '  --base       the commit every fault is planted on',
  '  --out        the JSON-lines result file; .cache/delorun-shake/faults/<base>.jsonl when left out',
  '  --sets       the sets in order, comma-separated; pr,nightly when left out. A later set runs the scenarios',
  '               the earlier ones did not, and only when they missed the fault',
  '  --all-sets   run every set even when an earlier one caught the fault',
  '  --every-layer  run the build and the sets after the checks caught the fault; by default a catch the checks',
  '               confirm by running the failed checks again ends the fault there (the first catch)',
  '  --checks     the check tier run over each fault: lane (a push\'s, the default) or merge (the lead\'s)',
  '  --check-slots  the queue slots the checks and the build hold, so the round leaves room for other runs; 8 when',
  '               left out',
  '  --model      who wrote the faults, "<model> via <tool>", for the throwaway commit; none when left out',
  '  --resume     leave out the faults the result file already has a line for',
  '  --scratch    the folder the worktree and reports go in; a new one under the system\'s temporary folder',
  '  --keep       keep the worktree and the scratch folder',
  '  --baseline   run the unplanted base this many times instead of planting faults',
  '  --summary    print the counts of a result file and stop',
].join('\n')

/** The queue slots the checks and the build hold when the command line names no other count. */
export const DEFAULT_CHECK_SLOTS = 8

/** A command-line mistake. */
export class FaultsUsageError extends Error {
  override name = 'FaultsUsageError'
}

/** The parsed command line. */
export interface FaultsCommandLine {
  readonly patches?: string
  readonly base?: string
  readonly out?: string
  readonly sets: readonly string[]
  readonly allSets: boolean
  /** Stop at the first confirmed catch, unless `--every-layer`. */
  readonly firstCatch: boolean
  readonly checks: ChecksResult['tier']
  /** The queue slots the checks and the build hold. */
  readonly checkSlots: number
  readonly model: string
  readonly resume: boolean
  readonly scratch?: string
  readonly keep: boolean
  readonly baseline?: number
  readonly summary?: string
}

/**
 * Parse the arguments after `faults`.
 * @param argv - the arguments.
 * @returns the command line.
 * @throws {FaultsUsageError} on a mistake.
 */
export function parseFaultsArgs(argv: readonly string[]): FaultsCommandLine {
  let parsed: ReturnType<typeof parseArgs<{ options: typeof OPTIONS, allowPositionals: true }>>
  try {
    parsed = parseArgs({ args: [...argv], options: OPTIONS, allowPositionals: true, strict: true })
  } catch (error) {
    throw new FaultsUsageError(error instanceof Error ? error.message : String(error))
  }
  const { values, positionals } = parsed
  if (values.help === true) throw new FaultsUsageError('the planted-fault runner')
  if (positionals.length > 1) throw new FaultsUsageError(`one folder of patches, not ${String(positionals.length)}`)
  const checks = values.checks ?? 'lane'
  if (checks !== 'lane' && checks !== 'merge') throw new FaultsUsageError(`--checks is lane or merge, not ${checks}`)
  const sets = (values.sets ?? 'pr,nightly').split(',').map(set => set.trim()).filter(set => set !== '')
  if (sets.length === 0) throw new FaultsUsageError('--sets names no set')
  const checkSlots = Number(values['check-slots'] ?? DEFAULT_CHECK_SLOTS)
  if (!Number.isInteger(checkSlots) || checkSlots < 1) throw new FaultsUsageError(`--check-slots is a count of slots, not ${values['check-slots'] ?? ''}`)
  let baseline: number | undefined
  if (values.baseline !== undefined) {
    baseline = Number(values.baseline)
    if (!Number.isInteger(baseline) || baseline < 1) throw new FaultsUsageError(`--baseline is a count of runs, not ${values.baseline}`)
  }
  const line: FaultsCommandLine = {
    sets, checks, checkSlots, allSets: values['all-sets'] ?? false, firstCatch: values['every-layer'] !== true, model: values.model ?? 'none', resume: values.resume ?? false, keep: values.keep ?? false,
    ...positionals[0] === undefined ? {} : { patches: positionals[0] },
    ...values.base === undefined ? {} : { base: values.base },
    ...values.out === undefined ? {} : { out: values.out },
    ...values.scratch === undefined ? {} : { scratch: values.scratch },
    ...values.summary === undefined ? {} : { summary: values.summary },
    ...baseline === undefined ? {} : { baseline },
  }
  if (line.summary !== undefined) return line
  if (line.base === undefined) throw new FaultsUsageError('--base names the commit the faults are planted on')
  if (line.baseline === undefined && line.patches === undefined) throw new FaultsUsageError('name the folder of patches, or --baseline <n>')
  if (line.baseline !== undefined && line.patches !== undefined) throw new FaultsUsageError('--baseline plants no fault; leave out the folder')
  return line
}

const OPTIONS = {
  base: { type: 'string' },
  out: { type: 'string' },
  sets: { type: 'string' },
  'all-sets': { type: 'boolean' },
  'every-layer': { type: 'boolean' },
  checks: { type: 'string' },
  'check-slots': { type: 'string' },
  model: { type: 'string' },
  resume: { type: 'boolean' },
  scratch: { type: 'string' },
  keep: { type: 'boolean' },
  baseline: { type: 'string' },
  summary: { type: 'string' },
  help: { type: 'boolean' },
} as const

/**
 * Read a result file.
 * @param path - the file.
 * @returns its lines.
 */
export function readResults(path: string): ResultLine[] {
  return readFileSync(path, 'utf8').split('\n').filter(text => text.trim() !== '').map(text => JSON.parse(text) as ResultLine)
}

/**
 * The fault patches of a folder, in name order.
 * @param folder - the folder.
 * @returns their absolute paths.
 */
export function faultPatches(folder: string): string[] {
  return readdirSync(folder).filter(name => /\.(?:patch|diff)$/u.test(name)).sort().map(name => resolve(folder, name))
}

/**
 * Run the command.
 * @param argv - the arguments after `faults`.
 * @param log - writes a line.
 * @returns the exit code: 0 when the round ended, 1 when the runner failed, 2 on a usage mistake, 130 when interrupted.
 */
export async function faultsMain(argv: readonly string[], log: (text: string) => void = text => { process.stderr.write(`${text}\n`) }): Promise<number> {
  let line: FaultsCommandLine
  try {
    line = parseFaultsArgs(argv)
  } catch (error) {
    if (!(error instanceof FaultsUsageError)) throw error
    log(`${error.message}\n\n${FAULTS_USAGE}`)
    return 2
  }
  if (line.summary !== undefined) {
    for (const text of summaryText(summarise(readResults(line.summary)))) process.stdout.write(`${text}\n`)
    return 0
  }
  const env = process.env
  const git = async (args: readonly string[]): Promise<string> => {
    const finished = await run({ command: 'git', args, cwd: process.cwd(), env, timeoutMs: 60_000 })
    if (finished.code !== 0) throw new Error(`git ${args.join(' ')} exited ${String(finished.code)}:\n${outputTail(finished, 5)}`)
    return finished.lines.filter(output => output.stream === 'stdout').map(output => output.text).join('\n').trim()
  }
  const interrupt = createInterrupt()
  const removeHandlers = interruptOnSignals(interrupt, log)
  const scratch = line.scratch ?? mkdtempSync(join(tmpdir(), 'delorun-shake-faults-'))
  try {
    const repository = await git(['rev-parse', '--show-toplevel'])
    const base = await git(['rev-parse', '--verify', `${line.base ?? 'HEAD'}^{commit}`])
    const patches = line.patches === undefined ? [] : faultPatches(line.patches)
    if (line.baseline === undefined && patches.length === 0) {
      log(`no *.patch or *.diff in ${line.patches ?? ''}\n\n${FAULTS_USAGE}`)
      return 2
    }
    const out = resolve(line.out ?? join(repository, '.cache', 'delorun-shake', 'faults', `${base.slice(0, 12)}${line.baseline === undefined ? '' : '-baseline'}.jsonl`))
    log(`faults: ${line.baseline === undefined ? `${String(patches.length)} fault(s)` : `${String(line.baseline)} baseline round(s)`} on ${base.slice(0, 10)}, results in ${out}, scratch ${scratch}`)
    const result = await runFaults({
      repository, base, patches, scratch, out, sets: line.sets, allSets: line.allSets, firstCatch: line.firstCatch, model: line.model, resume: line.resume, keep: line.keep, env,
      ...line.baseline === undefined ? {} : { baseline: line.baseline },
    }, commandSteps({ runner: repository, checksTier: line.checks, checkSlots: line.checkSlots, env, interrupt, log }), { log, interrupt })
    if (line.baseline === undefined) for (const text of summaryText(summarise(readResults(out)))) log(text)
    return result.interrupted ? 130 : 0
  } catch (error) {
    log(`faults: ${error instanceof Error ? error.message : String(error)}`)
    return 1
  } finally {
    removeHandlers()
    if (line.scratch === undefined && !line.keep) removeTree(scratch)
  }
}
