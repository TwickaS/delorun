/**
 * The journey's containers and networks, and the ones a stopped run left behind.
 *
 * The journey (`delorun/apps/release/tests/journey/machine.ts`) labels every container and network it makes with
 * {@link JOURNEY_LABEL}, whose value is the run's id, and with {@link JOURNEY_OWNER_LABEL}, whose value names the process
 * that made them: its pid and its start time, so that a pid the system has since given to another process does not
 * count as the owner. The journey removes them itself when it ends or is stopped; a process killed outright cannot, so
 * a merge-tier run that plans the journey first removes every set whose owner is gone ({@link sweepJourneyOrphans}).
 * A set made by older code carries no owner label and is removed only once it is older than any run lasts
 * ({@link UNOWNED_AGE_MS}). A set whose owner is alive is never touched.
 */
import { readFileSync } from 'node:fs'

/** The label every container and network of a journey run carries; its value is the run's id. */
export const JOURNEY_LABEL = 'run.delo.journey'

/** The label that names the process that made a journey container or network: `<pid>:<start time>`. */
export const JOURNEY_OWNER_LABEL = 'run.delo.journey.owner'

/** How old a set without an owner label must be before it is removed: twice the merge tier's 180-minute job. */
export const UNOWNED_AGE_MS = 6 * 60 * 60 * 1000

/**
 * A process's start time in clock ticks since boot, field 22 of `/proc/<pid>/stat`.
 * @param pid - the process.
 * @param read - reads a file; the system's by default.
 * @returns the start time, or undefined where the process or `/proc` is absent.
 */
export function processStart(pid: number, read: (path: string) => string = path => readFileSync(path, 'utf8')): string | undefined {
  try {
    const stat = read(`/proc/${String(pid)}/stat`)
    // The command name, field 2, sits in parentheses and may hold spaces; fields from 3 on follow the last `)`.
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]
  } catch {
    return undefined
  }
}

/**
 * The owner label's value for a process.
 * @param pid - the process; this one by default.
 * @param start - its start time, from {@link processStart} by default.
 * @returns `<pid>:<start time>`, the start time empty where it cannot be read.
 */
export function journeyOwner(pid: number = process.pid, start: string | undefined = processStart(pid)): string {
  return `${String(pid)}:${start ?? ''}`
}

/** How a sweep tells whether a process is alive and when it started. */
export interface ProcessProbe {
  /**
   * Whether a process with this pid exists.
   * @param pid - the pid.
   */
  readonly alive: (pid: number) => boolean
  /**
   * The process's start time, as {@link processStart} gives it.
   * @param pid - the pid.
   */
  readonly start: (pid: number) => string | undefined
}

/** This system's processes. */
export const SYSTEM_PROCESSES: ProcessProbe = {
  alive: (pid) => {
    try {
      process.kill(pid, 0)
      return true
    } catch (error) {
      // EPERM: the process exists but belongs to another user.
      return error instanceof Error && 'code' in error && error.code === 'EPERM'
    }
  },
  start: pid => processStart(pid),
}

/**
 * Whether the process an owner label names is still the one that made the set: its pid is alive and, where both start
 * times are known, it started when the label says.
 * @param owner - the label's value.
 * @param probe - the system's processes.
 * @returns false for a dead or reused pid, and for a value that names no pid.
 */
export function ownerAlive(owner: string, probe: ProcessProbe): boolean {
  const [pidText = '', start = ''] = owner.split(':')
  const pid = Number(pidText)
  if (!/^\d+$/u.test(pidText) || pid <= 0 || !probe.alive(pid)) return false
  const now = probe.start(pid)
  return start === '' || now === undefined || now === start
}

/** One journey container or network, as a listing gives it. */
export interface JourneyObject {
  readonly kind: 'container' | 'network'
  readonly id: string
  /** The run's id, the value of {@link JOURNEY_LABEL}. */
  readonly run: string
  /** The value of {@link JOURNEY_OWNER_LABEL}, or undefined when it has none. */
  readonly owner: string | undefined
  /** When it was created, in milliseconds since the epoch, or NaN when the listing's time cannot be read. */
  readonly createdMs: number
}

/**
 * The runs whose containers and networks are orphaned: a run whose objects name an owner that is not alive, or, where
 * none names an owner, whose newest object is older than {@link UNOWNED_AGE_MS}. A run with any live owner is kept, as is
 * an unowned run whose age cannot be read.
 * @param objects - every journey container and network.
 * @param alive - whether an owner label's process is alive ({@link ownerAlive}).
 * @param now - the time, in milliseconds since the epoch.
 * @returns the runs' ids, sorted.
 */
export function orphanedRuns(objects: readonly JourneyObject[], alive: (owner: string) => boolean, now: number): string[] {
  const runs = new Map<string, JourneyObject[]>()
  for (const object of objects) runs.set(object.run, [...runs.get(object.run) ?? [], object])
  const orphaned: string[] = []
  for (const [run, members] of runs) {
    const owners = [...new Set(members.flatMap(member => member.owner === undefined ? [] : [member.owner]))]
    if (owners.length > 0) {
      if (!owners.some(alive)) orphaned.push(run)
      continue
    }
    const newest = Math.max(...members.map(member => member.createdMs))
    if (Number.isFinite(newest) && now - newest > UNOWNED_AGE_MS) orphaned.push(run)
  }
  return orphaned.sort()
}

/**
 * A time as `docker ps` and `docker network ls` print it, such as `2026-11-30 21:02:03 +0000 UTC`.
 * @param text - the printed time.
 * @returns milliseconds since the epoch, or NaN.
 */
export function dockerTime(text: string): number {
  const match = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})(?:\.\d+)? ([+-]\d{2})(\d{2})/u.exec(text.trim())
  return match === null ? Number.NaN : Date.parse(`${match[1] ?? ''}T${match[2] ?? ''}${match[3] ?? ''}:${match[4] ?? ''}`)
}

/**
 * Parse a listing whose lines are `<id> TAB <run> TAB <owner> TAB <created>`.
 * @param kind - what the listing lists.
 * @param output - the listing.
 * @returns the objects.
 */
function listed(kind: JourneyObject['kind'], output: string): JourneyObject[] {
  return output.split('\n').filter(line => line.trim() !== '').map((line) => {
    const [id = '', run = '', owner = '', created = ''] = line.split('\t')
    return { kind, id, run, owner: owner === '' || owner === '<no value>' ? undefined : owner, createdMs: dockerTime(created) }
  })
}

/** What a sweep removed. */
export interface Sweep {
  readonly runs: readonly string[]
  readonly containers: number
  readonly networks: number
}

/**
 * Remove the containers and networks of every orphaned journey run ({@link orphanedRuns}).
 * @param docker - runs the Docker command line with these arguments and returns its standard output; throws on failure.
 * @param probe - the system's processes.
 * @param now - the time, in milliseconds since the epoch.
 * @returns what it removed.
 */
export function sweepJourneyOrphans(docker: (args: readonly string[]) => string, probe: ProcessProbe = SYSTEM_PROCESSES, now: number = Date.now()): Sweep {
  const format = `{{.ID}}\t{{.Label "${JOURNEY_LABEL}"}}\t{{.Label "${JOURNEY_OWNER_LABEL}"}}\t{{.CreatedAt}}`
  const objects = [
    ...listed('container', docker(['ps', '--all', '--filter', `label=${JOURNEY_LABEL}`, '--format', format])),
    ...listed('network', docker(['network', 'ls', '--filter', `label=${JOURNEY_LABEL}`, '--format', format])),
  ]
  const runs = orphanedRuns(objects, owner => ownerAlive(owner, probe), now)
  const doomed = objects.filter(object => runs.includes(object.run))
  const containers = doomed.filter(object => object.kind === 'container').map(object => object.id)
  const networks = doomed.filter(object => object.kind === 'network').map(object => object.id)
  // Containers first: a network with a container attached cannot be removed.
  if (containers.length > 0) docker(['rm', '--force', '--volumes', ...containers])
  if (networks.length > 0) docker(['network', 'rm', ...networks])
  return { runs, containers: containers.length, networks: networks.length }
}

/**
 * Before a run that plans the journey, remove what stopped journey runs left behind, and say what was removed. A sweep
 * that fails, as where no Docker engine answers, is reported and does not stop the run: the journey then reports the
 * engine itself.
 * @param docker - runs the Docker command line, as for {@link sweepJourneyOrphans}.
 * @param print - writes one line.
 * @param probe - the system's processes.
 * @param now - the time, in milliseconds since the epoch.
 */
export function sweepBeforeJourney(docker: (args: readonly string[]) => string, print: (line: string) => void, probe: ProcessProbe = SYSTEM_PROCESSES, now: number = Date.now()): void {
  let sweep: Sweep
  try {
    sweep = sweepJourneyOrphans(docker, probe, now)
  } catch (error) {
    print(`delorun checks: the journey containers of stopped runs were not swept: ${error instanceof Error ? error.message.split('\n')[0] ?? '' : String(error)}`)
    return
  }
  if (sweep.runs.length > 0) print(`delorun checks: removed what ${String(sweep.runs.length)} stopped journey run(s) left: ${String(sweep.containers)} container(s), ${String(sweep.networks)} network(s) (${sweep.runs.join(', ')})`)
}
