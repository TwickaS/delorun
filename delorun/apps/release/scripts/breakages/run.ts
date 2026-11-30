/**
 * Run one planted breakage against the throwaway home `install.ts` made, or one of its steps:
 *
 * `tsx delorun/apps/release/scripts/breakages/run.ts --work <dir> <fault> [trial|plant|check|undo]`
 *
 * `trial` (the default) checks the home starts clean, plants the fault, starts the home and records what Delorun did
 * (the start's exit code and last lines, `status`, the health route, the safe-mode marker, `changes list`,
 * `recover status`, `doctor`, and what the fault's own exercise saw), stops it, undoes the fault, and checks the home
 * starts clean again. It writes `<work>/results/<fault>.json` and prints a summary. `plant`, `check` and `undo` run one
 * step on a stopped home.
 *
 * @module breakages/run
 */
import { mkdirSync, writeFileSync } from 'node:fs'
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
  await fault.plant(home)
  const planted = await fault.check(home)
  if (!planted.present) throw new Error(`${fault.id}: plant left no fault: ${planted.detail}`)
  say(`${fault.id}: start with the fault`)
  let started: Finished
  let readings: Recorded
  let exercise: string | undefined
  try {
    started = await (fault.start?.(home) ?? delorun(home, ['start'], { timeoutMs: 300_000 }))
    // An exercise that fails is itself a reading; the rest of the trial still runs.
    exercise = await fault.exercise?.(home).catch((error: unknown) => `exercise threw: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
    readings = await recorded(home)
  } finally {
    await stopHome(home)
  }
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
    afterStart,
    undone,
    after,
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2)
  const workAt = args.indexOf('--work')
  const work = workAt === -1 ? undefined : args[workAt + 1]
  const rest = args.filter((_, index) => index !== workAt && index !== workAt + 1)
  const [id, step = 'trial'] = rest
  const fault = FAULTS.find(candidate => candidate.id === id)
  if (work === undefined || fault === undefined || !['trial', 'plant', 'check', 'undo'].includes(step)) {
    console.error(`usage: run.ts --work <dir> <${FAULTS.map(each => each.id).join('|')}> [trial|plant|check|undo]`)
    process.exitCode = 2
  } else {
    const home = openHome(resolve(work))
    if (step === 'plant') await fault.plant(home)
    else if (step === 'undo') await fault.undo(home)
    else if (step === 'check') console.log(JSON.stringify(await fault.check(home)))
    else {
      const result = await trial(home, fault, line => console.log(line))
      mkdirSync(join(home.work, 'results'), { recursive: true })
      writeFileSync(join(home.work, 'results', `${fault.id}.json`), `${JSON.stringify(result, undefined, 2)}\n`)
      console.log(JSON.stringify(result, undefined, 2))
    }
  }
}
