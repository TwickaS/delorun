/**
 * The sweep of journey containers and networks that stopped runs left behind (#296): only a set whose owner is gone,
 * never a live run's. No Docker: the listings and removals go through a stand-in.
 */
import { describe, expect, it } from 'vitest'
import {
  dockerTime, JOURNEY_LABEL, JOURNEY_OWNER_LABEL, journeyOwner, orphanedRuns, ownerAlive, processStart, SYSTEM_PROCESSES, sweepBeforeJourney,
  sweepJourneyOrphans, UNOWNED_AGE_MS, type JourneyObject, type ProcessProbe,
} from '../src/checks/journey-orphans.ts'

const NOW = Date.parse('2026-12-01T00:00:00Z')

/** Pid 100 started at tick 5000 and is alive; pid 200 is alive but started at 9000; every other pid is gone. */
const PROBE: ProcessProbe = {
  alive: pid => pid === 100 || pid === 200,
  start: pid => pid === 100 ? '5000' : pid === 200 ? '9000' : undefined,
}

function object(kind: JourneyObject['kind'], id: string, run: string, owner: string | undefined, createdMs = NOW - 60_000): JourneyObject {
  return { kind, id, run, owner, createdMs }
}

describe('a journey set\'s owner', () => {
  it('reads a process\'s start time from field 22 of its stat line, past a command name holding spaces and parentheses', () => {
    const fields = Array.from({ length: 50 }, (_, index) => String(index + 3))
    expect(processStart(7, () => `7 (a (b) c) ${fields.join(' ')}`)).toBe('22')
    expect(processStart(7, () => { throw new Error('ENOENT') })).toBeUndefined()
  })

  it('names this process by its pid and start time, which the system reads as alive', () => {
    const owner = journeyOwner()
    expect(owner).toBe(`${String(process.pid)}:${processStart(process.pid) ?? ''}`)
    expect(ownerAlive(owner, SYSTEM_PROCESSES)).toBe(true)
  })

  it('is alive only while its pid lives and started when the label says', () => {
    expect(ownerAlive('100:5000', PROBE)).toBe(true)
    // The pid is alive, but the system gave it to another process since.
    expect(ownerAlive('200:5000', PROBE)).toBe(false)
    expect(ownerAlive('300:5000', PROBE)).toBe(false)
    // A label without a start time trusts the pid alone.
    expect(ownerAlive('100:', PROBE)).toBe(true)
    for (const malformed of ['', ':5000', 'x:1', '0:1', '-1:1']) expect(ownerAlive(malformed, PROBE)).toBe(false)
  })
})

describe('the orphaned journey runs', () => {
  const alive = (owner: string): boolean => ownerAlive(owner, PROBE)

  it('are the runs whose owner is gone or reused, never a run whose owner lives', () => {
    const objects = [
      object('container', 'c1', 'live', '100:5000'), object('network', 'n1', 'live', '100:5000'),
      object('container', 'c2', 'dead', '300:1'), object('network', 'n2', 'dead', '300:1'),
      object('container', 'c3', 'reused', '200:5000'),
    ]
    expect(orphanedRuns(objects, alive, NOW)).toEqual(['dead', 'reused'])
  })

  it('keep a run any of whose objects names a live owner', () => {
    expect(orphanedRuns([object('container', 'c1', 'mixed', '300:1'), object('container', 'c2', 'mixed', '100:5000')], alive, NOW)).toEqual([])
  })

  it('take a run without an owner label, made by older code, only once its newest object is older than any run lasts', () => {
    const objects = [
      object('container', 'c1', 'old', undefined, NOW - UNOWNED_AGE_MS - 1), object('network', 'n1', 'old', undefined, NOW - UNOWNED_AGE_MS - 1),
      object('container', 'c2', 'young', undefined, NOW - UNOWNED_AGE_MS - 1), object('network', 'n2', 'young', undefined, NOW - 1000),
      object('container', 'c3', 'unread', undefined, Number.NaN),
    ]
    expect(orphanedRuns(objects, alive, NOW)).toEqual(['old'])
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
      [`c-live\tlive\t100:5000\t${at}`, `c-dead\tdead\t300:1\t${at}`, `c-dead2\tdead\t300:1\t${at}`, `c-young\tyoung\t<no value>\t${at}`],
      [`n-live\tlive\t100:5000\t${at}`, `n-dead\tdead\t300:1\t${at}`],
    )
    expect(sweepJourneyOrphans(docker.run, PROBE, NOW)).toEqual({ runs: ['dead'], containers: 2, networks: 1 })
    expect(docker.ran[0]?.slice(0, 4)).toEqual(['ps', '--all', '--filter', `label=${JOURNEY_LABEL}`])
    expect(docker.ran[0]?.[5]).toContain(`{{.Label "${JOURNEY_OWNER_LABEL}"}}`)
    expect(docker.ran[1]?.slice(0, 4)).toEqual(['network', 'ls', '--filter', `label=${JOURNEY_LABEL}`])
    expect(docker.ran.slice(2)).toEqual([['rm', '--force', '--volumes', 'c-dead', 'c-dead2'], ['network', 'rm', 'n-dead']])
  })

  it('removes nothing while every run\'s owner lives', () => {
    const docker = fakeDocker([`c-live\tlive\t100:5000\t${at}`], [`n-live\tlive\t100:5000\t${at}`])
    expect(sweepJourneyOrphans(docker.run, PROBE, NOW)).toEqual({ runs: [], containers: 0, networks: 0 })
    expect(docker.ran).toHaveLength(2)
  })

  it('says what it removed, says nothing when nothing was left, and reports a Docker that fails without stopping the run', () => {
    const lines: string[] = []
    sweepBeforeJourney(fakeDocker([`c\tdead\t300:1\t${at}`], [`n\tdead\t300:1\t${at}`]).run, (line) => { lines.push(line) }, PROBE, NOW)
    expect(lines).toEqual(['delorun checks: removed what 1 stopped journey run(s) left: 1 container(s), 1 network(s) (dead)'])
    sweepBeforeJourney(fakeDocker([], []).run, (line) => { lines.push(line) }, PROBE, NOW)
    expect(lines).toHaveLength(1)
    sweepBeforeJourney(() => { throw new Error('spawnSync docker ENOENT\nmore') }, (line) => { lines.push(line) }, PROBE, NOW)
    expect(lines[1]).toBe('delorun checks: the journey containers of stopped runs were not swept: spawnSync docker ENOENT')
  })
})
