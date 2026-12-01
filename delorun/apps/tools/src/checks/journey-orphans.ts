/**
 * The journey's containers and networks, and the ones a stopped run left behind.
 *
 * The journey (`delorun/apps/release/tests/journey/machine.ts`) labels every container and network it makes with
 * {@link JOURNEY_LABEL}, whose value is the run's id, and with {@link JOURNEY_OWNER_LABEL}, whose value names the process
 * that made them: its pid and its start time, so that a pid the system has since given to another process does not
 * count as the owner. The journey removes them itself when it ends or is stopped by SIGTERM, SIGINT or SIGHUP. A process
 * killed by SIGKILL, or by the kernel or a memory scope running out of memory, runs no handler and leaves its set; the
 * sweep is what covers those: a run that plans the journey first removes every set whose owner is gone
 * ({@link sweepJourneyOrphans}).
 * A set made by older code carries no owner label and is removed only once it is older than any run lasts
 * ({@link UNOWNED_AGE_MS}). A set whose owner is alive is never touched.
 */
import { readFileSync, readlinkSync } from 'node:fs'

/** The label every container and network of a journey run carries; its value is the run's id. */
export const JOURNEY_LABEL = 'run.delo.journey'

/**
 * The label that names the process that made a journey container or network:
 * `<pid>:<start time>:<pid namespace>:<boot id>`. A pid means something only in its pid namespace and since its boot, so a
 * sweep judges it only where both match its own ({@link ownerState}).
 */
export const JOURNEY_OWNER_LABEL = 'run.delo.journey.owner'

/** How old a set without a judgeable owner must be before it is removed: twice the merge tier's 180-minute job. */
export const UNOWNED_AGE_MS = 6 * 60 * 60 * 1000

/** A process as `/proc/<pid>/stat` describes it: its state letter (field 3) and its start time in ticks since boot (field 22). */
export interface ProcessStat {
  readonly state: string
  readonly start: string
}

/**
 * Read a process's state and start time.
 * @param pid - the process.
 * @param read - reads a file; the system's by default.
 * @returns them, or undefined where the process or `/proc` is absent.
 */
export function processStat(pid: number, read: (path: string) => string = path => readFileSync(path, 'utf8')): ProcessStat | undefined {
  try {
    const stat = read(`/proc/${String(pid)}/stat`)
    // The command name, field 2, sits in parentheses and may hold spaces; fields from 3 on follow the last `)`.
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
    const [state, start] = [fields[0], fields[19]]
    return state === undefined || start === undefined ? undefined : { state, start }
  } catch {
    return undefined
  }
}

/**
 * A process's start time in clock ticks since boot, field 22 of `/proc/<pid>/stat`.
 * @param pid - the process.
 * @param read - reads a file; the system's by default.
 * @returns the start time, or undefined where the process or `/proc` is absent.
 */
export function processStart(pid: number, read?: (path: string) => string): string | undefined {
  return processStat(pid, read)?.start
}

/** Where pids mean what they say: a pid namespace and a boot. Either is undefined where it cannot be read. */
export interface PidSpace {
  readonly namespace: string | undefined
  readonly boot: string | undefined
}

/**
 * This process's pid space: the inode of `/proc/self/ns/pid` and the kernel's boot id.
 * @param link - reads a symbolic link; the system's by default.
 * @param read - reads a file; the system's by default.
 * @returns the pid space.
 */
export function pidSpace(link: (path: string) => string = readlinkSync, read: (path: string) => string = path => readFileSync(path, 'utf8')): PidSpace {
  const attempt = (get: () => string): string | undefined => {
    try {
      return get()
    } catch {
      return undefined
    }
  }
  // `pid:[4026531836]`: the inode alone, so that the label's fields stay split by colons.
  const namespace = attempt(() => /^pid:\[(\d+)\]$/u.exec(link('/proc/self/ns/pid'))?.[1] ?? '')
  const boot = attempt(() => read('/proc/sys/kernel/random/boot_id').trim())
  return { namespace: namespace === '' ? undefined : namespace, boot: boot === '' ? undefined : boot }
}

/**
 * The owner label's value for a process.
 * @param pid - the process; this one by default.
 * @param start - its start time, from {@link processStart} by default.
 * @param space - the pid space it runs in, {@link pidSpace} by default.
 * @returns `<pid>:<start time>:<pid namespace>:<boot id>`, a field empty where it cannot be read.
 */
export function journeyOwner(pid: number = process.pid, start: string | undefined = processStart(pid), space: PidSpace = pidSpace()): string {
  return [String(pid), start ?? '', space.namespace ?? '', space.boot ?? ''].join(':')
}

/** How a sweep judges an owner: whether a pid lives, its state and start time, and the sweep's own pid space. */
export interface ProcessProbe {
  /**
   * Whether a process with this pid exists.
   * @param pid - the pid.
   */
  readonly alive: (pid: number) => boolean
  /**
   * The process's state and start time, as {@link processStat} gives them.
   * @param pid - the pid.
   */
  readonly stat: (pid: number) => ProcessStat | undefined
  /** The pid space the sweep runs in. */
  readonly space: PidSpace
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
  stat: pid => processStat(pid),
  space: pidSpace(),
}

/**
 * What a sweep knows of an owner label's process:
 * - `unknown` where the label names no pid, or another pid namespace or boot than the sweep's, or either side's cannot
 *   be read: a pid there says nothing here;
 * - `dead` where the pid is gone, is a zombie (state `Z`: ended, not yet reaped), or now names a process that started at
 *   another time;
 * - `alive` otherwise, including where a start time cannot be read.
 * @param owner - the label's value.
 * @param probe - the system's processes.
 * @returns the owner's state.
 */
export function ownerState(owner: string, probe: ProcessProbe): 'alive' | 'dead' | 'unknown' {
  const [pidText = '', start = '', namespace = '', boot = ''] = owner.split(':')
  const pid = Number(pidText)
  if (!/^\d+$/u.test(pidText) || pid <= 0) return 'unknown'
  if (namespace === '' || boot === '' || namespace !== probe.space.namespace || boot !== probe.space.boot) return 'unknown'
  if (!probe.alive(pid)) return 'dead'
  const now = probe.stat(pid)
  if (now?.state === 'Z') return 'dead'
  return start === '' || now === undefined || now.start === start ? 'alive' : 'dead'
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
 * The runs whose containers and networks are orphaned. A run any of whose objects names a live owner is kept. A run whose
 * objects name owners that are all dead is orphaned. Any other run, whose owners are unknown ({@link ownerState}) or which
 * names none, as one made by older code, is orphaned only once its newest object is older than {@link UNOWNED_AGE_MS}; an
 * unknown age keeps it.
 * @param objects - every journey container and network.
 * @param state - an owner label's state ({@link ownerState}).
 * @param now - the time, in milliseconds since the epoch.
 * @returns the runs' ids, sorted.
 */
export function orphanedRuns(objects: readonly JourneyObject[], state: (owner: string) => 'alive' | 'dead' | 'unknown', now: number): string[] {
  const runs = new Map<string, JourneyObject[]>()
  for (const object of objects) runs.set(object.run, [...runs.get(object.run) ?? [], object])
  const orphaned: string[] = []
  for (const [run, members] of runs) {
    const states = [...new Set(members.flatMap(member => member.owner === undefined ? [] : [member.owner]))].map(state)
    if (states.includes('alive')) continue
    if (states.length > 0 && states.every(each => each === 'dead')) {
      orphaned.push(run)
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
  const runs = orphanedRuns(objects, owner => ownerState(owner, probe), now)
  const doomed = objects.filter(object => runs.includes(object.run))
  const containers = doomed.filter(object => object.kind === 'container').map(object => object.id)
  const networks = doomed.filter(object => object.kind === 'network').map(object => object.id)
  // Containers first: a network with a container attached cannot be removed. `docker rm` that fails on one id, gone since
  // the listing, has removed the others, so the networks are still tried; the first failure is then reported.
  let failure: unknown
  if (containers.length > 0) {
    try {
      docker(['rm', '--force', '--volumes', ...containers])
    } catch (error) {
      failure = error
    }
  }
  if (networks.length > 0) {
    try {
      docker(['network', 'rm', ...networks])
    } catch (error) {
      failure ??= error
    }
  }
  if (failure !== undefined) throw failure instanceof Error ? failure : new Error(String(failure))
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
