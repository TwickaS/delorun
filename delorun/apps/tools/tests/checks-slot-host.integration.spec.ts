/**
 * The slot budget on this machine, what a run asks of it, a plan fitted to its grant, what it gives back as its checks
 * end, the wrapper for ad-hoc commands, and the disk pressure the run reports.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { PassCache } from '../src/checks/cache.ts'
import { checksToRun, concurrencyWithin, diskHeavy, fitRun, fitToGrant, givingBack, MIN_RUN_SLOTS, runDemand, runShare, withoutIdleNeeds } from '../src/checks/demand.ts'
import { ioPressure, overloadOf, parsePressure, pressureOf, readPressure } from '../src/checks/machine.ts'
import type { Planned } from '../src/checks/plan.ts'
import { budgetWarning, diskRotational, diskRunsFor, machineBudget, nodeSlotHost, privateSlotPaths, processAlive, processIsThread, processStart, processStartedAt, slotPaths } from '../src/checks/slot-host.ts'
import { runPlan } from '../src/checks/run.ts'
import { GRANT_ENV, GRANT_WRAPPER_ENV, grantFromEnv, takeSlots, wrapperFromEnv, type SlotBudget, type SlotNeed } from '../src/checks/slots.ts'
import type { Unit } from '../src/checks/units.ts'
import { runGrant, type RunGrant } from '../src/run-checks.ts'
import { runInherited, withSlots, type WrapperHost } from '../src/with-slots.ts'

const GIB = 1024 ** 3
/** The incident's machine: 64 slots and 20.5 GiB, so a slot is worth 0.32 GiB. */
const budget: SlotBudget = { slots: 64, memoryBytes: Math.round(20.5 * GIB), diskRuns: 4 }
const temporary: string[] = []
afterEach(() => {
  for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const check = (id: string, extra: Partial<Planned> = {}): Planned => ({ id, group: id.split(':')[0] ?? id, title: id, cwd: '', command: ['x'], needs: [], tiers: ['changed'], cpus: 1, memoryBytes: GIB, budget: { memoryGiB: 1 }, reason: 'test', ...extra })


/** Processes as a run sees them when every wrapper it names still runs. */
const RUNNING = { alive: () => true, startOf: () => undefined }

describe('the machine\'s budget', () => {
  it('takes the CPUs and the disk\'s own count of disk-heavy places unless the environment names other counts, and refuses a count that is not one', () => {
    expect(machineBudget(22, 18 * GIB, {})).toEqual({ slots: 22, memoryBytes: 18 * GIB, diskRuns: 3 })
    expect(machineBudget(22, 18 * GIB, { DELORUN_CHECKS_SLOTS: '8', DELORUN_CHECKS_DISK_RUNS: '1' })).toEqual({ slots: 8, memoryBytes: 18 * GIB, diskRuns: 1 })
    expect(machineBudget(22, GIB, { DELORUN_CHECKS_SLOTS: '' }).slots).toBe(22)
    expect(() => machineBudget(22, GIB, { DELORUN_CHECKS_SLOTS: '0' })).toThrow('DELORUN_CHECKS_SLOTS must be a positive whole number, got 0')
    expect(() => machineBudget(22, GIB, { DELORUN_CHECKS_DISK_RUNS: 'two' })).toThrow('DELORUN_CHECKS_DISK_RUNS must be a positive whole number, got two')
  })

  it('takes more disk-heavy places on a disk that reports no seek cost, and the measured count where it reports none', () => {
    // The constant was measured on an NVMe-backed WSL disk; a spinning disk keeps the figure it was measured with.
    expect(diskRunsFor(false)).toBe(4)
    expect(diskRunsFor(true)).toBe(3)
    expect(diskRunsFor(undefined)).toBe(3)
    expect(machineBudget(22, 18 * GIB, {}, false).diskRuns).toBe(4)
    expect(machineBudget(22, 18 * GIB, {}, true).diskRuns).toBe(3)
    // The environment still wins over the measurement.
    expect(machineBudget(22, 18 * GIB, { DELORUN_CHECKS_DISK_RUNS: '2' }, false).diskRuns).toBe(2)
  })

  it('reads the disk\'s rotational flag for the file system a directory lies on, and none where the machine reports none', () => {
    const read = (path: string): string => path === '/sys/block/sda/queue/rotational' ? '0\n' : (() => { throw new Error('ENOENT') })()
    // A partition's entry links to `.../block/<disk>/<partition>`, and only the disk has a queue.
    const partition = (): string => '../../devices/pci0000:00/0000:00:1e.0/virtio2/host0/target0:0:0/0:0:0:0/block/sda/sda1'
    expect(diskRotational(tmpdir(), read, partition)).toBe(false)
    expect(diskRotational(tmpdir(), () => '1\n', partition)).toBe(true)
    // A whole disk's entry links to `.../block/<disk>`.
    expect(diskRotational(tmpdir(), read, () => '../../devices/pci0000:00/0000:00:1e.0/virtio2/host0/target0:0:0/0:0:0:0/block/sda')).toBe(false)
    // No /sys/dev/block entry for the device, or no such directory: the machine reports no disk.
    expect(diskRotational(tmpdir(), read, () => { throw new Error('ENOENT') })).toBeUndefined()
    expect(diskRotational('/no/such/directory', read, partition)).toBeUndefined()
    // The machine this runs on reports its own disk, and the flag is one of the two.
    expect([true, false, undefined]).toContain(diskRotational(tmpdir()))
  })

  it('overrides the measured memory with DELORUN_CHECKS_MEMORY_GIB, and refuses a figure that is not a positive number', () => {
    expect(machineBudget(22, 18 * GIB, { DELORUN_CHECKS_MEMORY_GIB: '12' }).memoryBytes).toBe(12 * GIB)
    expect(machineBudget(22, 18 * GIB, { DELORUN_CHECKS_MEMORY_GIB: '12.5' }).memoryBytes).toBe(Math.round(12.5 * GIB))
    expect(machineBudget(22, 18 * GIB, { DELORUN_CHECKS_MEMORY_GIB: '' }).memoryBytes).toBe(18 * GIB)
    expect(() => machineBudget(22, 18 * GIB, { DELORUN_CHECKS_MEMORY_GIB: 'lots' })).toThrow('DELORUN_CHECKS_MEMORY_GIB must be a positive number of GiB, got lots')
    expect(() => machineBudget(22, 18 * GIB, { DELORUN_CHECKS_MEMORY_GIB: '0' })).toThrow('DELORUN_CHECKS_MEMORY_GIB must be a positive number of GiB, got 0')
  })

  it('reports a slot count far above the hardware rather than overriding the owner\'s figure', () => {
    // The live mess: 64 slots on a 12-CPU box, a 5.3x overfill that the queue reported as "48 of 9 held".
    const overfilled = machineBudget(12, 20.5 * GIB, { DELORUN_CHECKS_SLOTS: '64' })
    expect(overfilled.slots).toBe(64)
    expect(budgetWarning(overfilled, 12)).toBe('DELORUN_CHECKS_SLOTS=64 is 5.3 times this machine\'s 12 CPUs: set it near the hardware, or the queue overfills the machine and reserves memory by a share of a budget it does not have')
    // A generous ceiling near the hardware is taken as given, and so is one a little over it.
    expect(budgetWarning(machineBudget(12, 20.5 * GIB, { DELORUN_CHECKS_SLOTS: '16' }), 12)).toBeUndefined()
    expect(budgetWarning(machineBudget(12, 20.5 * GIB, { DELORUN_CHECKS_SLOTS: '24' }), 12)).toBeUndefined()
    expect(budgetWarning(machineBudget(12, 20.5 * GIB, { DELORUN_CHECKS_SLOTS: '25' }), 12)).toContain('2.1 times')
  })

  it('lives in the user\'s own directory under the temporary directory, beside the previous queue and lock', () => {
    expect(slotPaths('/t', 1000)).toEqual({ dir: '/t/delorun-checks-1000.slots', oldQueue: '/t/delorun-checks.queue', oldLock: '/t/delorun-checks.lock' })
  })

  it('creates the user\'s directory with mode 0700, and refuses one other users can reach, a link, or another user\'s', () => {
    const base = mkdtempSync(join(tmpdir(), 'delorun-slot-dir-'))
    temporary.push(base)
    const uid = process.getuid?.() ?? -1
    const { dir } = privateSlotPaths(base, uid)
    expect(statSync(dir).mode & 0o777).toBe(0o700)
    chmodSync(dir, 0o755)
    expect(() => privateSlotPaths(base, uid)).toThrow(`the slot budget ${dir} has mode 755, which other users can reach; remove ${dir} while no run holds or waits for slots`)
    expect(() => privateSlotPaths(base, uid + 1)).toThrow(/is not a directory|belongs to user/)
    const linked = mkdtempSync(join(tmpdir(), 'delorun-slot-link-'))
    temporary.push(linked)
    mkdirSync(join(linked, 'target'), { mode: 0o700 })
    symlinkSync(join(linked, 'target'), slotPaths(linked, uid).dir)
    expect(() => privateSlotPaths(linked, uid)).toThrow('is not a directory (a symbolic link is refused)')
  })

  it('reads a process\'s start time past a command name with spaces and parentheses, and none for a gone process', () => {
    expect(processStart(1, () => `1 (a ) b) S ${Array.from({ length: 18 }, (_, index) => String(index + 1)).join(' ')} 4242 99`)).toBe('4242')
    expect(processStart(process.pid)).toMatch(/^\d+$/)
    expect(processStart(process.pid)).toBe(nodeSlotHost(() => undefined).startOf(process.pid))
    expect(processStart(2 ** 22 + 1)).toBeUndefined()
  })

  it('places a process\'s start on the shared clock from the boot time, and none without /proc', () => {
    const stat = `1 (a) S ${Array.from({ length: 18 }, (_, index) => String(index + 1)).join(' ')} 4242 99`
    expect(processStartedAt(1, path => path === '/proc/stat' ? 'cpu 1\nbtime 1000\n' : stat)).toBe(1_000_000 + 42_420)
    expect(processStartedAt(1, () => { throw new Error('ENOENT') })).toBeUndefined()
    const now = Date.now()
    expect(Math.abs((processStartedAt(process.pid) ?? 0) - now)).toBeLessThan(24 * 3600 * 1000 * 365)
    expect(nodeSlotHost(() => undefined).startedAt(process.pid)).toBe(processStartedAt(process.pid))
  })

  it('knows an id that is a thread of another process from its thread group', () => {
    expect(processIsThread(7, () => 'Name:\tnode\nTgid:\t3\nPid:\t7\n')).toBe(true)
    expect(processIsThread(7, () => 'Name:\tnode\nTgid:\t7\nPid:\t7\n')).toBe(false)
    expect(processIsThread(7, () => { throw new Error('ENOENT') })).toBe(false)
    expect(processIsThread(process.pid)).toBe(false)
    expect(nodeSlotHost(() => undefined).isThread(process.pid)).toBe(false)
  })

  it('takes and releases a grant on the real file system', async () => {
    const base = mkdtempSync(join(tmpdir(), 'delorun-slot-host-'))
    temporary.push(base)
    const said: string[] = []
    const host = nodeSlotHost(line => { said.push(line) })
    const grant = await takeSlots({ ...host, guard: () => undefined }, slotPaths(base, process.getuid?.() ?? -1), { slots: 4, memoryBytes: 4 * GIB, diskRuns: 1 }, { want: 2, min: 2, memoryBytes: 0, disk: true, priority: 1, label: 'spec' })
    expect(grant.slots).toBe(2)
    expect(existsSync(join(slotPaths(base, process.getuid?.() ?? -1).dir, `held-${String(process.pid)}.json`))).toBe(true)
    expect(host.fs.read(join(base, 'missing'))).toBeUndefined()
    expect(host.fs.list(join(base, 'missing'))).toEqual([])
    host.say('x')
    expect(said).toEqual(['x'])
    await host.sleep(1)
    expect(host.now()).toBeGreaterThan(0)
  })

  it('knows a running process, one of another user, and a gone one', () => {
    expect(processAlive(process.pid)).toBe(true)
    expect(processAlive(1)).toBe(true)
    expect(processAlive(2 ** 22 + 1)).toBe(false)
  })

  it('reads the disk pressure, and none where the kernel reports none', () => {
    expect(ioPressure(() => 'some avg10=45.57 avg60=52.73 avg300=53.03 total=1\nfull avg10=1.00 avg60=0 avg300=0 total=1\n')).toBe(45.57)
    expect(ioPressure(() => 'nothing')).toBeUndefined()
    expect(ioPressure(() => { throw new Error('ENOENT') })).toBeUndefined()
  })

  it('reads every resource and window the alarm needs, and none where the kernel reports none', () => {
    const files: Record<string, string> = {
      '/proc/pressure/cpu': 'some avg10=0.66 avg60=1.29 avg300=3.55 total=2495877427\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n',
      '/proc/pressure/memory': 'some avg10=0.00 avg60=0.00 avg300=0.04 total=41429155\nfull avg10=0.00 avg60=0.00 avg300=0.01 total=32964888\n',
      '/proc/pressure/io': 'some avg10=0.00 avg60=0.09 avg300=0.27 total=174324321\nfull avg10=0.00 avg60=0.09 avg300=0.24 total=136458631\n',
    }
    const pressure = readPressure(name => files[name] ?? '')
    expect(pressureOf(pressure, 'cpu', 300)).toBe(3.55)
    expect(pressureOf(pressure, 'memory', 300)).toBe(0.04)
    expect(pressureOf(pressure, 'io', 300)).toBe(0.27)
    expect(pressure?.memory[300]).toEqual({ some: 0.04, full: 0.01 })
    // The alarm reads the five-minute window, and this machine is nowhere near its thresholds.
    expect(overloadOf(pressure)).toBeUndefined()
    // A kernel without pressure stall information reports nothing, which is no evidence of overload.
    expect(readPressure(() => { throw new Error('ENOENT') })).toBeUndefined()
    expect(overloadOf(undefined)).toBeUndefined()
    // A file that names no window is no reading, so a machine that reports one resource and not another is no pressure.
    expect(parsePressure('nothing')).toBeUndefined()
    expect(readPressure(name => name === '/proc/pressure/cpu' ? files[name] ?? '' : (() => { throw new Error('ENOENT') })())).toBeUndefined()
  })
})

describe('what a run asks for', () => {
  it('drops a check planned only as a need when no check that will run needs it, and keeps every other check', () => {
    const native = check('generate:native', { reason: 'needed by tests:fork' })
    const build = check('build:artifacts', { reason: 'needed by tests:fork', needs: [] })
    const delorun = check('build:delorun', { reason: 'needed by tests:fork', needs: ['build:artifacts'] })
    const fork = check('tests:fork', { needs: ['generate:native', 'build:delorun'] })
    const gate = check('gates:dco')
    const plan = [native, build, delorun, fork, gate]
    // The suite is served from stored passes: its needs do not run.
    expect(withoutIdleNeeds(plan, [native, build, delorun, gate]).map(each => each.id)).toEqual(['tests:fork', 'gates:dco'])
    // The suite no longer waits for the needs that were dropped.
    expect(withoutIdleNeeds(plan, [native, build, delorun, gate]).map(each => each.needs)).toEqual([[], []])
    // The suite runs: so do its needs, and their needs.
    expect(withoutIdleNeeds(plan, plan).map(each => each.id)).toEqual(['generate:native', 'build:artifacts', 'build:delorun', 'tests:fork', 'gates:dco'])
    // Two checks that need one build, and a need outside the plan, are walked once each.
    const snapshots = check('tests:snapshots', { needs: ['generate:native', 'build:delorun', 'gone'] })
    expect(withoutIdleNeeds([...plan, snapshots], [native, build, delorun, fork, snapshots]).map(each => each.id)).toEqual(['generate:native', 'build:artifacts', 'build:delorun', 'tests:fork', 'gates:dco', 'tests:snapshots'])
    // A need that a stored pass serves is kept, to report it.
    expect(withoutIdleNeeds(plan, [gate]).map(each => each.id)).toEqual(['generate:native', 'build:artifacts', 'build:delorun', 'tests:fork', 'gates:dco'])
  })

  it('names the disk-heavy checks', () => {
    expect(['build:artifacts', 'generate:native', 'docs-site', 'tests:fork', 'tests:fork:integration', 'jsdoc', 'tests:snapshots'].map(id => diskHeavy(check(id, { group: id === 'build:artifacts' ? 'generate' : id.split(':')[0] ?? id })))).toEqual([true, true, true, true, true, false, false])
  })

  it('leaves out the declined checks and those a stored pass serves, whole or for every package', () => {
    const units: Unit[] = [{ dir: 'a', arg: 'a/', inputs: [] }, { dir: 'b', arg: 'b/', inputs: [] }]
    const cached = new Set(['jsdoc', 'tests:fork@a', 'tests:fork@b', 'tests:other@a'])
    const cache: Pick<PassCache, 'keyOf' | 'lookup' | 'unitKey' | 'lookupUnit'> = {
      keyOf: each => each.inputs === undefined ? undefined : each.id,
      lookup: (_each, key) => cached.has(key) ? 'local' : undefined,
      unitKey: (each, unit) => `${each.id}@${unit.dir}`,
      lookupUnit: (_each, _unit, key) => cached.has(key) ? 'shared' : undefined,
    }
    const plan = [check('jsdoc', { inputs: ['x'] }), check('gates:docs', { inputs: ['x'] }), check('gates:commits'), check('tests:docker', { declined: 'no engine' }), { ...check('tests:fork'), units }, { ...check('tests:other'), units }, { ...check('tests:none'), units: [] }]
    expect(checksToRun(plan, cache).map(each => each.id)).toEqual(['gates:docs', 'gates:commits', 'tests:other', 'tests:none'])
    expect(checksToRun(plan, undefined)).toHaveLength(6)
  })

  it('asks for the slots its checks keep busy, at least four of them when it can use them, its largest check\'s memory and a disk place when it needs one', () => {
    const running = [check('tests:fork', { command: ['vitest', 'run', '--maxWorkers=20'], cpus: 20, memoryBytes: 10 * GIB, budget: { memoryGiB: 0.5, perWorker: true } }), check('typecheck:upstream', { cpus: 2, memoryBytes: 2.5 * GIB, budget: { memoryGiB: 2.5 } })]
    // The ceiling is the typecheck's 2.5 GiB, which holds the fork suite at its four-worker figure (2 GiB) and not the
    // typecheck beside it, so the run asks for the fork suite's 20 CPUs rather than the 22 the two sum to.
    expect(runDemand(running, budget, 1, 'lane')).toEqual({ want: 20, min: MIN_RUN_SLOTS, memoryBytes: 2.5 * GIB, disk: true, priority: 1, label: 'lane' })
    expect(runDemand([check('gates:docs', { cpus: 1 })], budget, 0, 'trunk')).toEqual({ want: 1, min: 1, memoryBytes: GIB, disk: false, priority: 0, label: 'trunk' })
  })

  it('asks for no more slots than its own memory ceiling keeps busy, so a plan of many small checks does not reserve the machine', () => {
    // The incident: a merge tier of 96 checks summing 99 CPUs, whose largest check needs 10.5 GiB. The runner starts a check
    // only while the memory it holds stays inside the ceiling, so the ceiling, not the sum, is what the run can use.
    const gates = Array.from({ length: 90 }, (_, index) => check(`gates:g${String(index)}`, { cpus: 1, memoryBytes: 0.5 * GIB }))
    const trunk = [check('gates:lint', { cpus: 1, memoryBytes: 10.5 * GIB }), check('build:artifacts', { cpus: 4, memoryBytes: 4 * GIB }), ...gates]
    expect(trunk.reduce((sum, each) => sum + each.cpus, 0)).toBe(95)
    // 10.5 GiB of ceiling buys 21 CPUs of half-gigabyte checks, not 94.
    expect(runDemand(trunk, budget, 0, 'trunk')).toMatchObject({ want: 21, min: MIN_RUN_SLOTS, memoryBytes: 10.5 * GIB })
    // A lane tier whose largest check is 1.5 GiB keeps three CPUs busy, so it asks for three slots and not its 76 checks' worth.
    const lane = [check('gates:big', { cpus: 1, memoryBytes: 1.5 * GIB }), ...Array.from({ length: 75 }, (_, index) => check(`gates:l${String(index)}`, { cpus: 1, memoryBytes: 0.5 * GIB }))]
    expect(runDemand(lane, budget, 1, 'lane')).toMatchObject({ want: 3, min: 3, memoryBytes: 1.5 * GIB })
    // A check too large for the ceiling is passed over, and the smaller ones behind it still count.
    expect(concurrencyWithin([check('huge', { cpus: 8, memoryBytes: 40 * GIB }), check('small', { cpus: 2, memoryBytes: GIB })], 4 * GIB)).toBe(2)
    // The machine's slots still cap the answer: a ceiling that keeps ten CPUs busy asks for five on a five-slot machine.
    const ten = [check('gates:big', { cpus: 1, memoryBytes: 5 * GIB }), ...Array.from({ length: 9 }, (_, index) => check(`gates:t${String(index)}`, { cpus: 1, memoryBytes: 0.5 * GIB }))]
    expect(concurrencyWithin(ten, 10 * GIB)).toBe(10)
    expect(runDemand(ten, { ...budget, slots: 5 }, 1, 'lane')).toMatchObject({ want: 5, min: MIN_RUN_SLOTS })
    // A run always asks for at least one slot, and its minimum never exceeds what it asks for.
    expect(runDemand([check('one', { cpus: 1, memoryBytes: GIB })], budget, 1, 'lane')).toMatchObject({ want: 1, min: 1 })
  })

  it('fits the test runners to the grant and leaves every other check as it is', () => {
    const fork = check('tests:fork', { command: ['vitest', 'run', '--maxWorkers=20', 'a/'], cpus: 20, memoryBytes: 10 * GIB, budget: { memoryGiB: 0.5, perWorker: true } })
    const upstream = check('tests:upstream-changed', { command: ['vitest', '--maxWorkers=8'], cpus: 8, memoryBytes: 8 * GIB, budget: { memoryGiB: 1 } })
    const small = check('tests:x', { command: ['vitest', '--maxWorkers=2'], cpus: 2 })
    const plain = check('jsdoc')
    const [fitFork, fitUpstream, fitSmall, fitPlain] = fitToGrant([fork, upstream, small, plain], 6, 100 * GIB)
    expect(fitFork).toMatchObject({ command: ['vitest', 'run', '--maxWorkers=6', 'a/'], cpus: 6, memoryBytes: 3 * GIB })
    expect(fitUpstream).toMatchObject({ command: ['vitest', '--maxWorkers=6'], cpus: 6, memoryBytes: 8 * GIB })
    expect(fitSmall).toBe(small)
    expect(fitPlain).toBe(plain)
    expect(fitToGrant([fork], 12, 100 * GIB)[0]?.command[2]).toBe('--maxWorkers=10')
    expect(fitToGrant([fork], 0, 100 * GIB)[0]?.command[2]).toBe('--maxWorkers=1')
  })

  it('runs a per-worker runner with no more workers than the run\'s memory ceiling holds, so the grant never declines it', () => {
    // A merge tier's ceiling is its largest check's figure; eight changed-upstream workers at 1.7 GiB would need 13.6.
    const upstream = check('tests:upstream-changed', { command: ['vitest', 'run', '--maxWorkers=8'], cpus: 8, memoryBytes: Math.round(8 * 1.7 * GIB), budget: { memoryGiB: 1.7, perWorker: true } })
    const [fitted] = fitToGrant([upstream], 18, 12.25 * GIB)
    expect(fitted).toMatchObject({ command: ['vitest', 'run', '--maxWorkers=7'], cpus: 7 })
    expect(fitted!.memoryBytes).toBeLessThanOrEqual(12.25 * GIB)
    // The moved-clock runner takes its count as --workers=, and is fitted the same way.
    const clock = check('tests:moved-clock', { command: ['tsx', 'moved-clock.ts', '--workers=8'], cpus: 8, memoryBytes: Math.round(8 * 0.8 * GIB), budget: { memoryGiB: 0.8, perWorker: true } })
    // Its ceiling is its own four-worker figure, rounded up to whole bytes as the demand asks for it.
    const clockCeiling = Math.ceil(4 * 0.8 * GIB)
    const fittedClock = fitToGrant([clock], 18, clockCeiling)[0]
    expect(fittedClock).toMatchObject({ command: ['tsx', 'moved-clock.ts', '--workers=4'], cpus: 4 })
    expect(fittedClock!.memoryBytes).toBeLessThanOrEqual(clockCeiling)
    // A ceiling below one worker still runs one: the runner then declines it, and the merge tier fails for that.
    expect(fitToGrant([upstream], 18, GIB)[0]?.command.at(-1)).toBe('--maxWorkers=1')
    // A runner with no per-worker figure follows the slots alone.
    const flat = check('tests:x', { command: ['vitest', '--maxWorkers=8'], cpus: 8, memoryBytes: GIB, budget: { memoryGiB: 1 } })
    expect(fitToGrant([flat], 18, GIB)[0]).toBe(flat)
  })

  it('asks for a ceiling that holds each check as the run will start it', () => {
    const snapshots = check('tests:snapshots', { command: ['pnpm', 'run', '--silent', 'test:snapshot'], cpus: 5, memoryBytes: 5 * GIB, budget: { memoryGiB: 1, perWorker: true }, exclusive: true })
    // The snapshot suite takes no worker count, so it always runs its five workers: it counts at its full figure.
    expect(runDemand([snapshots], budget, 1, 'lane').memoryBytes).toBe(5 * GIB)
    expect(fitRun([snapshots], { slots: 4, memoryBytes: 5 * GIB }, 64 * GIB, 0).plan[0]!.memoryBytes).toBeLessThanOrEqual(5 * GIB)
    // The demand rounds up as the catalogue does, so the moved-clock runner fitted to its own ceiling still fits it.
    const clock = check('tests:moved-clock', { command: ['tsx', 'moved-clock.ts', '--workers=8'], cpus: 8, memoryBytes: Math.round(8 * 0.8 * GIB), budget: { memoryGiB: 0.8, perWorker: true } })
    const asked = runDemand([clock], budget, 1, 'lane').memoryBytes
    expect(Number.isInteger(asked)).toBe(true)
    const run = fitRun([clock], { slots: 18, memoryBytes: asked }, 64 * GIB, 0)
    expect(run.plan[0]!.memoryBytes).toBeLessThanOrEqual(run.memoryBytes)
    // Temporary files on a memory file system: the run asks for their cap on top, so its ceiling still holds its largest check.
    const lint = check('gates:lint', { memoryBytes: 12.25 * GIB, budget: { memoryGiB: 12.25 } })
    const scratch = 4 * GIB
    const withScratch = runDemand([lint], budget, 1, 'lane', scratch)
    expect(withScratch.memoryBytes).toBe(12.25 * GIB + scratch)
    expect(fitRun([lint], { slots: 4, memoryBytes: withScratch.memoryBytes }, 64 * GIB, scratch).memoryBytes).toBe(12.25 * GIB)
  })

  it('fits the runners to the run\'s ceiling, the grant less the memory file system\'s cap, not to the raw grant', () => {
    const upstream = check('tests:upstream-changed', { command: ['vitest', 'run', '--maxWorkers=8'], cpus: 8, memoryBytes: Math.round(8 * 1.7 * GIB), budget: { memoryGiB: 1.7, perWorker: true } })
    const run = fitRun([upstream], { slots: 18, memoryBytes: 12.25 * GIB }, 64 * GIB, 4 * GIB)
    expect(run.memoryBytes).toBe(8.25 * GIB)
    // 8.25 GiB holds four workers at 1.7; the raw grant of 12.25 would have given seven.
    expect(run.plan[0]).toMatchObject({ command: ['vitest', 'run', '--maxWorkers=4'], cpus: 4 })
    // Without a grant nothing is fitted, and the ceiling is the machine's less the cap.
    expect(fitRun([upstream], undefined, 20 * GIB, 0)).toEqual({ plan: [upstream], memoryBytes: 20 * GIB })
  })

  it('plans a granted run inside its grant: a grant naming no memory stands for its slots\' share, the machine caps it and memory-backed temporary files come out of it', () => {
    const plan = [check('tests:x', { command: ['vitest', '--maxWorkers=8'], cpus: 8 }), check('jsdoc')]
    const machine = { cpus: 64, memoryBytes: budget.memoryBytes, budget, scratchBytes: 0 }
    // A run without a grant plans on the whole machine.
    expect(runShare(plan, undefined, machine)).toEqual({ plan, cpus: 64, memoryBytes: budget.memoryBytes })
    const granted = runShare(plan, { slots: 6, memoryBytes: 3 * GIB }, machine)
    expect(granted).toMatchObject({ cpus: 6, memoryBytes: 3 * GIB })
    expect(granted.plan[0]?.command).toEqual(['vitest', '--maxWorkers=6'])
    // A grant of 0 bytes stands for what the queue reserves for a request that declares no memory: its slots' share of the
    // budget, here a quarter. A run never schedules inside 0 bytes.
    expect(runShare(plan, { slots: 16, memoryBytes: 0 }, machine).memoryBytes).toBe(budget.memoryBytes / 4)
    // A grant never lets a run schedule beyond the machine's run memory.
    expect(runShare(plan, { slots: 4, memoryBytes: 64 * GIB }, machine).memoryBytes).toBe(budget.memoryBytes)
    // Temporary files on a memory file system come out of the grant, and a run keeps at least 1 GiB.
    expect(runShare(plan, { slots: 4, memoryBytes: 8 * GIB }, { ...machine, scratchBytes: 2 * GIB }).memoryBytes).toBe(6 * GIB)
    expect(runShare(plan, { slots: 4, memoryBytes: 2 * GIB }, { ...machine, scratchBytes: 2 * GIB }).memoryBytes).toBe(GIB)
    // A runner budgeted per worker runs with no more workers than the share's memory holds (`fitRun`), not only the slots:
    // 3 GiB holds two workers of 1.5 GiB. A grant naming no memory is fitted at its slots' share, 5.1 GiB here, so three.
    const fork = check('tests:fork', { command: ['vitest', '--maxWorkers=8'], cpus: 8, memoryBytes: 12 * GIB, budget: { memoryGiB: 1.5, perWorker: true } })
    expect(runShare([fork], { slots: 6, memoryBytes: 3 * GIB }, machine).plan[0]).toMatchObject({ command: ['vitest', '--maxWorkers=2'], cpus: 2, memoryBytes: 3 * GIB })
    expect(runShare([fork], { slots: 16, memoryBytes: 0 }, machine).plan[0]).toMatchObject({ command: ['vitest', '--maxWorkers=3'], cpus: 3 })
  })
})

describe('a run that gives back its grant as its checks end', () => {
  it('never counts less than the checks still running, and ends needing only the last exclusive lane', async () => {
    const logDir = mkdtempSync(join(tmpdir(), 'delorun-give-back-'))
    temporary.push(logDir)
    const sleep = (milliseconds: number): string[] => [process.execPath, '-e', `setTimeout(() => {}, ${String(milliseconds)})`]
    // A merge tier in small: a build and two gates, then the Docker lane, shake and the closure after the build.
    const plan = [
      check('build:artifacts', { group: 'generate', command: sleep(300), cpus: 4, memoryBytes: 4 * GIB }),
      check('gates:a', { command: sleep(100), memoryBytes: 0.5 * GIB }),
      check('gates:b', { command: sleep(400), memoryBytes: 0.5 * GIB }),
      check('tests:docker', { command: sleep(200), cpus: 2, memoryBytes: GIB, needs: ['build:artifacts'] }),
      check('shake', { command: sleep(150), cpus: 4, memoryBytes: 6 * GIB, exclusive: true, needs: ['build:artifacts'] }),
      check('tests:closure', { command: sleep(150), cpus: 4, memoryBytes: 4 * GIB, exclusive: true, needs: ['build:artifacts'] }),
    ]
    const scratch = GIB
    const running = new Map<string, Planned>()
    const told: Array<{ readonly need: SlotNeed, readonly running: readonly Planned[] }> = []
    // The runner's report as `run-checks` gives it: each check that ends is handed to the give-back.
    const ended = givingBack(plan, scratch, (need) => { told.push({ need, running: [...running.values()] }) })
    const results = await runPlan(plan, { root: process.cwd(), env: process.env, logDir, cpus: 10, memoryBytes: 10.5 * GIB, bail: false, report: (event) => {
      if (event.kind === 'start') {
        running.set(event.check.id, event.check)
        return
      }
      running.delete(event.check.id)
      ended(event.check.id)
    } })
    expect(results.map(result => result.outcome)).toEqual(Array.from(plan, () => 'passed'))
    // Told after every check but the last, whose end releases the whole grant.
    expect(told).toHaveLength(plan.length - 1)
    for (const { need, running: now } of told) {
      expect(need.slots).toBeGreaterThanOrEqual(now.reduce((sum, each) => sum + each.cpus, 0))
      expect(need.memoryBytes).toBeGreaterThanOrEqual(now.reduce((sum, each) => sum + each.memoryBytes, 0) + scratch)
      if (now.some(diskHeavy)) expect(need.disk).toBe(true)
    }
    // With shake and the closure left, the run needs the larger of the two, and at the end the closure alone.
    expect(told.map(each => each.need)).toContainEqual({ slots: 4, memoryBytes: 6 * GIB + scratch, disk: false })
    expect(told.at(-1)?.need).toEqual({ slots: 4, memoryBytes: 4 * GIB + scratch, disk: false })
  })
})

describe('the wrapper for ad-hoc commands', () => {
  /**
   * A wrapper host on a temporary budget whose runner records the command.
   * @returns the host and what it ran.
   */
  function wrapper(): { host: WrapperHost, ran: Array<{ argv: readonly string[], slots: string | undefined, grant: string | undefined }>, said: string[] } {
    const base = mkdtempSync(join(tmpdir(), 'delorun-with-slots-'))
    temporary.push(base)
    const ran: Array<{ argv: readonly string[], slots: string | undefined, grant: string | undefined, wrapper: string | undefined }> = []
    const said: string[] = []
    const real = nodeSlotHost(line => { said.push(line) })
    let clock = 0
    return {
      ran,
      said,
      host: {
        slots: { ...real, guard: () => undefined, now: () => (clock += 1500) },
        paths: slotPaths(base, process.getuid?.() ?? -1),
        budget: { slots: 8, memoryBytes: 8 * GIB, diskRuns: 1 },
        env: { KEEP: '1' },
        run: async (argv, env) => { ran.push({ argv, slots: env['DELORUN_SLOTS'], grant: env[GRANT_ENV], wrapper: env[GRANT_WRAPPER_ENV] }); return 3 },
      },
    }
  }

  it('takes the slots, runs the command with the grant in DELORUN_SLOTS and DELORUN_CHECKS_GRANT and returns its status', async () => {
    const { host, ran, said } = wrapper()
    expect(await withSlots(['--slots', '2', '--disk', '--memory-gib', '1', '--', 'tsc', '-p', 'x\n'], host)).toBe(3)
    expect(ran).toEqual([{ argv: ['tsc', '-p', 'x\n'], slots: '2', grant: `2:${String(GIB)}:3000`, wrapper: `${String(process.pid)}:${String(processStart(process.pid))}` }])
    expect(said).toEqual(['with-slots: waited 3 s for 2 slots\n'])
    expect(readFileSync(join(host.paths.dir, `held-${String(process.pid)}.json`), 'utf8')).toContain('"label":"with-slots: tsc -p x "')
  })

  it('with --yield lets a run that waits for slots in first, and asks only once none waits', async () => {
    const { host, ran, said } = wrapper()
    mkdirSync(host.paths.dir, { recursive: true })
    // Another live process waits: this test's parent stands in for it.
    const waiting = join(host.paths.dir, `req-1-1-${String(process.ppid)}.json`)
    writeFileSync(waiting, JSON.stringify({ pid: process.ppid, want: 4, min: 4, memoryBytes: 0, disk: true, priority: 1, label: 'another lane', since: 1 }))
    const looks: boolean[] = []
    // Each look at the queue sleeps once; the waiting run is admitted (its request goes) during the second sleep.
    host.slots.sleep = async () => {
      looks.push(ran.length > 0)
      if (looks.length === 2) rmSync(waiting)
    }
    expect(await withSlots(['--yield', '--slots', '2', '--', 'x'], host)).toBe(3)
    expect(looks).toEqual([false, false])
    expect(ran).toHaveLength(1)
    expect(said[0]).toBe('with-slots: 1 other run(s) wait for slots; this run lets them in first\n')
    expect(said.some(line => /^with-slots: yielded \d+ s to waiting runs\n$/u.test(line))).toBe(true)
  })

  it('hands its grant down without a holder, and without --memory-gib the memory the queue holds for its slots, never 0', async () => {
    const handed = async (args: readonly string[]): Promise<string | undefined> => {
      const { host, ran } = wrapper()
      await withSlots([...args, '--', 'x'], host)
      return ran[0]?.grant
    }
    const grants = [await handed(['--slots', '2', '--memory-gib', '3']), await handed(['--slots', '2']), await handed(['--slots', '2', '--memory-gib', '0'])]
    // Three fields and no holder, so no run the command starts may shrink the wrapper's grant (`grantHolder`).
    for (const grant of grants) expect(grant).toMatch(/^2:\d+:\d+$/)
    // The budget is 8 slots and 8 GiB: a declared figure is held as declared, and none is the slots' share, 1 GiB each.
    expect(grants.map(grant => grantFromEnv(grant)?.memoryBytes)).toEqual([3 * GIB, 2 * GIB, 2 * GIB])
  })

  it('runs a pre-flight it starts inside its grant rather than the whole machine', async () => {
    const { host, ran } = wrapper()
    await withSlots(['--slots', '4', '--memory-gib', '3', '--', 'node_modules/.bin/tsx', 'delorun/apps/tools/src/run-checks.ts', '--preflight'], host)
    const plan = [check('tests:x', { command: ['vitest', '--maxWorkers=8'], cpus: 8 }), check('typecheck', { cpus: 4, memoryBytes: 2.5 * GIB })]
    let taken = 0
    const preflight = (env: NodeJS.ProcessEnv): Promise<RunGrant<Planned>> => runGrant(plan, { env, light: false, preflight: true, cache: undefined, machine: { cpus: 8, memoryBytes: 8 * GIB, budget: host.budget, scratchBytes: 0 }, self: { pid: 43, ppid: 42 }, processes: RUNNING, take: () => { taken += 1; return Promise.reject(new Error('a pre-flight takes no slots')) } })
    // A pre-flight takes no slots of its own: it plans inside the grant the wrapper handed down, and its header says so.
    const inside = await preflight({ [GRANT_ENV]: ran[0]?.grant })
    expect(inside).toMatchObject({ grant: { slots: 4, memoryBytes: 3 * GIB }, holder: undefined, share: { cpus: 4, memoryBytes: 3 * GIB }, granted: '; granted 4 of 8 slots and 3.0 GiB after waiting 3.0s' })
    expect(inside.share.plan.map(each => each.command)).toEqual([['vitest', '--maxWorkers=4'], ['x']])
    // Outside the wrapper it takes none either, and plans on the whole machine.
    expect(await preflight({})).toMatchObject({ grant: undefined, share: { cpus: 8, memoryBytes: 8 * GIB }, granted: '' })
    expect(taken).toBe(0)
  })

  it('takes slots from the queue only for a heavy run that inherited no grant, and then holds them itself', async () => {
    const plan = [check('build:x', { cpus: 4, memoryBytes: 4 * GIB })]
    const taken: string[][] = []
    const options = { light: false, preflight: false, cache: undefined, machine: { cpus: 8, memoryBytes: 8 * GIB, budget: { slots: 8, memoryBytes: 8 * GIB, diskRuns: 1 }, scratchBytes: 0 }, self: { pid: 7, ppid: 1 }, processes: RUNNING, take: (running: readonly Planned[]) => { taken.push(running.map(each => each.id)); return Promise.resolve({ slots: 6, memoryBytes: 5 * GIB, waitedMs: 0 }) } }
    expect(await runGrant(plan, { ...options, env: {} })).toMatchObject({ grant: { slots: 6, memoryBytes: 5 * GIB }, holder: 7, share: { cpus: 6, memoryBytes: 5 * GIB } })
    expect(taken).toEqual([['build:x']])
    // A light run takes none, and neither does a run under a grant handed down to it.
    expect(await runGrant(plan, { ...options, env: {}, light: true })).toMatchObject({ grant: undefined })
    expect(await runGrant(plan, { ...options, env: { [GRANT_ENV]: `6:${String(5 * GIB)}:0` } })).toMatchObject({ grant: { slots: 6 }, holder: undefined })
    expect(taken).toHaveLength(1)
  })

  it('sets aside a wrapper\'s grant once the wrapper has ended, and takes slots of its own', async () => {
    const plan = [check('build:x', { cpus: 4, memoryBytes: 4 * GIB })]
    let taken = 0
    const options = { light: false, preflight: false, cache: undefined, machine: { cpus: 8, memoryBytes: 8 * GIB, budget: { slots: 8, memoryBytes: 8 * GIB, diskRuns: 1 }, scratchBytes: 0 }, self: { pid: 7, ppid: 1 }, take: () => { taken += 1; return Promise.resolve({ slots: 6, memoryBytes: 5 * GIB, waitedMs: 0 }) } }
    const handed = { [GRANT_ENV]: `2:${String(4 * GIB)}:0`, [GRANT_WRAPPER_ENV]: '500:1234' }
    // The wrapper still runs, started when it named: the run plans inside its grant.
    const held = await runGrant(plan, { ...options, env: handed, processes: { alive: pid => pid === 500, startOf: () => '1234' } })
    expect(held).toMatchObject({ grant: { slots: 2 }, holder: undefined })
    expect(held.ignored).toBeUndefined()
    // A shell the wrapper's command left running starts the run after the wrapper ended: the queue no longer holds that grant.
    const ended = await runGrant(plan, { ...options, env: handed, processes: { alive: () => false, startOf: () => undefined } })
    expect(ended).toMatchObject({ grant: { slots: 6 }, holder: 7, ignored: 'the grant in DELORUN_CHECKS_GRANT is set aside: the with-slots process 500 that held it has ended' })
    // Another process now has the wrapper's id.
    expect(await runGrant(plan, { ...options, env: handed, processes: { alive: () => true, startOf: () => '9999' } })).toMatchObject({ grant: { slots: 6 }, holder: 7 })
    expect(taken).toBe(2)
    // A run's own grant names its holder, which grantHolder checks; the wrapper beside it does not decide.
    expect(await runGrant(plan, { ...options, env: { ...handed, [GRANT_ENV]: `2:${String(4 * GIB)}:0:1` }, processes: { alive: () => false, startOf: () => undefined } })).toMatchObject({ grant: { slots: 2 }, holder: 1 })
    expect(taken).toBe(2)
    // A value that is not a wrapper is refused rather than guessed.
    expect(() => wrapperFromEnv('x')).toThrow('DELORUN_CHECKS_GRANT_WRAPPER must be <pid>[:<start>], got x')
    expect(wrapperFromEnv('12')).toEqual({ pid: 12 })
  })

  it('refuses before any check starts a handed-down grant too small for a check left to run, and names the --memory-gib that fits it', async () => {
    const plan = [check('gates:optional-dependency-imports', { memoryBytes: 4 * GIB }), check('gates:doc-graphs', { memoryBytes: 3.5 * GIB }), check('jsdoc'), check('tests:docker', { memoryBytes: 12 * GIB, declined: 'no Docker engine' })]
    const machine = { cpus: 18, memoryBytes: 24 * GIB, budget: { slots: 18, memoryBytes: 24 * GIB, diskRuns: 2 }, scratchBytes: 0 }
    const options = { light: false, preflight: true, cache: undefined, machine, self: { pid: 43, ppid: 42 }, processes: RUNNING, take: () => Promise.reject(new Error('a pre-flight takes no slots')) }
    // The runner would decline both gates rather than run them, and a declined gate fails no tier, so the run would pass
    // without them; a check declined for another reason is not counted.
    await expect(runGrant(plan, { ...options, env: { [GRANT_ENV]: `2:${String(3 * GIB)}:0` } })).rejects.toThrow('the grant handed down in DELORUN_CHECKS_GRANT leaves the run 3.0 GiB, and the run would decline what needs more: gates:optional-dependency-imports (4.0 GiB), gates:doc-graphs (3.5 GiB); give with-slots --memory-gib 4 or more, or run it outside with-slots')
    // A copied value whose holder is not the run's parent is from outside the run too.
    await expect(runGrant(plan, { ...options, env: { [GRANT_ENV]: `2:${String(3 * GIB)}:0:41` } })).rejects.toThrow('--memory-gib 4 or more')
    // Temporary files on a memory file system come out of the grant, so the figure that fits counts them.
    await expect(runGrant(plan, { ...options, machine: { ...machine, scratchBytes: 2 * GIB }, env: { [GRANT_ENV]: `4:${String(5 * GIB)}:0` } })).rejects.toThrow('--memory-gib 6 or more')
    // A grant that holds the largest check is accepted.
    expect(await runGrant(plan, { ...options, env: { [GRANT_ENV]: `2:${String(4 * GIB)}:0` } })).toMatchObject({ share: { memoryBytes: 4 * GIB } })
    // The run's own grant, handed to its re-execution in a memory scope (its holder is the run's parent), is never refused here.
    expect(await runGrant(plan, { ...options, env: { [GRANT_ENV]: `2:${String(3 * GIB)}:0:42` } })).toMatchObject({ holder: 42 })
    // A check larger than the whole machine is declined on any run of this host, so a grant is not refused for it.
    expect(await runGrant([check('huge', { memoryBytes: 30 * GIB })], { ...options, env: { [GRANT_ENV]: `2:${String(3 * GIB)}:0` } })).toMatchObject({ share: { memoryBytes: 3 * GIB } })
    // A test runner budgeted per worker is fitted to the grant before it is compared with it: unfitted, twenty workers at
    // 0.5 GiB need 10 GiB, more than the 3 GiB grant; fitted to its two slots they need 1 GiB, so the run is not refused.
    const runner = check('tests:fork', { command: ['vitest', 'run', '--maxWorkers=20'], cpus: 20, memoryBytes: 10 * GIB, budget: { memoryGiB: 0.5, perWorker: true } })
    const fitted = await runGrant([runner], { ...options, env: { [GRANT_ENV]: `2:${String(3 * GIB)}:0` } })
    expect(fitted.share.plan).toMatchObject([{ id: 'tests:fork', command: ['vitest', 'run', '--maxWorkers=2'], memoryBytes: GIB }])
    expect(fitted.share.memoryBytes).toBe(3 * GIB)
  })

  it('takes four slots by default', async () => {
    const { host, ran } = wrapper()
    await withSlots(['--', 'vitest'], host)
    expect(ran[0]?.slots).toBe('4')
  })

  it('refuses a bad count, a bad memory figure and a missing command', async () => {
    const { host } = wrapper()
    await expect(withSlots(['--slots', '0', '--', 'x'], host)).rejects.toThrow('--slots takes a positive whole number, got 0')
    await expect(withSlots(['--memory-gib', 'lots', '--', 'x'], host)).rejects.toThrow('--memory-gib takes a number of GiB, got lots')
    await expect(withSlots(['--slots', '1'], host)).rejects.toThrow('give the command after --')
  })

  it('runs a command with inherited streams and reports its status, and 1 for one that does not start', async () => {
    expect(await runInherited([process.execPath, '-e', 'process.exit(3)'], process.env)).toBe(3)
    expect(await runInherited(['delorun-no-such-command'], process.env)).toBe(1)
    expect(await runInherited([process.execPath, '-e', 'process.kill(process.pid, "SIGTERM")'], process.env)).toBe(1)
  })
})
