/**
 * The sweep of journey containers and networks that stopped runs left behind (#296): only a set whose owner is gone,
 * never a live run's. No Docker: the listings and removals go through a stand-in.
 */
import { describe, expect, it } from 'vitest'
import {
  dockerTime, JOURNEY_LABEL, JOURNEY_OWNER_LABEL, journeyOwner, orphanedRuns, ownerState, pidSpace, processStart, processStat, SYSTEM_PROCESSES,
  sweepBeforeJourney, sweepJourneyOrphans, UNOWNED_AGE_MS, type JourneyObject, type ProcessProbe,
} from '../src/checks/journey-orphans.ts'

const NOW = Date.parse('2026-12-01T00:00:00Z')
const NS = '4026531836'
const BOOT = '3f1c2d4e-0000-4000-8000-000000000001'

/**
 * An owner label in the sweep's own pid space.
 * @param pid - the pid.
 * @param start - its start time.
 * @returns the label's value.
 */
function here(pid: number, start: string): string {
  return `${String(pid)}:${start}:${NS}:${BOOT}`
}

/**
 * In the pid space NS since BOOT: pid 100 started at tick 5000 and runs; pid 200 runs but started at 9000; pid 400 is a
 * zombie; every other pid is gone.
 */
const PROBE: ProcessProbe = {
  alive: pid => [100, 200, 400].includes(pid),
  stat: pid => pid === 100 ? { state: 'R', start: '5000' } : pid === 200 ? { state: 'S', start: '9000' } : pid === 400 ? { state: 'Z', start: '7000' } : undefined,
  space: { namespace: NS, boot: BOOT },
}

function object(kind: JourneyObject['kind'], id: string, run: string, owner: string | undefined, createdMs = NOW - 60_000): JourneyObject {
  return { kind, id, run, owner, createdMs }
}

describe('a journey set\'s owner', () => {
  it('reads a process\'s state and start time from fields 3 and 22 of its stat line, past a command name holding spaces and parentheses', () => {
    const fields = Array.from({ length: 50 }, (_, index) => String(index + 3))
    fields[0] = 'Z'
    expect(processStat(7, () => `7 (a (b) c) ${fields.join(' ')}`)).toEqual({ state: 'Z', start: '22' })
    expect(processStart(7, () => `7 (a (b) c) ${fields.join(' ')}`)).toBe('22')
    expect(processStat(7, () => { throw new Error('ENOENT') })).toBeUndefined()
  })

  it('reads the pid namespace\'s inode and the boot id, either undefined where it cannot be read', () => {
    expect(pidSpace(() => `pid:[${NS}]`, () => `${BOOT}\n`)).toEqual({ namespace: NS, boot: BOOT })
    expect(pidSpace(() => { throw new Error('EACCES') }, () => { throw new Error('ENOENT') })).toEqual({ namespace: undefined, boot: undefined })
    expect(pidSpace(() => 'something else', () => '')).toEqual({ namespace: undefined, boot: undefined })
  })

  it('names this process by its pid, start time, pid namespace and boot, which the system reads as alive', () => {
    const owner = journeyOwner()
    const space = pidSpace()
    expect(owner).toBe(`${String(process.pid)}:${processStart(process.pid) ?? ''}:${space.namespace ?? ''}:${space.boot ?? ''}`)
    expect(space.namespace).toMatch(/^\d+$/u)
    expect(ownerState(owner, SYSTEM_PROCESSES)).toBe('alive')
  })

  it('is alive only while its pid lives, is not a zombie, and started when the label says', () => {
    expect(ownerState(here(100, '5000'), PROBE)).toBe('alive')
    // The pid is alive, but the system gave it to another process since.
    expect(ownerState(here(200, '5000'), PROBE)).toBe('dead')
    expect(ownerState(here(300, '5000'), PROBE)).toBe('dead')
    // Ended and not yet reaped: `kill(pid, 0)` still answers.
    expect(ownerState(here(400, '7000'), PROBE)).toBe('dead')
    // A label without a start time trusts the pid alone.
    expect(ownerState(here(100, ''), PROBE)).toBe('alive')
  })

  it('is unknown where its pid means nothing to the sweep: another pid namespace or boot, or one that cannot be read', () => {
    // A live run in a container or `unshare --pid` that shares the engine: pid 300 is gone here, not there.
    expect(ownerState(`300:5000:4026532999:${BOOT}`, PROBE)).toBe('unknown')
    expect(ownerState(`300:5000:${NS}:another-boot`, PROBE)).toBe('unknown')
    expect(ownerState('300:5000', PROBE)).toBe('unknown')
    expect(ownerState(`300:5000::${BOOT}`, PROBE)).toBe('unknown')
    expect(ownerState(here(300, '5000'), { ...PROBE, space: { namespace: undefined, boot: BOOT } })).toBe('unknown')
    for (const malformed of ['', `:5000:${NS}:${BOOT}`, `x:1:${NS}:${BOOT}`, `0:1:${NS}:${BOOT}`, `-1:1:${NS}:${BOOT}`]) expect(ownerState(malformed, PROBE)).toBe('unknown')
  })
})

describe('the orphaned journey runs', () => {
  const state = (owner: string): 'alive' | 'dead' | 'unknown' => ownerState(owner, PROBE)

  it('are the runs whose owner is gone or reused, never a run whose owner lives', () => {
    const objects = [
      object('container', 'c1', 'live', here(100, '5000')), object('network', 'n1', 'live', here(100, '5000')),
      object('container', 'c2', 'dead', here(300, '1')), object('network', 'n2', 'dead', here(300, '1')),
      object('container', 'c3', 'reused', here(200, '5000')),
    ]
    expect(orphanedRuns(objects, state, NOW)).toEqual(['dead', 'reused'])
  })

  it('keep a run any of whose objects names a live owner', () => {
    expect(orphanedRuns([object('container', 'c1', 'mixed', here(300, '1')), object('container', 'c2', 'mixed', here(100, '5000'))], state, NOW)).toEqual([])
  })

  it('judge a run whose owner is in another pid namespace or boot by its age alone, so a live run there is kept', () => {
    const other = '300:5000:4026532999:' + BOOT
    const objects = [
      object('container', 'c1', 'elsewhere', other), object('network', 'n1', 'elsewhere', other),
      object('container', 'c2', 'elsewhere-old', other, NOW - UNOWNED_AGE_MS - 1),
      // One dead owner here and one unknown: not every owner is known dead, so the age decides.
      object('container', 'c3', 'half', here(300, '1')), object('container', 'c4', 'half', other),
    ]
    expect(orphanedRuns(objects, state, NOW)).toEqual(['elsewhere-old'])
  })

  it('take a run without an owner label, made by older code, only once its newest object is older than any run lasts', () => {
    const objects = [
      object('container', 'c1', 'old', undefined, NOW - UNOWNED_AGE_MS - 1), object('network', 'n1', 'old', undefined, NOW - UNOWNED_AGE_MS - 1),
      object('container', 'c2', 'young', undefined, NOW - UNOWNED_AGE_MS - 1), object('network', 'n2', 'young', undefined, NOW - 1000),
      object('container', 'c3', 'unread', undefined, Number.NaN),
    ]
    expect(orphanedRuns(objects, state, NOW)).toEqual(['old'])
    expect(UNOWNED_AGE_MS).toBeGreaterThan(180 * 60 * 1000)
  })

  it('read Docker\'s creation times, with and without fractions of a second', () => {
    expect(dockerTime('2026-11-30 21:02:03 +0000 UTC')).toBe(Date.parse('2026-11-30T21:02:03Z'))
    expect(dockerTime('2026-11-30 21:02:03.123456789 +0100 CET')).toBe(Date.parse('2026-11-30T20:02:03Z'))
    expect(dockerTime('yesterday')).toBeNaN()
  })
})

/**
 * A Docker stand-in with these listings, which records every command.
 * @param containers - the container listing's lines.
 * @param networks - the network listing's lines.
 * @returns the command line runner and the commands it ran.
 */
function fakeDocker(containers: readonly string[], networks: readonly string[]): { run: (args: readonly string[]) => string, ran: string[][] } {
  const ran: string[][] = []
  return {
    ran,
    run: (args) => {
      ran.push([...args])
      if (args[0] === 'ps') return containers.join('\n')
      if (args[0] === 'network' && args[1] === 'ls') return networks.join('\n')
      return ''
    },
  }
}

describe('the sweep before a journey', () => {
  const at = '2026-11-30 23:00:00 +0000 UTC'

  it('lists by the journey label and removes only the orphaned runs\' containers, then their networks', () => {
    const docker = fakeDocker(
      [`c-live\tlive\t${here(100, '5000')}\t${at}`, `c-dead\tdead\t${here(300, '1')}\t${at}`, `c-dead2\tdead\t${here(300, '1')}\t${at}`, `c-young\tyoung\t<no value>\t${at}`],
      [`n-live\tlive\t${here(100, '5000')}\t${at}`, `n-dead\tdead\t${here(300, '1')}\t${at}`],
    )
    expect(sweepJourneyOrphans(docker.run, PROBE, NOW)).toEqual({ runs: ['dead'], containers: 2, networks: 1 })
    expect(docker.ran[0]?.slice(0, 4)).toEqual(['ps', '--all', '--filter', `label=${JOURNEY_LABEL}`])
    expect(docker.ran[0]?.[5]).toContain(`{{.Label "${JOURNEY_OWNER_LABEL}"}}`)
    expect(docker.ran[1]?.slice(0, 4)).toEqual(['network', 'ls', '--filter', `label=${JOURNEY_LABEL}`])
    expect(docker.ran.slice(2)).toEqual([['rm', '--force', '--volumes', 'c-dead', 'c-dead2'], ['network', 'rm', 'n-dead']])
  })

  it('removes the whole set of a journey killed by SIGKILL or out of memory, where no teardown ran', () => {
    // The killed run's gateway, person, second and network are all still listed; its owner pid is gone.
    const docker = fakeDocker(
      [`gw\tkilled\t${here(300, '1')}\t${at}`, `person\tkilled\t${here(300, '1')}\t${at}`, `second\tkilled\t${here(300, '1')}\t${at}`],
      [`net\tkilled\t${here(300, '1')}\t${at}`],
    )
    expect(sweepJourneyOrphans(docker.run, PROBE, NOW)).toEqual({ runs: ['killed'], containers: 3, networks: 1 })
    expect(docker.ran.slice(2)).toEqual([['rm', '--force', '--volumes', 'gw', 'person', 'second'], ['network', 'rm', 'net']])
  })

  it('still removes the networks when `docker rm` fails, then reports the failure', () => {
    const docker = fakeDocker([`c\tdead\t${here(300, '1')}\t${at}`], [`n\tdead\t${here(300, '1')}\t${at}`])
    const run = (args: readonly string[]): string => {
      const output = docker.run(args)
      if (args[0] === 'rm') throw new Error('Error response from daemon: No such container: c')
      return output
    }
    expect(() => sweepJourneyOrphans(run, PROBE, NOW)).toThrow('No such container: c')
    expect(docker.ran.slice(2)).toEqual([['rm', '--force', '--volumes', 'c'], ['network', 'rm', 'n']])
  })

  it('removes nothing while every run\'s owner lives', () => {
    const docker = fakeDocker([`c-live\tlive\t${here(100, '5000')}\t${at}`], [`n-live\tlive\t${here(100, '5000')}\t${at}`])
    expect(sweepJourneyOrphans(docker.run, PROBE, NOW)).toEqual({ runs: [], containers: 0, networks: 0 })
    expect(docker.ran).toHaveLength(2)
  })

  it('says what it removed, says nothing when nothing was left, and reports a Docker that fails without stopping the run', () => {
    const lines: string[] = []
    sweepBeforeJourney(fakeDocker([`c\tdead\t${here(300, '1')}\t${at}`], [`n\tdead\t${here(300, '1')}\t${at}`]).run, (line) => { lines.push(line) }, PROBE, NOW)
    expect(lines).toEqual(['delorun checks: removed what 1 stopped journey run(s) left: 1 container(s), 1 network(s) (dead)'])
    sweepBeforeJourney(fakeDocker([], []).run, (line) => { lines.push(line) }, PROBE, NOW)
    expect(lines).toHaveLength(1)
    sweepBeforeJourney(() => { throw new Error('spawnSync docker ENOENT\nmore') }, (line) => { lines.push(line) }, PROBE, NOW)
    expect(lines[1]).toBe('delorun checks: the journey containers of stopped runs were not swept: spawnSync docker ENOENT')
  })
})
