import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { assertIsolated, IsolationRefusal, isolatedCommand, nonLoopbackInterfaces } from '../src/harness/isolation.ts'
import { clonesFiles, fileSystemType, ioPressure, loadAverages, machineFacts } from '../src/harness/machine.ts'

const made: string[] = []
afterEach(() => {
  for (const path of made.splice(0)) rmSync(path, { recursive: true, force: true })
})

describe('the isolated network', () => {
  const lo = { address: '127.0.0.1', netmask: 'ff00::', family: 'IPv4' as const, mac: '00:00:00:00:00:00', internal: true, cidr: '127.0.0.1/8' }
  const eth = { ...lo, address: '192.0.2.2', internal: false, cidr: '192.0.2.2/24' }

  it('runs the command in a new network namespace that brings up loopback and maps the person back', () => {
    expect(isolatedCommand('/usr/bin/node', ['run.ts', '--x'], { uid: 1000, gid: 1001 })).toEqual({
      command: 'unshare',
      args: ['--user', '--map-root-user', '--net', 'sh', '-c', 'ip link set lo up && exec unshare --user --map-user=1000 --map-group=1001 "$@"', 'sh', '/usr/bin/node', 'run.ts', '--x'],
    })
  })

  it('refuses to measure outside the re-run', () => {
    expect(() => { assertIsolated({}, { lo: [lo] }) }).toThrow(IsolationRefusal)
  })

  it('refuses to measure where an interface other than loopback is up', () => {
    expect(nonLoopbackInterfaces({ lo: [lo], eth0: [eth], down: undefined })).toEqual(['eth0'])
    expect(() => { assertIsolated({ DELORUN_ISOLATED_NETNS: '1' }, { lo: [lo], eth0: [eth] }) }).toThrow('other than loopback (eth0)')
  })

  it('accepts a run inside the namespace with loopback only', () => {
    expect(() => { assertIsolated({ DELORUN_ISOLATED_NETNS: '1' }, { lo: [lo] }) }).not.toThrow()
  })
})

describe('machine facts', () => {
  it('records the file system and whether it clones, and nothing that names the machine', () => {
    const directory = mkdtempSync(join(tmpdir(), 'delorun-shake-spec-'))
    made.push(directory)
    const facts = machineFacts(directory)
    expect(Object.keys(facts).sort()).toEqual(['arch', 'clone', 'cpuModel', 'cpus', 'fileSystem', 'kernel', 'memoryGiB', 'node', 'platform'])
    expect(facts.fileSystem).toBe(fileSystemType(directory))
    expect(facts.clone).toBe(clonesFiles(directory))
    expect(fileSystemType(join(directory, 'absent'))).toBe('unknown')
    expect(loadAverages()).toHaveLength(3)
  })

  it('reads the storage pressure of the last ten seconds, and nothing where the kernel reports none', () => {
    expect(ioPressure('some avg10=75.23 avg60=69.39 avg300=71.27 total=1\nfull avg10=69.41 avg60=63.31 avg300=63.72 total=1\n')).toBe(75.23)
    expect(ioPressure('some avg10=0 avg60=0.00 avg300=0.00 total=0\n')).toBe(0)
    expect(ioPressure('nothing here')).toBeUndefined()
    const live = ioPressure()
    expect(live === undefined || live >= 0).toBe(true)
  })
})
