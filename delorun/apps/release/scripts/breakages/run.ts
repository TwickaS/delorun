/**
 * Run one planted breakage against the throwaway home `install.ts` made, or one of its steps:
 *
 * `tsx delorun/apps/release/scripts/breakages/run.ts --work <dir> <fault> [trial|plant|check|undo]`
 * `tsx delorun/apps/release/scripts/breakages/run.ts --work <dir> --trials <fault>...`
 *
 * `trial` (the default) checks the home starts clean, plants the fault, starts the home and records what Delorun did
 * (the start's exit code and last lines, `status`, the health route, the safe-mode marker, `changes list`,
 * `recover status`, `doctor`, and what the fault's own exercise saw), stops it, undoes the fault, and checks the home
 * starts clean again. It writes `<work>/results/<fault>.json` and prints a summary. `plant`, `check` and `undo` run one
 * step on a stopped home. `--trials` runs several faults' trials one after another, each fault's output in
 * `<work>/results/<fault>.log`, a trial that throws recorded there and the next one run, and prints one line per fault.
 *
 * @module breakages/run
 */
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { FAULTS } from './faults.ts'
import { delorun, health, healthy, openHome, recorded, stopHome, tail, type BreakageHome, type Finished, type Recorded } from './home.ts'
import type { Fault, FaultCheck } from './fault.ts'

/** What one trial saw. */
export interface Trial {
  readonly fault: string
  readonly summary: string
  readonly at: string
  readonly before: { readonly start: string, readonly health: string }
  readonly planted: FaultCheck
  readonly start: { readonly status: number | null, readonly milliseconds: number, readonly tail: string }
  readonly recorded: Recorded
  readonly exercise: string | undefined
  /**
   * Today's manual way past a broken start: `delorun recover safe-mode`, a start, the exercise again, and
   * `exit-safe-mode`. Absent for a fault with its own start, whose fault lives only inside that start.
   */
  readonly safeMode: { readonly enter: string, readonly start: string, readonly health: string, readonly tail: string, readonly logs: string, readonly exercise: string | undefined, readonly exit: string } | undefined
  /** Whether the fault was still in the home after the start, which a recovery would have taken out. */
  readonly afterStart: FaultCheck
  readonly undone: FaultCheck
  readonly after: { readonly start: string, readonly health: string }
}

async function cleanStart(home: BreakageHome): Promise<{ readonly start: string, readonly health: string }> {
  const started = await delorun(home, ['start'], { timeoutMs: 300_000 })
  const answer = { start: `exit ${String(started.status)} in ${String(started.milliseconds)} ms`, health: await health(home) }
  await stopHome(home)
  return answer
}

/** Run the exercise and turn a failure into its reading. */
async function exercised(home: BreakageHome, fault: Fault): Promise<string | undefined> {
  return fault.exercise?.(home).catch((error: unknown) => `exercise threw: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
}

/**
 * Start the home in today's safe mode with the fault still in it, and leave safe mode again.
 * @param home - the home, stopped.
 * @param fault - the fault.
 * @param say - prints one line.
 * @returns what the safe-mode start saw.
 */
async function safeModeStart(home: BreakageHome, fault: Fault, say: (line: string) => void): Promise<NonNullable<Trial['safeMode']>> {
  say(`${fault.id}: safe mode`)
  const enter = await delorun(home, ['recover', 'safe-mode', '--reason', `breakages: ${fault.id}`], { timeoutMs: 60_000 })
  // `delorun` and `health` settle with a reading and never throw, and `exercised` turns a failure into one.
  const started = await delorun(home, ['start'], { timeoutMs: 300_000 })
  const reading = await health(home)
  const exercise = await exercised(home, fault)
  const logs = await delorun(home, ['logs', '-n', '12'], { timeoutMs: 60_000 })
  await stopHome(home)
  const exit = await delorun(home, ['recover', 'exit-safe-mode'], { timeoutMs: 60_000 })
  return {
    enter: `exit ${String(enter.status)}: ${tail(enter.output, 4)}`,
    start: `exit ${String(started.status)} in ${String(started.milliseconds)} ms`,
    health: reading,
    tail: tail(started.output, 12),
    logs: `exit ${String(logs.status)}: ${tail(logs.output, 12)}`,
    exercise,
    exit: `exit ${String(exit.status)}: ${tail(exit.output, 4)}`,
  }
}

/**
 * Run a fault's trial.
 * @param home - the home, stopped.
 * @param fault - the fault.
 * @param say - prints one line.
 * @returns what the trial saw.
 */
export async function trial(home: BreakageHome, fault: Fault, say: (line: string) => void): Promise<Trial> {
  say(`${fault.id}: clean start first`)
  const before = await cleanStart(home)
  if (!healthy(before.health)) throw new Error(`${fault.id}: the home does not start clean (${before.start}, health ${before.health}); undo the last fault first`)
  say(`${fault.id}: plant`)
  try {
    await fault.plant(home)
  } catch (error) {
    // A plant that failed halfway is taken out, so the next trial starts on a clean home.
    await fault.undo(home).catch(() => {})
    throw error
  }
  const planted = await fault.check(home)
  if (!planted.present) throw new Error(`${fault.id}: plant left no fault: ${planted.detail}`)
  say(`${fault.id}: start with the fault`)
  let started: Finished
  let readings: Recorded
  let exercise: string | undefined
  try {
    started = await (fault.start?.(home) ?? delorun(home, ['start'], { timeoutMs: 300_000 }))
  } catch (error) {
    await stopHome(home)
    await fault.undo(home).catch(() => {})
    throw error
  }
  try {
    // An exercise that fails is itself a reading; the rest of the trial still runs.
    exercise = await exercised(home, fault)
    readings = await recorded(home)
  } finally {
    await stopHome(home)
  }
  const safeMode = fault.start === undefined ? await safeModeStart(home, fault, say) : undefined
  const afterStart = await fault.check(home)
  say(`${fault.id}: undo`)
  await fault.undo(home)
  const undone = await fault.check(home)
  const after = await cleanStart(home)
  return {
    fault: fault.id,
    summary: fault.summary,
    at: new Date().toISOString(),
    before,
    planted,
    start: { status: started.status, milliseconds: started.milliseconds, tail: tail(started.output, 30) },
    recorded: readings,
    exercise,
    safeMode,
    afterStart,
    undone,
    after,
  }
}

/**
 * Run one trial and write its result.
 * @param home - the home, stopped.
 * @param fault - the fault.
 * @param say - prints one line.
 * @returns the result.
 */
async function recordTrial(home: BreakageHome, fault: Fault, say: (line: string) => void): Promise<Trial> {
  const result = await trial(home, fault, say)
  mkdirSync(join(home.work, 'results'), { recursive: true })
  writeFileSync(join(home.work, 'results', `${fault.id}.json`), `${JSON.stringify(result, undefined, 2)}\n`)
  return result
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2)
  const workAt = args.indexOf('--work')
  const work = workAt === -1 ? undefined : args[workAt + 1]
  const rest = args.filter((_, index) => index !== workAt && index !== workAt + 1)
  const usage = `usage: run.ts --work <dir> <${FAULTS.map(each => each.id).join('|')}> [trial|plant|check|undo]\n       run.ts --work <dir> --trials <fault>...`
  if (work !== undefined && rest[0] === '--trials') {
    const faults = rest.slice(1).map(id => FAULTS.find(candidate => candidate.id === id))
    if (faults.length === 0 || faults.includes(undefined)) {
      console.error(usage)
      process.exitCode = 2
    } else {
      const home = openHome(resolve(work))
      mkdirSync(join(home.work, 'results'), { recursive: true })
      for (const fault of faults as Fault[]) {
        const log = join(home.work, 'results', `${fault.id}.log`)
        writeFileSync(log, '')
        const say = (line: string): void => appendFileSync(log, `${new Date().toISOString()} ${line}\n`)
        try {
          await recordTrial(home, fault, say)
          console.log(`${fault.id}: done`)
        } catch (error) {
          say(`trial threw: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
          console.log(`${fault.id}: threw (${log})`)
          process.exitCode = 1
        }
      }
    }
  } else {
    const [id, step = 'trial'] = rest
    const fault = FAULTS.find(candidate => candidate.id === id)
    if (work === undefined || fault === undefined || !['trial', 'plant', 'check', 'undo'].includes(step)) {
      console.error(usage)
      process.exitCode = 2
    } else {
      const home = openHome(resolve(work))
      if (step === 'plant') await fault.plant(home)
      else if (step === 'undo') await fault.undo(home)
      else if (step === 'check') console.log(JSON.stringify(await fault.check(home)))
      else console.log(JSON.stringify(await recordTrial(home, fault, line => console.log(line)), undefined, 2))
    }
  }
}
