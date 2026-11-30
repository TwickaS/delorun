/**
 * Print the trials' results in short: `tsx delorun/apps/release/scripts/breakages/summary.ts --work <dir> [<fault>...]`.
 * For each fault, the start with the fault (exit code, time, health), the start's last lines, the safe-mode start, what
 * the exercise saw, the doctor's failed and warning lines, and whether the fault was still there afterwards. Lines every
 * trial shares are left out: the throwaway release's unchecked release log and the computer's Docker engine.
 *
 * @module breakages/summary
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { Trial } from './run.ts'

/** Lines every trial prints that say nothing about its fault. */
const NOISE = /has not been checked against the release log|^! docker:|^! release-log:/u

function lines(text: string): string[] {
  return text.split('\n').filter(line => line.trim() !== '' && !NOISE.test(line))
}

function indent(text: string, prefix = '      '): string {
  return lines(text).map(line => `${prefix}${line}`).join('\n')
}

/**
 * The summary of one trial.
 * @param trial - the trial's result.
 * @returns the lines.
 */
export function summarise(trial: Trial): string {
  const doctor = lines(trial.recorded.doctor).filter(line => /^[✗!]/u.test(line) || /passed ·/u.test(line))
  return [
    `## ${trial.fault}: ${trial.summary}`,
    `  start with the fault: exit ${String(trial.start.status)} in ${String(trial.start.milliseconds)} ms; health ${trial.recorded.health}; safe-mode marker ${String(trial.recorded.safeMode)}`,
    '  last lines of the start:',
    indent(trial.start.tail.split('\n').slice(-6).join('\n')),
    ...trial.exercise === undefined ? [] : ['  exercise:', indent(trial.exercise)],
    ...trial.safeMode === undefined ? [] : [
      `  safe mode: enter ${trial.safeMode.enter.split('\n')[0]!}; start ${trial.safeMode.start}; health ${trial.safeMode.health}`,
      ...trial.safeMode.exercise === undefined ? [] : ['  exercise in safe mode:', indent(trial.safeMode.exercise)],
    ],
    '  doctor:',
    indent(doctor.join('\n')),
    `  changes list: ${lines(trial.recorded.changes).slice(0, 4).join(' / ')}`,
    `  fault still there after the start: ${String(trial.afterStart.present)} (${trial.afterStart.detail})`,
    `  undone: ${String(!trial.undone.present)}; clean start after: ${trial.after.start}, health ${trial.after.health}`,
  ].join('\n')
}

const args = process.argv.slice(2)
const workAt = args.indexOf('--work')
if (workAt === -1 || args[workAt + 1] === undefined) {
  console.error('usage: summary.ts --work <dir> [<fault>...]')
  process.exitCode = 2
} else {
  const results = join(resolve(args[workAt + 1]!), 'results')
  const named = args.filter((_, index) => index !== workAt && index !== workAt + 1)
  const files = named.length > 0 ? named.map(id => `${id}.json`) : existsSync(results) ? readdirSync(results).filter(name => name.endsWith('.json')).sort() : []
  for (const file of files) console.log(`${summarise(JSON.parse(readFileSync(join(results, file), 'utf8')) as Trial)}\n`)
}
