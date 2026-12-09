/**
 * The machine-wide slot budget against an in-memory file system and process table: grants beside other runs, first come
 * first served, the disk-heavy places, the trunk's priority, dead holders and reused process ids reclaimed, claims that
 * overfill the slots, the memory or the disk-heavy places stepping back,
 * old worktrees' queue and lock, the position messages, the machine hold the queue enforces, the reserve kept across the
 * holders while work waits, and a holder giving back what its remaining checks do not need.
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import type { QueueFs, QueueHost } from '../src/checks/run-queue.ts'
import { describeOverload, overloadOf, type Pressure } from '../src/checks/machine.ts'
import { remainingNeed } from '../src/checks/demand.ts'
import { catalog, type Budgets, type Check } from '../src/checks/plan.ts'
import { BACKFILL_RULE, decide, overBudget, HEAD_WAIT_MILLISECONDS, describeSlots, grantFromEnv, grantHolder, grantToEnv, holdMachine, readSlots, shrinkHeld, SLOT_POLL_MILLISECONDS, stepsBack, takeSlots, unholdMachine, WAIT_REPORT_MILLISECONDS, type SlotBudget, type SlotDemand, type SlotGrant, type SlotHolder, type SlotPaths, type SlotRequest, type SlotState } from '../src/checks/slots.ts'

const GIB = 1024 ** 3
const paths: SlotPaths = { dir: '/s', oldQueue: '/q', oldLock: '/old.lock' }
const budget: SlotBudget = { slots: 20, memoryBytes: 20 * GIB, diskRuns: 2 }
const demand = (extra: Partial<SlotDemand> = {}): SlotDemand => ({ want: 20, min: 4, memoryBytes: GIB, disk: false, priority: 1, label: 'lane: tests:fork', ...extra })

/** A shared machine: files, live pids, a clock, and the releases each process registered. */
class Machine {
  readonly files = new Map<string, string>()
  readonly live = new Set<number>()
  /** The start time each process reports; a process absent here reports none. */
  readonly starts = new Map<number, string>()
  /** When each process started on the shared clock; a process absent here reports none. */
  readonly startedAt = new Map<number, number>()
  /** When each file was last written; a file absent here reports none. */
  readonly modified = new Map<string, number>()
  /** Ids that are threads of another process. */
  readonly threads = new Set<number>()
  readonly said: string[] = []
  readonly releases = new Map<number, () => void>()
  time = 1000
  sleeps = 0
  /** Run on every sleep, with the number of sleeps so far. */
  onSleep: (count: number) => void = () => undefined

  readonly fs: QueueFs = {
    ensureDir: () => undefined,
    list: dir => [...this.files.keys()].filter(path => path.startsWith(`${dir}/`)).map(path => path.slice(dir.length + 1)),
    create: (path, text) => {
      if (this.files.has(path)) throw new Error('exists')
      this.files.set(path, text)
    },
    rename: (from, to) => {
      const text = this.files.get(from)
      if (text === undefined) throw new Error('missing')
      this.files.delete(from)
      this.files.set(to, text)
    },
    remove: (path) => { this.files.delete(path) },
    read: path => this.files.get(path),
    modified: path => this.modified.get(path),
  }

  /**
   * A process of this machine.
   * @param pid - its id.
   * @returns its host.
   */
  host(pid: number): QueueHost {
    this.live.add(pid)
    return {
      fs: this.fs,
      now: () => this.time,
      pid,
      alive: other => this.live.has(other),
      startOf: other => this.starts.get(other),
      startedAt: other => this.startedAt.get(other),
      isThread: other => this.threads.has(other),
      sleep: async (milliseconds) => {
        expect(milliseconds).toBe(SLOT_POLL_MILLISECONDS)
        this.sleeps += 1
        this.time += 1000
        if (this.sleeps > 200) throw new Error('the slots were never granted')
        this.onSleep(this.sleeps)
      },
      say: (line) => { this.said.push(line) },
      guard: (release) => { this.releases.set(pid, release) },
    }
  }

  /**
   * End a process: its release runs and it leaves the process table.
   * @param pid - the process.
   */
  end(pid: number): void {
    this.releases.get(pid)?.()
    this.live.delete(pid)
  }

  /**
   * A holder's or request's file written by hand, as another run would.
   * @param pid - the process, made live.
   * @param fields - the fields over a holder of 16 slots.
   */
  hold(pid: number, fields: Record<string, unknown> = {}): void {
    this.live.add(pid)
    this.files.set(`/s/held-${String(pid)}.json`, JSON.stringify({ pid, slots: 16, memoryBytes: 4 * GIB, disk: false, priority: 1, label: 'other', since: 0, requested: 0, ...fields }))
  }
}

describe('a grant', () => {
  it('takes what it wants of an idle machine but leaves a quarter of the slots, which a trunk push may take', async () => {
    const machine = new Machine()
    // The declared memory is the ceiling: 15 slots do not buy 15 GiB when the request declares 1 GiB.
    expect(await takeSlots(machine.host(1), paths, budget, demand())).toEqual({ slots: 15, memoryBytes: GIB, waitedMs: 0 })
    expect(machine.files.has('/q/1-000000000001000-1.held')).toBe(true)
    const trunk = new Machine()
    expect((await takeSlots(trunk.host(1), paths, budget, demand({ priority: 0 }))).slots).toBe(20)
  })

  it('reserves what a request declares, not the share of the budget its slots would buy, so a declared 4 GiB is never reserved more', async () => {
    // The machine the brief measured: 9 slots, 20.5 GiB, a build that declares 4 GiB and asks for 8 slots.
    const measured: SlotBudget = { slots: 9, memoryBytes: Math.round(20.5 * GIB), diskRuns: 3 }
    const build = demand({ want: 8, min: 8, memoryBytes: 4 * GIB, disk: true, label: 'build:artifacts' })
    const machine = new Machine()
    const grant = await takeSlots(machine.host(1), paths, measured, build)
    // The old arithmetic reserved max(4, 8 x 20.5/9) = 18.2 GiB, 4.6 times what the check declares.
    expect(grant.memoryBytes).toBe(4 * GIB)
    expect(grant.slots).toBe(8)
    // The 16.5 GiB the build no longer holds is free for the runs that were waiting behind it: a run that needs 5 GiB
    // starts at once, where the old reservation left only 2.3 GiB of the budget free and it waited.
    const beside = new Machine()
    beside.hold(7, { slots: 8, memoryBytes: 4 * GIB, disk: true })
    const tests = await takeSlots(beside.host(1), paths, measured, demand({ want: 1, min: 1, memoryBytes: 5 * GIB }))
    expect(tests).toEqual({ slots: 1, memoryBytes: 5 * GIB, waitedMs: 0 })
    expect(beside.sleeps).toBe(0)
  })

  it('keeps a per-worker check scaling with its workers, whose declared figure is per worker', () => {
    // `plan.ts` multiplies a perWorker budget by the check's CPUs, so the request already declares the total: the ceiling
    // is that total, and a run fitted to fewer workers declares fewer.
    const request = (pid: number, min: number, memoryBytes: number) => ({ file: String(pid), pid, want: min, min, memoryBytes, disk: false, priority: 1 as const, label: '', since: pid })
    const fork = (workers: number) => request(1, workers, Math.round(0.5 * GIB * workers))
    expect(decide({ holders: [], waiting: [fork(8)], oldWaiting: [] }, 1, budget)).toEqual({ slots: 8, memoryBytes: 4 * GIB })
    expect(decide({ holders: [], waiting: [fork(4)], oldWaiting: [] }, 1, budget)).toEqual({ slots: 4, memoryBytes: 2 * GIB })
    // The five per-worker checks of budgets.json keep their figures, so the scaling is theirs and not the queue's.
    expect(['tests:fork', 'tests:fork:integration', 'tests:moved-clock', 'tests:upstream-changed', 'tests:snapshots']).toHaveLength(5)
  })

  it('slots-refuse-over-budget: refuses at once, queueing nothing, a run that declares more memory than the whole budget', async () => {
    // The 2026-12-09 rehearsal: a lane push asked 9.3 GiB of an 8 GiB budget and waited 70 minutes with nothing holding.
    const machine = new Machine()
    const small: SlotBudget = { slots: 4, memoryBytes: 8 * GIB, diskRuns: 1 }
    const lane = demand({ want: 4, min: 4, memoryBytes: Math.round(9.3 * GIB), label: 'check: typecheck:upstream' })
    await expect(takeSlots(machine.host(1), paths, small, lane)).rejects.toThrow('check: typecheck:upstream needs 9.3 GiB of memory at once, and this machine\'s whole budget is 8.0 GiB, so it would wait for ever; nothing was run. Give the machine more memory (in WSL, raise memory= in %UserProfile%\\.wslconfig on Windows and restart WSL; the budget is the memory the machine reports less an eighth), or, when the machine has the room, set DELORUN_CHECKS_MEMORY_GIB to at least 9.3')
    expect(machine.files.size).toBe(0)
    expect(machine.sleeps).toBe(0)
    expect(overBudget(small, { memoryBytes: 8 * GIB, label: 'equal' })).toBeUndefined()
  })

  it('slots-over-budget-only-whole: a run whose need fits the whole budget but not what is free now waits for the holder, as before', async () => {
    const machine = new Machine()
    const small: SlotBudget = { slots: 4, memoryBytes: 8 * GIB, diskRuns: 1 }
    machine.hold(7, { slots: 2, memoryBytes: 4 * GIB })
    // The holder ends at the first sleep; the run then fits and is granted.
    machine.onSleep = () => { machine.live.delete(7) }
    const grant = await takeSlots(machine.host(1), paths, small, demand({ want: 2, min: 2, memoryBytes: 6 * GIB }))
    expect(grant).toMatchObject({ slots: 2, memoryBytes: 6 * GIB })
    expect(machine.sleeps).toBeGreaterThan(0)
  })

  it('keeps the elastic share for a request that declares no memory, as the wrapper without --memory-gib asks', async () => {
    const machine = new Machine()
    // A request that declares nothing has no ceiling to state, so its slots' share of the budget stands.
    expect(await takeSlots(machine.host(1), paths, budget, demand({ memoryBytes: 0 }))).toEqual({ slots: 15, memoryBytes: 15 * GIB, waitedMs: 0 })
  })

  it('starts a small run beside a large holder, with the memory it needs', async () => {
    const machine = new Machine()
    machine.hold(7)
    const grant = await takeSlots(machine.host(1), paths, budget, demand({ want: 2, min: 2, memoryBytes: 5 * GIB }))
    expect(grant).toEqual({ slots: 2, memoryBytes: 5 * GIB, waitedMs: 0 })
    expect(machine.sleeps).toBe(0)
  })

  it('refuses a start that would exceed the slots or the memory until a holder ends, and reclaims a dead holder\'s slots', async () => {
    const machine = new Machine()
    machine.hold(7, { slots: 18 })
    machine.hold(8, { slots: 1, memoryBytes: 19 * GIB })
    machine.onSleep = (count) => {
      if (count === 2) machine.files.delete('/s/held-7.json')
      if (count === 4) machine.live.delete(8)
    }
    const grant = await takeSlots(machine.host(1), paths, budget, demand({ min: 2, memoryBytes: 2 * GIB }))
    expect(machine.sleeps).toBe(4)
    expect(grant.slots).toBe(15)
    expect(machine.files.has('/s/held-8.json')).toBe(false)
    expect(machine.said[0]).toMatch(/^run-checks: waiting for 2 of 20 slots: 1 of 20 slots are free and it needs 2; position 1 of 1, 2 run\(s\) holding slots; waited 0 s/)
    expect(machine.said.at(-1)).toMatch(/: 1.0 GiB of memory is free and it needs 2.0 GiB;/)
  })

  it('serves requests first come, first served: a later small request waits behind an earlier one that does not fit', () => {
    const state = { holders: [], oldWaiting: [], waiting: [
      { file: 'a', pid: 1, want: 20, min: 20, memoryBytes: 0, disk: false, priority: 1 as const, label: '', since: 1 },
      { file: 'b', pid: 2, want: 2, min: 2, memoryBytes: 0, disk: false, priority: 1 as const, label: '', since: 2 },
    ] }
    const held = [{ file: 'h', pid: 9, slots: 4, memoryBytes: 0, disk: false, priority: 1 as const, label: '', since: 0, requested: 0 }]
    expect(decide({ ...state, holders: held }, 2, budget)).toEqual({ waits: 'the request of process 1 is ahead in the queue' })
    expect(decide({ ...state, holders: held }, 1, budget)).toEqual({ waits: '16 of 20 slots are free and it needs 20' })
    // Without the holder the earlier request starts first and keeps its slots; the later one waits for them.
    expect(decide(state, 2, budget)).toEqual({ waits: '0 of 20 slots are free and it needs 2' })
    expect(decide(state, 3, budget)).toEqual({ waits: 'its request is gone' })
  })

  it('lets a request that touches no disk pass one that waits only for a disk-heavy place, and makes a disk-heavy one wait', () => {
    const disk = { file: 'h', memoryBytes: 0, disk: true, priority: 1 as const, label: '', since: 0, requested: 0, slots: 2 }
    const request = (pid: number, extra: { disk: boolean, since: number }) => ({ file: String(pid), pid, want: 2, min: 2, memoryBytes: 0, priority: 1 as const, label: '', ...extra })
    const state = { oldWaiting: [], holders: [{ ...disk, pid: 8 }, { ...disk, pid: 9 }], waiting: [request(1, { disk: true, since: 1 }), request(2, { disk: false, since: 2 }), request(3, { disk: true, since: 3 })] }
    expect(decide(state, 1, budget)).toEqual({ waits: 'the 2 disk-heavy places are taken' })
    expect(decide(state, 2, budget)).toEqual({ slots: 2, memoryBytes: 2 * GIB })
    expect(decide(state, 3, budget)).toEqual({ waits: 'the request of process 1 waits ahead for a disk-heavy place' })
  })

  it('puts a trunk push ahead of waiting requests but behind the holders', async () => {
    const machine = new Machine()
    machine.hold(7, { slots: 19 })
    const order: number[] = []
    const lane = takeSlots(machine.host(1), paths, budget, demand({ min: 4 })).then(() => { order.push(1) })
    machine.time += 10
    const trunk = takeSlots(machine.host(2), paths, budget, demand({ min: 4, want: 4, priority: 0 })).then(() => { order.push(2) })
    machine.onSleep = (count) => {
      if (count === 3) machine.end(7)
      if (order.length === 1 && order[0] === 2) machine.end(2)
    }
    await Promise.all([lane, trunk])
    expect(order).toEqual([2, 1])
  })

  it('steps back when another run claimed in the same instant and the machine is overfilled', async () => {
    const machine = new Machine()
    const host = machine.host(1)
    const rename = machine.fs.rename
    let injected = false
    machine.fs.rename = (from, to) => {
      rename(from, to)
      if (!injected && to === '/s/held-1.json') {
        injected = true
        machine.hold(2, { slots: 10, requested: 0 })
      }
    }
    machine.onSleep = (count) => { if (count === 1) machine.live.delete(2) }
    const grant = await takeSlots(host, paths, budget, demand())
    expect(machine.sleeps).toBe(1)
    expect(grant.slots).toBe(15)
  })

  it('keeps its claim when a later claimant overfills the machine, which steps back instead', async () => {
    const machine = new Machine()
    const rename = machine.fs.rename
    let injected = false
    machine.fs.rename = (from, to) => {
      rename(from, to)
      if (!injected && to === '/s/held-1.json') {
        injected = true
        machine.hold(2, { slots: 10, requested: 5000 })
      }
    }
    await takeSlots(machine.host(1), paths, budget, demand())
    expect(machine.sleeps).toBe(0)
  })

  describe('a stale old-queue file whose process id is reused', () => {
    const state = (setup: (machine: Machine) => void) => {
      const machine = new Machine()
      machine.live.add(1)
      setup(machine)
      return readSlots(machine.host(1), paths)
    }

    it('is no holder when the process started after the ticket was written', () => {
      const result = state((machine) => {
        machine.live.add(50)
        machine.files.set('/q/1-000000000000005-50.held', '')
        machine.modified.set('/q/1-000000000000005-50.held', 100_000)
        machine.startedAt.set(50, 500_000)
      })
      expect(result.oldHolder).toBeUndefined()
    })

    it('is a holder when the process started before the ticket was written, or its time is unknown', () => {
      expect(state((machine) => {
        machine.live.add(50)
        machine.files.set('/q/1-000000000000005-50.held', '')
        machine.modified.set('/q/1-000000000000005-50.held', 500_000)
        machine.startedAt.set(50, 100_000)
      }).oldHolder).toBe(50)
      expect(state((machine) => {
        machine.live.add(50)
        machine.files.set('/q/1-000000000000005-50.held', '')
      }).oldHolder).toBe(50)
    })

    it('is no waiting ticket and no lock holder when the process is newer than the file', () => {
      const result = state((machine) => {
        machine.live.add(51)
        machine.live.add(52)
        machine.files.set('/q/1-000000000000006-51', '')
        machine.modified.set('/q/1-000000000000006-51', 100_000)
        machine.startedAt.set(51, 500_000)
        machine.files.set('/old.lock', '52')
        machine.modified.set('/old.lock', 100_000)
        machine.startedAt.set(52, 500_000)
      })
      expect(result.oldWaiting).toEqual([])
      expect(result.oldHolder).toBeUndefined()
    })

    it('is no holder when the id is a thread of another process', () => {
      const result = state((machine) => {
        machine.live.add(50)
        machine.threads.add(50)
        machine.files.set('/q/1-000000000000005-50.held', '')
      })
      expect(result.oldHolder).toBeUndefined()
    })

    it('removes a slot file without a start time that a newer process now carries, and keeps one with a matching start', () => {
      const machine = new Machine()
      machine.live.add(1)
      machine.live.add(60)
      machine.live.add(61)
      machine.hold(60)
      machine.modified.set('/s/held-60.json', 100_000)
      machine.startedAt.set(60, 500_000)
      machine.hold(61, { start: '7' })
      machine.starts.set(61, '7')
      machine.startedAt.set(61, 500_000)
      machine.modified.set('/s/held-61.json', 100_000)
      expect(readSlots(machine.host(1), paths).holders.map(holder => holder.pid)).toEqual([61])
      expect(machine.files.has('/s/held-60.json')).toBe(false)
    })
  })

  it('waits while an old worktree holds the previous queue or the lock, or arrived earlier in it, and ignores its own and dead ones', async () => {
    const machine = new Machine()
    machine.live.add(50)
    machine.live.add(51)
    machine.live.add(52)
    machine.files.set('/q/1-000000000000005-50.held', '')
    machine.files.set('/q/1-000000000000006-51', '')
    machine.files.set('/q/1-000000000009999-53', '')
    machine.files.set('/q/notes', '')
    machine.files.set('/old.lock', '52')
    machine.onSleep = (count) => {
      if (count === 1) machine.live.delete(50)
      if (count === 2) machine.live.delete(52)
      if (count === 3) machine.live.delete(51)
    }
    await takeSlots(machine.host(1), paths, budget, demand())
    expect(machine.sleeps).toBe(3)
    expect(machine.said.map(line => line.split(';')[0])).toEqual([
      'run-checks: waiting for 4 of 20 slots: an old worktree\'s run in process 50 holds the machine',
      'run-checks: waiting for 4 of 20 slots: an old worktree\'s run in process 52 holds the machine',
      'run-checks: waiting for 4 of 20 slots: an old worktree\'s run in process 51 arrived earlier and waits in the previous queue',
    ])
    const own = new Machine()
    own.files.set('/old.lock', '1')
    own.files.set('/q/1-000000000000001-1', '')
    await takeSlots(own.host(1), paths, budget, demand())
    expect(own.sleeps).toBe(0)
  })

  it('steps back when an old worktree takes the previous queue during the claim', async () => {
    const machine = new Machine()
    const rename = machine.fs.rename
    let appeared = false
    machine.fs.rename = (from, to) => {
      rename(from, to)
      if (!appeared && to === '/s/held-1.json') { appeared = true; machine.live.add(55); machine.files.set('/old.lock', '55') }
    }
    machine.onSleep = () => { machine.live.delete(55) }
    await takeSlots(machine.host(1), paths, budget, demand())
    expect(machine.sleeps).toBe(1)
  })

  it('repeats its position and the time it has waited every half minute, and releases every file when it ends', async () => {
    const machine = new Machine()
    machine.hold(7, { slots: 20 })
    machine.onSleep = (count) => { if (count === 45) machine.live.delete(7) }
    await takeSlots(machine.host(1), paths, budget, demand())
    expect(machine.said).toHaveLength(2)
    expect(machine.said[1]).toMatch(new RegExp(`waited ${String(WAIT_REPORT_MILLISECONDS / 1000)} s`))
    machine.end(1)
    expect([...machine.files.keys()]).toEqual([])
  })

  it('clamps the request to the machine and to at least one slot', async () => {
    const machine = new Machine()
    expect((await takeSlots(machine.host(1), paths, { ...budget, slots: 3 }, demand({ want: 0, min: 0 }))).slots).toBe(1)
  })
})

describe('the order of requests', () => {
  const request = (pid: number, extra: { min?: number, disk?: boolean, since?: number } = {}) => ({ file: String(pid), pid, want: extra.min ?? 2, min: extra.min ?? 2, memoryBytes: 0, disk: extra.disk ?? false, priority: 1 as const, label: '', since: extra.since ?? pid })

  it('holds back a later request that would fit behind an earlier one that does not, and counts disk places the earlier requests take', () => {
    expect(decide({ holders: [], oldWaiting: [], waiting: [request(1, { min: 30 }), request(2), request(3)] }, 3, budget)).toEqual({ waits: 'the request of process 1 is ahead in the queue' })
    const disk = { holders: [], oldWaiting: [], waiting: [request(1, { disk: true }), request(2, { disk: true }), request(3, { disk: true })] }
    expect(decide(disk, 3, budget)).toEqual({ waits: 'the 2 disk-heavy places are taken' })
  })

  it('keeps for an earlier request the whole grant it asks for, so a later one polling first cannot take it', () => {
    const big = (pid: number) => ({ ...request(pid, { min: 4, since: pid }), want: 20 })
    const state = { holders: [], oldWaiting: [], waiting: [big(1), big(2)] }
    // The first, with the second waiting behind it, leaves the reserve of 5 and the second's minimum of 4; the second
    // gets the 9 slots left.
    expect(decide(state, 1, budget)).toEqual({ slots: 11, memoryBytes: 11 * GIB })
    expect(decide(state, 2, budget)).toEqual({ slots: 9, memoryBytes: 9 * GIB })
  })

  it('orders requests of the same time by process id', () => {
    const machine = new Machine()
    const host = machine.host(1)
    for (const pid of [5, 4]) {
      machine.live.add(pid)
      machine.files.set(`/s/req-${String(pid)}.json`, JSON.stringify({ pid, want: 1, min: 1, memoryBytes: 0, disk: false, priority: 1, label: '', since: 7 }))
    }
    expect(readSlots(host, paths).waiting.map(each => each.pid)).toEqual([4, 5])
  })

  it('treats a file that vanished between the listing and the read as no request', () => {
    const machine = new Machine()
    const host = machine.host(1)
    machine.files.set('/s/req-gone.json', '{}')
    const read = machine.fs.read
    machine.fs.read = path => path === '/s/req-gone.json' ? undefined : read(path)
    expect(readSlots(host, paths).waiting).toEqual([])
    // Its process may have replaced it in the meantime, so the reader leaves the path alone.
    expect(machine.files.has('/s/req-gone.json')).toBe(true)
  })

  it('records its start time, and reclaims a holder whose process id a later process reuses', async () => {
    const machine = new Machine()
    machine.starts.set(1, '100')
    machine.hold(7, { slots: 20, start: 'before' })
    machine.starts.set(7, 'after')
    machine.hold(8, { slots: 1, start: '5' })
    machine.starts.set(8, '5')
    machine.hold(9, { slots: 1 })
    const host = machine.host(1)
    expect(readSlots(host, paths).holders.map(holder => holder.pid)).toEqual([8, 9])
    expect(machine.files.has('/s/held-7.json')).toBe(false)
    await takeSlots(host, paths, budget, demand({ want: 2, min: 2 }))
    expect(JSON.parse(machine.files.get('/s/held-1.json') ?? '{}')).toMatchObject({ pid: 1, start: '100' })
  })

  it('steps back when a claim in the same instant overfills the memory, and waits until it fits', async () => {
    const machine = new Machine()
    const rename = machine.fs.rename
    let injected = false
    machine.fs.rename = (from, to) => {
      rename(from, to)
      if (!injected && to === '/s/held-1.json') {
        injected = true
        machine.hold(2, { slots: 1, memoryBytes: 10 * GIB, requested: 0 })
      }
    }
    machine.onSleep = (count) => { if (count === 1) machine.live.delete(2) }
    // The request declares 11 GiB, so its grant and the 10 GiB holder overfill the 20 GiB budget.
    const grant = await takeSlots(machine.host(1), paths, budget, demand({ memoryBytes: 11 * GIB }))
    expect(machine.sleeps).toBe(1)
    expect(grant).toMatchObject({ slots: 15, memoryBytes: 11 * GIB })
  })

  it('keeps the claim of the lower process id when two claims carry the same request time', async () => {
    const machine = new Machine()
    const rename = machine.fs.rename
    let injected = false
    machine.fs.rename = (from, to) => {
      rename(from, to)
      if (!injected && to === '/s/held-1.json') {
        injected = true
        machine.hold(2, { slots: 10, requested: 1000 })
      }
    }
    await takeSlots(machine.host(1), paths, budget, demand())
    expect(machine.sleeps).toBe(0)
  })
})

describe('a run that starts beside a blocked head', () => {
  const small: SlotBudget = { slots: 16, memoryBytes: 16 * GIB, diskRuns: 2 }
  const request = (pid: number, extra: { min?: number, want?: number, memoryBytes?: number, disk?: boolean, since: number }) => ({ file: String(pid), pid, want: extra.want ?? extra.min ?? 2, min: extra.min ?? 2, memoryBytes: extra.memoryBytes ?? 0, disk: extra.disk ?? false, priority: 1 as const, label: '', since: extra.since })
  const holder = (pid: number, slots: number, since: number, extra: { memoryBytes?: number, requested?: number, priority?: 0 | 1, disk?: boolean } = {}) => ({ file: `h${String(pid)}`, pid, slots, memoryBytes: extra.memoryBytes ?? 0, disk: extra.disk ?? false, priority: extra.priority ?? 1, label: '', since, requested: extra.requested ?? since })
  const head = request(1, { min: 8, since: 10 })
  const waits = { waits: 'the request of process 1 is ahead in the queue' }

  it('starts two 2-slot requests behind an 8-slot head beside a 12-slot holder, and makes a third wait, each with its minimum', () => {
    const state = { oldWaiting: [], holders: [holder(9, 12, 0)], waiting: [head, request(2, { want: 4, since: 11 }), request(3, { since: 12 }), request(4, { since: 13 })] }
    expect(decide(state, 1, small)).toEqual({ waits: '4 of 16 slots are free and it needs 8' })
    expect(decide(state, 2, small)).toEqual({ slots: 2, memoryBytes: 2 * GIB })
    expect(decide(state, 3, small)).toEqual({ slots: 2, memoryBytes: 2 * GIB })
    expect(decide(state, 4, small)).toEqual(waits)
  })

  it('does not delay the head: runs granted after it began to wait never hold more than the machine less its minimum', () => {
    // 4 slots are free, but 6 are held by runs granted after the head waits and the head needs 8 of 16.
    const state = { oldWaiting: [], holders: [holder(9, 6, 0), holder(8, 6, 11)], waiting: [head, request(2, { since: 12 })] }
    expect(decide(state, 2, small)).toEqual({ slots: 2, memoryBytes: 2 * GIB })
    const full = { ...state, holders: [holder(9, 4, 0), holder(8, 6, 11)], waiting: [head, request(2, { since: 12 }), request(3, { since: 13 })] }
    // 6 late slots plus this one's 2 reach the 8 allowed; the next small request waits though 6 slots are free.
    expect(decide(full, 2, small)).toEqual({ slots: 2, memoryBytes: 2 * GIB })
    expect(decide(full, 3, small)).toEqual(waits)
    expect(decide({ ...full, holders: [holder(9, 4, 0), holder(8, 7, 11)] }, 2, small)).toEqual(waits)
    // Holders that were there before the head do not count against the bound.
    expect(decide({ ...full, holders: [holder(9, 4, 0), holder(8, 6, 5)] }, 3, small)).toEqual({ slots: 2, memoryBytes: 2 * GIB })
  })

  it('bounds the memory the same way against the head\'s need', () => {
    const memoryHead = request(1, { min: 2, memoryBytes: 10 * GIB, since: 10 })
    const state = { oldWaiting: [], holders: [holder(9, 2, 0, { memoryBytes: 8 * GIB }), holder(8, 2, 11, { memoryBytes: 3 * GIB })], waiting: [memoryHead, request(2, { memoryBytes: 3 * GIB, since: 12 }), request(3, { memoryBytes: 4 * GIB, since: 13 })] }
    // 16 - 10 = 6 GiB may be held by later runs: 3 GiB held and 3 GiB more fit, then 4 GiB more would not.
    expect(decide(state, 1, small)).toEqual({ waits: '5.0 GiB of memory is free and it needs 10.0 GiB' })
    expect(decide(state, 2, small)).toEqual({ slots: 2, memoryBytes: 3 * GIB })
    expect(decide(state, 3, small)).toEqual(waits)
  })

  it('starts a disk-heavy build beside a disk-heavy head that waits for memory, on a place the head does not need', () => {
    // The live case: a merge tier holds 5 slots, 12.3 GiB and a place of 3; the next merge tier waits for 12.3 GiB of the 20.
    const machine: SlotBudget = { slots: 18, memoryBytes: 20 * GIB, diskRuns: 3 }
    const tier = request(1, { min: 4, want: 18, memoryBytes: 12.3 * GIB, disk: true, since: 10 })
    const state = { oldWaiting: [], holders: [holder(9, 5, 0, { memoryBytes: 12.3 * GIB, disk: true })], waiting: [tier, request(2, { min: 4, memoryBytes: 5 * GIB, disk: true, since: 11 })] }
    expect(decide(state, 1, machine)).toEqual({ waits: '7.7 GiB of memory is free and it needs 12.3 GiB' })
    expect(decide(state, 2, machine)).toEqual({ slots: 4, memoryBytes: 5 * GIB })
  })

  it('makes a second disk-heavy request wait when it would take the place the head needs, though one is free', () => {
    // Three places: a late run holds one and the build starts on the second; the third is the head's, so the setup waits.
    const machine: SlotBudget = { slots: 18, memoryBytes: 20 * GIB, diskRuns: 3 }
    const tier = request(1, { min: 4, memoryBytes: 12 * GIB, disk: true, since: 10 })
    const holders = [holder(9, 4, 0, { memoryBytes: 10 * GIB }), holder(8, 2, 12, { memoryBytes: GIB, disk: true })]
    const state = { oldWaiting: [], holders, waiting: [tier, request(2, { min: 2, memoryBytes: 2 * GIB, disk: true, since: 11 }), request(3, { min: 2, memoryBytes: GIB, disk: true, since: 13 })] }
    expect(decide(state, 2, machine)).toEqual({ slots: 2, memoryBytes: 2 * GIB })
    expect(decide(state, 3, machine)).toEqual(waits)
    // The same request starts beside a head that needs no place, until the places run out.
    const plainHead = { ...state, waiting: [{ ...tier, disk: false }, ...state.waiting.slice(1)] }
    expect(decide(plainHead, 3, machine)).toEqual({ slots: 2, memoryBytes: GIB })
    const full = { ...plainHead, waiting: [...plainHead.waiting, request(4, { min: 2, memoryBytes: GIB, disk: true, since: 14 })] }
    expect(decide(full, 4, machine)).toEqual(waits)
  })

  it('keeps a disk-heavy request behind an earlier one that waits for a place, and behind an older ticket of the previous queue', () => {
    const machine: SlotBudget = { slots: 18, memoryBytes: 20 * GIB, diskRuns: 2 }
    // Both places are held from before; the first request fits but for a place, the head waits for memory.
    const holders = [holder(9, 2, 0, { memoryBytes: 6 * GIB, disk: true }), holder(8, 2, 0, { memoryBytes: 6 * GIB, disk: true })]
    const forPlace = request(5, { min: 2, memoryBytes: GIB, disk: true, since: 9 })
    const tier = request(1, { min: 4, memoryBytes: 12 * GIB, since: 10 })
    const late = request(2, { min: 2, memoryBytes: GIB, disk: true, since: 11 })
    expect(decide({ oldWaiting: [], holders, waiting: [forPlace, tier, late] }, 2, machine)).toEqual(waits)
    // A free place with an older ticket waiting in the previous queue: the old ticket goes first, as before.
    const ticket = { pid: 77, priority: 1 as const, since: 5 }
    const tierState = { oldWaiting: [ticket], holders: [holder(9, 5, 0, { memoryBytes: 12 * GIB, disk: true })], waiting: [tier, late] }
    expect(decide(tierState, 2, machine)).toEqual({ waits: 'an old worktree\'s run in process 77 arrived earlier and waits in the previous queue' })
    expect(decide({ ...tierState, oldWaiting: [] }, 2, machine)).toEqual({ slots: 2, memoryBytes: GIB })
  })

  it('bounds a run that would start beside them by every waiting request ahead of it, not only the first', () => {
    // A holds 10 of 16; H1 needs 8 and H2 needs 14, both blocked; B, after both, needs 6.
    const second = request(2, { min: 14, since: 11 })
    const state = { oldWaiting: [], holders: [holder(9, 10, 0)], waiting: [head, second, request(3, { min: 6, since: 12 })] }
    // B fits H1's bound (6 <= 16 - 8) but not H2's (6 > 16 - 14): started, it would hold 6 when A and H1 have finished and H2
    // needs 14 of the 16.
    expect(decide(state, 3, small)).toEqual(waits)
    // Two slots leave H2 its 14 once the runs ahead of it finish, so a 2-slot request starts.
    expect(decide({ ...state, waiting: [head, second, request(3, { since: 12 })] }, 3, small)).toEqual({ slots: 2, memoryBytes: 2 * GIB })
    // Once H1 holds, H2 is the first blocked request and B still waits for it.
    expect(decide({ ...state, holders: [holder(1, 8, 20, { requested: 10 })], waiting: [second, request(3, { min: 6, since: 12 })] }, 3, small)).toEqual({ waits: 'the request of process 2 is ahead in the queue' })
  })

  it('counts against each waiting request the runs granted after it asked, each with its own sum', () => {
    const first = request(1, { min: 6, since: 10 })
    const second = request(2, { min: 12, since: 20 })
    const later = (requested: number) => holder(8, 2, requested)
    const ask = (min: number) => ({ oldWaiting: [], holders: [holder(9, 9, 0), later(15)], waiting: [first, second, request(3, { min, since: 30 })] })
    // 5 of 16 are free, so neither waiting request fits. The 2-slot run granted at 15 came after the first asked and before
    // the second: late for the first only. 4 more slots leave the first its 6 (2 + 4 <= 10) and the second its 12 (0 + 4 <= 4).
    expect(decide(ask(4), 3, small)).toEqual({ slots: 4, memoryBytes: 4 * GIB })
    // Granted at 25, after both asked, it is late for the second too, and 4 more would leave it only 10.
    expect(decide({ ...ask(4), holders: [holder(9, 9, 0), later(25)] }, 3, small)).toEqual(waits)
    expect(decide({ ...ask(2), holders: [holder(9, 9, 0), later(25)] }, 3, small)).toEqual({ slots: 2, memoryBytes: 2 * GIB })
  })

  it('bounds it by a request of older code waiting ahead, which fits but is not counted on to start', () => {
    // H1 waits for memory; X, of older code, fits but this code does not count on it to start beside the head, so it
    // waits ahead too. Y's 9 slots leave H1 its 2 but not X its 8.
    const memoryHead = request(1, { min: 2, memoryBytes: 12 * GIB, since: 10 })
    const older = { ...request(2, { min: 8, since: 11 }), oldRule: true as const }
    const state = { oldWaiting: [], holders: [holder(9, 6, 0, { memoryBytes: 6 * GIB })], waiting: [memoryHead, older, request(3, { min: 9, memoryBytes: GIB, since: 12 })] }
    expect(decide(state, 3, small)).toEqual(waits)
    expect(decide({ ...state, waiting: [memoryHead, older, request(3, { min: 8, memoryBytes: GIB, since: 12 })] }, 3, small)).toEqual({ slots: 8, memoryBytes: GIB })
  })

  it('bounds the memory and the disk-heavy places by each waiting request\'s own need', () => {
    // H1 needs 8 slots and 8 GiB; H2 needs 2 slots and 13 GiB, so 3 GiB may be held by later runs while H2 waits.
    const memoryState = { oldWaiting: [], holders: [holder(9, 10, 0, { memoryBytes: 10 * GIB })], waiting: [head, request(2, { min: 2, memoryBytes: 13 * GIB, since: 11 }), request(3, { memoryBytes: 4 * GIB, since: 12 })] }
    expect(decide(memoryState, 3, small)).toEqual(waits)
    expect(decide({ ...memoryState, waiting: [head, request(2, { min: 2, memoryBytes: 13 * GIB, since: 11 }), request(3, { memoryBytes: 3 * GIB, since: 12 })] }, 3, small)).toEqual({ slots: 2, memoryBytes: 3 * GIB })
    // H1 needs no disk-heavy place, H2 needs one, and a disk-heavy run granted after both asked holds one of the two: a
    // further disk-heavy run would leave H2 none when the runs ahead of it finish.
    const diskState = { oldWaiting: [], holders: [holder(9, 10, 0), holder(8, 2, 25, { disk: true })], waiting: [head, request(2, { min: 6, disk: true, since: 20 }), request(3, { disk: true, since: 30 })] }
    expect(decide(diskState, 3, small)).toEqual(waits)
    expect(decide({ ...diskState, waiting: [head, request(2, { min: 6, disk: true, since: 20 }), request(3, { since: 30 })] }, 3, small)).toEqual({ slots: 2, memoryBytes: 2 * GIB })
  })

  it('starts the head as soon as the earlier holder leaves, with the backfilled runs still holding', () => {
    const state = { oldWaiting: [], holders: [holder(9, 12, 0)], waiting: [head, request(2, { since: 11 }), request(3, { since: 12 })] }
    const backfilled = [holder(2, 2, 13), holder(3, 2, 14)]
    expect(decide({ ...state, holders: [holder(9, 12, 0), ...backfilled], waiting: [head] }, 1, small)).toEqual({ waits: '0 of 16 slots are free and it needs 8' })
    expect(decide({ ...state, holders: backfilled, waiting: [head] }, 1, small)).toEqual({ slots: 8, memoryBytes: 8 * GIB })
  })

  it('leaves requests ahead of the head as they were, and counts only the later ones against the bound', () => {
    const state = { oldWaiting: [], holders: [holder(9, 10, 0)], waiting: [request(2, { since: 5 }), head, request(3, { since: 12 })] }
    // The earlier small request starts as it always did; the head waits for slots; the later one backfills beside both.
    expect(decide(state, 2, small)).toEqual({ slots: 2, memoryBytes: 2 * GIB })
    expect(decide(state, 3, small)).toEqual({ slots: 2, memoryBytes: 2 * GIB })
    // A grant the earlier request takes is not late: the head waits for it in any case. 16 less the head's 10 leaves 6
    // for later runs, and the two later 2-slot requests fit in the 4 slots the earlier one leaves free.
    const wideHead = request(1, { min: 10, since: 10 })
    const wide = { ...state, holders: [holder(9, 8, 0)], waiting: [request(2, { min: 4, since: 5 }), wideHead, request(3, { since: 12 }), request(4, { since: 13 }), request(5, { since: 14 })] }
    expect(decide(wide, 2, small)).toEqual({ slots: 4, memoryBytes: 4 * GIB })
    expect(decide(wide, 3, small)).toEqual({ slots: 2, memoryBytes: 2 * GIB })
    expect(decide(wide, 4, small)).toEqual({ slots: 2, memoryBytes: 2 * GIB })
    expect(decide(wide, 5, small)).toEqual(waits)
    // The same earlier run, once granted, holds since after the head began to wait; its request is still ahead.
    expect(decide({ ...wide, holders: [holder(9, 8, 0), holder(2, 4, 11, { requested: 5 })], waiting: [wideHead, request(3, { since: 12 }), request(4, { since: 13 })] }, 4, small)).toEqual({ slots: 2, memoryBytes: 2 * GIB })
  })

  it('counts a holder late when it was queued after the head and granted after the head began to wait', () => {
    // A merge tier that asked before the head and was granted after it began to wait holds 10.5 GiB; with 8 slots and
    // 3.5 GiB free, a 2-slot, 3 GiB request behind a 10.5 GiB head starts, since it delays the head by nothing.
    const machine: SlotBudget = { slots: 18, memoryBytes: 20 * GIB, diskRuns: 2 }
    const deps = request(1, { min: 4, memoryBytes: 10.5 * GIB, since: 7315 })
    const agentsMd = holder(7, 4, 9655, { memoryBytes: 10.5 * GIB, requested: 7000 })
    const state = { oldWaiting: [], holders: [holder(9, 6, 0, { memoryBytes: 6 * GIB }), agentsMd], waiting: [deps, request(2, { memoryBytes: 3 * GIB, since: 9700 })] }
    expect(decide(state, 1, machine)).toEqual({ waits: '3.5 GiB of memory is free and it needs 10.5 GiB' })
    expect(decide(state, 2, machine)).toEqual({ slots: 2, memoryBytes: 3 * GIB })
    // A true backfill, a run whose request came after the head's, still counts. 6 GiB held from before and 5 GiB held by
    // the backfill leave 9 GiB free, but the head can spare 9.5 GiB to later runs and 5 are taken, so a 6 GiB request
    // waits; were the 5 GiB run queued before the head, it would start.
    const later = { oldWaiting: [], holders: [holder(9, 6, 0, { memoryBytes: 6 * GIB }), holder(2, 2, 9701, { memoryBytes: 5 * GIB, requested: 9700 })], waiting: [deps, request(3, { memoryBytes: 6 * GIB, since: 9800 })] }
    expect(decide(later, 3, machine)).toEqual(waits)
    expect(decide({ ...later, holders: [holder(9, 6, 0, { memoryBytes: 6 * GIB }), holder(2, 2, 9701, { memoryBytes: 5 * GIB, requested: 7000 })] }, 3, machine)).toEqual({ slots: 2, memoryBytes: 6 * GIB })
    // A trunk push that asked after the head went ahead of it in the queue, so its 6 GiB is not late: a 4 GiB request
    // starts beside it, where counting the trunk run would leave 3.5 GiB for later runs.
    const trunk = holder(8, 2, 9702, { memoryBytes: 6 * GIB, requested: 9690, priority: 0 })
    const withTrunk = { oldWaiting: [], holders: [holder(9, 2, 0, { memoryBytes: 4 * GIB }), trunk], waiting: [deps, request(4, { memoryBytes: 4 * GIB, since: 9800 })] }
    expect(decide(withTrunk, 4, machine)).toEqual({ slots: 2, memoryBytes: 4 * GIB })
    // Behind a trunk head, a lane run that held before the trunk push asked is not late: the head gets its 8 GiB back when
    // it finishes, so a 3 GiB lane request starts in the 6 GiB the 14 GiB head can spare.
    const trunkHead = { ...request(5, { min: 4, memoryBytes: 14 * GIB, since: 200 }), priority: 0 as const }
    const beforeTrunk = { oldWaiting: [], holders: [holder(9, 4, 100, { memoryBytes: 8 * GIB, requested: 50 })], waiting: [trunkHead, request(6, { memoryBytes: 3 * GIB, since: 300 })] }
    expect(decide(beforeTrunk, 5, machine)).toEqual({ waits: '12.0 GiB of memory is free and it needs 14.0 GiB' })
    expect(decide(beforeTrunk, 6, machine)).toEqual({ slots: 2, memoryBytes: 3 * GIB })
    // A lane run granted beside the waiting trunk head is late, and a further 4 GiB request would pass the 6 GiB.
    const besideTrunk = { ...beforeTrunk, holders: [holder(9, 4, 100, { memoryBytes: 5 * GIB, requested: 50 }), holder(6, 2, 301, { memoryBytes: 3 * GIB, requested: 300 })], waiting: [trunkHead, request(7, { memoryBytes: 4 * GIB, since: 400 })] }
    expect(decide(besideTrunk, 7, machine)).toEqual({ waits: 'the request of process 5 is ahead in the queue' })
  })

  it('breaks a tie of request times by process id, as the queue orders them, and counts a grant in the head\'s millisecond', () => {
    // The head (process 5) asked at 7315 for 10.5 GiB; 6 GiB is held from before. A 5 GiB holder that asked in the same
    // millisecond is queued behind the head when its process id is higher, so it is late and a 6 GiB request waits; with
    // a lower id it is queued ahead and the request starts.
    const machine: SlotBudget = { slots: 18, memoryBytes: 20 * GIB, diskRuns: 2 }
    const tiedHead = request(5, { min: 4, memoryBytes: 10.5 * GIB, since: 7315 })
    const tied = (pid: number, since: number) => ({ oldWaiting: [], holders: [holder(9, 6, 0, { memoryBytes: 6 * GIB }), holder(pid, 2, since, { memoryBytes: 5 * GIB, requested: 7315 })], waiting: [tiedHead, request(3, { memoryBytes: 6 * GIB, since: 9800 })] })
    const waitsForHead = { waits: 'the request of process 5 is ahead in the queue' }
    expect(decide(tied(6, 7400), 3, machine)).toEqual(waitsForHead)
    expect(decide(tied(4, 7400), 3, machine)).toEqual({ slots: 2, memoryBytes: 6 * GIB })
    // A run queued behind the head and granted in the very millisecond the head asked counts as late, the safe side.
    expect(decide(tied(6, 7315), 3, machine)).toEqual(waitsForHead)
  })

  it('keeps no room for a request of older code that would start beside the head, and keeps it for one of this code', () => {
    // Behind the 8-slot head 4 slots are free: the two 2-slot requests of this code take them and a third waits. A request
    // without this rule's mark may never start there, so no room is kept for it; it counts as waiting ahead, so the requests
    // behind it are held only to its bound against the whole machine.
    const state = { oldWaiting: [], holders: [holder(9, 12, 0)], waiting: [head, request(2, { since: 11 }), request(3, { since: 12 }), request(4, { since: 13 })] }
    expect(decide(state, 4, small)).toEqual(waits)
    const older = { ...state, waiting: state.waiting.map(each => each.pid === 2 ? { ...each, oldRule: true as const } : each) }
    expect(decide(older, 4, small)).toEqual({ slots: 2, memoryBytes: 2 * GIB })
    // The older request itself is decided by this code's rule when it asks here; its own code decides for it otherwise.
    expect(decide(older, 2, small)).toEqual({ slots: 2, memoryBytes: 2 * GIB })
  })

  it('takes a free place off the walk for each disk-heavy run that starts beside a head that needs none', () => {
    // A run ahead holds one of three places: two disk-heavy requests start beside the head on the others, and a third waits
    // because no place is left, though the late runs' places would still be within the bound.
    const machine: SlotBudget = { slots: 18, memoryBytes: 20 * GIB, diskRuns: 3 }
    const tier = request(1, { min: 4, memoryBytes: 12 * GIB, since: 10 })
    const holders = [holder(9, 4, 0, { memoryBytes: 10 * GIB, disk: true })]
    const disky = (pid: number, since: number) => request(pid, { min: 2, memoryBytes: GIB, disk: true, since })
    const state = { oldWaiting: [], holders, waiting: [tier, disky(2, 11), disky(3, 12), disky(4, 13)] }
    expect(decide(state, 3, machine)).toEqual({ slots: 2, memoryBytes: GIB })
    expect(decide(state, 4, machine)).toEqual(waits)
  })

  it('starts a disk-heavy head on the place the late runs left it once the run ahead leaves', () => {
    const machine: SlotBudget = { slots: 18, memoryBytes: 20 * GIB, diskRuns: 3 }
    const tier = request(1, { min: 4, memoryBytes: 12 * GIB, disk: true, since: 10 })
    const late = [holder(7, 2, 11, { memoryBytes: GIB, disk: true }), holder(8, 2, 12, { memoryBytes: GIB, disk: true })]
    const ahead = holder(9, 4, 0, { memoryBytes: 10 * GIB, disk: true })
    expect(decide({ oldWaiting: [], holders: [ahead, ...late], waiting: [tier] }, 1, machine)).toEqual({ waits: '8.0 GiB of memory is free and it needs 12.0 GiB' })
    expect(decide({ oldWaiting: [], holders: late, waiting: [tier] }, 1, machine)).toMatchObject({ memoryBytes: 12 * GIB })
  })

  it('grants a backfilled request through takeSlots, and the head then waits only for the earlier holder', async () => {
    const machine = new Machine()
    machine.hold(7, { slots: 12 })
    const headHost = machine.host(1)
    const headRun = takeSlots(headHost, paths, small, demand({ want: 8, min: 8 }))
    machine.time += 10
    const grant = await takeSlots(machine.host(2), paths, small, demand({ want: 4, min: 2 }))
    expect(grant.slots).toBe(2)
    machine.onSleep = (count) => { if (count === 3) machine.end(7) }
    expect((await headRun).slots).toBe(8)
    expect(machine.files.has('/s/held-2.json')).toBe(true)
  })
})

describe('a head that has waited long', () => {
  // The devbox's budget, as on the night of #487.
  const devbox: SlotBudget = { slots: 18, memoryBytes: 21 * GIB, diskRuns: 3 }
  const MINUTE = 60_000
  const request = (pid: number, since: number, extra: { min?: number, memoryBytes?: number, disk?: boolean } = {}): SlotRequest => ({ file: String(pid), pid, want: extra.min ?? 2, min: extra.min ?? 2, memoryBytes: extra.memoryBytes ?? 0, disk: extra.disk ?? false, priority: 1, label: '', since })
  const holder = (pid: number, slots: number, memoryBytes: number, since: number, disk = false): SlotHolder => ({ file: `h${String(pid)}`, pid, slots, memoryBytes, disk, priority: 1, label: '', since, requested: since })

  /**
   * The sequence of #487: a long run holds 6 slots and 8 GiB all along, and 2-slot runs of 2.5 GiB ask one a minute and
   * run 3 minutes each once granted, two of them running when a 4-slot, disk-heavy push that needs 10 GiB asks at minute 1.
   * 13 GiB is free beside the long run, so the push gets in only while at most one small run holds.
   * @param minutes - how long to play it.
   * @returns the minute the push was granted, or undefined when it never was.
   */
  function play(minutes: number): number | undefined {
    const fault = holder(9, 6, 8 * GIB, 0)
    const push = request(1, MINUTE, { min: 4, memoryBytes: 10 * GIB, disk: true })
    let running: { readonly holder: SlotHolder, readonly ends: number }[] = [-1, 0].map(start => ({ holder: holder(200 + start, 2, 2.5 * GIB, start * MINUTE), ends: (start + 3) * MINUTE }))
    let waiting: SlotRequest[] = []
    for (let minute = 1; minute <= minutes; minute += 1) {
      const now = minute * MINUTE
      running = running.filter(run => run.ends > now)
      waiting.push(request(100 + minute, now, { memoryBytes: 2.5 * GIB }))
      const state = (): SlotState => ({ oldWaiting: [], holders: [fault, ...running.map(run => run.holder)], waiting: [push, ...waiting], now: () => now })
      if ('slots' in decide(state(), push.pid, devbox)) return minute
      for (const small of [...waiting]) {
        const decision = decide(state(), small.pid, devbox)
        if (!('slots' in decision)) continue
        running.push({ holder: holder(small.pid, decision.slots, decision.memoryBytes, now), ends: now + 3 * MINUTE })
        waiting = waiting.filter(each => each !== small)
      }
    }
    return undefined
  }

  it('gets in once later runs stop starting beside it, where they used to keep it out for the whole hour', () => {
    // Under the bounds alone a small run starts beside the push each minute, so two or three always hold 5 GiB or more.
    const granted = play(60)
    expect(granted).toBeDefined()
    // It waits at most the threshold, then the 3 minutes the last run started beside it takes, and the poll's minute.
    expect(granted).toBeLessThanOrEqual(1 + 5 + 3 + 1)
  })

  it('stops starting later runs beside a request that has waited past the threshold, and says why', () => {
    const fault = holder(9, 6, 8 * GIB, 0)
    const push = request(1, 1000, { min: 4, memoryBytes: 10 * GIB, disk: true })
    const late = holder(8, 2, 4 * GIB, 2000)
    const state = (now: number): SlotState => ({ oldWaiting: [], holders: [fault, late], waiting: [push, request(2, now)], now: () => now })
    // Free: 10 slots and 9 GiB, short of the push's 10; a 2-slot run fits beside it within the bounds (4 + 2.3 of 11 GiB).
    expect(decide(state(1000 + HEAD_WAIT_MILLISECONDS - 1), 2, devbox)).toEqual({ slots: 2, memoryBytes: 2 * (21 * GIB / 18) })
    expect(decide(state(1000 + HEAD_WAIT_MILLISECONDS), 2, devbox)).toEqual({ waits: `the request of process 1 has waited ${String(HEAD_WAIT_MILLISECONDS / 1000)} s ahead in the queue, so nothing more starts beside it until it does` })
    // A request ahead of the long-waiting one is not beside it, and starts as before.
    expect(decide({ ...state(1000 + HEAD_WAIT_MILLISECONDS), waiting: [request(3, 500), push] }, 3, devbox)).toMatchObject({ slots: 2 })
    // A state read without the time keeps the bounds alone.
    expect(decide({ oldWaiting: [], holders: [fault, late], waiting: [push, request(2, 10 * HEAD_WAIT_MILLISECONDS)] }, 2, devbox)).toMatchObject({ slots: 2 })
  })

  it('reads the time with the state, so takeSlots applies the threshold', () => {
    const machine = new Machine()
    expect(readSlots(machine.host(1), paths).now?.()).toBe(machine.time)
  })
})

describe('a claim that overfills the machine', () => {
  const holder = (pid: number, requested: number, extra: Partial<{ slots: number, memoryBytes: number, disk: boolean, priority: 0 | 1 }> = {}) => ({ pid, slots: 1, memoryBytes: GIB, disk: false, priority: 1 as const, label: '', since: 0, requested, file: `held-${String(pid)}.json`, ...extra })

  it('gives back the latest grant among the holders of each overfilled resource, and no other', () => {
    const memory = { waiting: [], oldWaiting: [], holders: [holder(1, 0, { memoryBytes: 15 * GIB }), holder(2, 5, { memoryBytes: 10 * GIB })] }
    expect([stepsBack(memory, 1, budget), stepsBack(memory, 2, budget)]).toEqual([false, true])
    const disk = { waiting: [], oldWaiting: [], holders: [holder(1, 0, { disk: true }), holder(2, 5, { disk: true }), holder(3, 7, { disk: true }), holder(4, 9)] }
    expect([1, 2, 3, 4].map(pid => stepsBack(disk, pid, budget))).toEqual([false, false, true, false])
    const slots = { waiting: [], oldWaiting: [], holders: [holder(1, 0, { slots: 15 }), holder(2, 5, { slots: 15, priority: 0 })] }
    expect([stepsBack(slots, 1, budget), stepsBack(slots, 2, budget)]).toEqual([true, false])
    const fits = { waiting: [], oldWaiting: [], holders: [holder(1, 0, { slots: 10, disk: true }), holder(2, 5, { slots: 10, disk: true })] }
    expect([stepsBack(fits, 1, budget), stepsBack(fits, 2, budget)]).toEqual([false, false])
    expect(stepsBack({ ...fits, oldHolder: 9 }, 1, budget)).toBe(true)
  })
})

describe('the previous queue', () => {
  it('holds a waiting ticket there while the request waits, so an old run that arrived later waits behind it, and holds it once granted', async () => {
    const machine = new Machine()
    machine.hold(7, { slots: 20 })
    let seen: string[] = []
    machine.onSleep = (count) => {
      if (count === 1) seen = machine.fs.list('/q')
      if (count === 2) machine.live.delete(7)
    }
    await takeSlots(machine.host(1), paths, budget, demand())
    expect(seen).toEqual(['1-000000000001000-1'])
    expect(machine.fs.list('/q')).toEqual(['1-000000000001000-1.held'])
  })

  it('does not count a new run\'s ticket there as an old run\'s', () => {
    const machine = new Machine()
    const host = machine.host(1)
    machine.live.add(2)
    machine.files.set('/s/req-2.json', JSON.stringify({ pid: 2, want: 1, min: 1, memoryBytes: 0, disk: false, priority: 1, label: '', since: 5 }))
    machine.files.set('/q/1-000000000000005-2', '')
    expect(readSlots(host, paths).oldWaiting).toEqual([])
  })
})

describe('the files', () => {
  it('ignore a file being written, and remove one that is not a request or a holder and one of a dead process', () => {
    const machine = new Machine()
    const host = machine.host(1)
    machine.files.set('/s/req-x.json.tmp', '{')
    machine.files.set('/s/held-x.json.tmp', '{')
    machine.files.set('/s/req-bad.json', '{')
    machine.files.set('/s/held-bad.json', JSON.stringify({ pid: 3 }))
    machine.files.set('/s/req-dead.json', JSON.stringify({ pid: 4, want: 1, min: 1, memoryBytes: 0, disk: false, priority: 1, label: '', since: 0 }))
    machine.files.set('/s/other', '')
    const state = readSlots(host, paths)
    expect(state).toEqual({ waiting: [], holders: [], oldWaiting: [], now: expect.any(Function) })
    expect([...machine.files.keys()].sort()).toEqual(['/s/held-x.json.tmp', '/s/other', '/s/req-x.json.tmp'])
  })

  it('describe the holders and the waiting requests for --queue', () => {
    const lines = describeSlots({
      holders: [{ file: 'h', pid: 7, slots: 15, memoryBytes: 2 * GIB, disk: true, priority: 0, label: 'trunk: tests:fork', since: 1000, requested: 0 }],
      waiting: [{ file: 'r', pid: 8, want: 20, min: 4, memoryBytes: 0, disk: true, priority: 1, label: 'lane: gates', since: 2000 }, { file: 's', pid: 9, want: 2, min: 2, memoryBytes: 0, disk: false, priority: 0, label: 'with-slots: tsc', since: 3000 }],
      oldHolder: 5,
      oldWaiting: [{ pid: 6, priority: 1, since: 0 }],
    }, budget, 61_000)
    expect(lines).toEqual([
      'slots: 15 of 20 held, 2 disk-heavy places, 20.0 GiB of memory; 2 waiting',
      '  an old worktree\'s run in process 5 holds the whole machine',
      '  1 run(s) of old worktrees wait in the previous queue',
      '  holding: process 7, 15 slots, 2.0 GiB, disk-heavy, trunk, for 60 s: trunk: tests:fork',
      '  waiting 1: process 8, 4-20 slots, disk-heavy, for 59 s: lane: gates',
      '  waiting 2: process 9, 2-2 slots, trunk, for 58 s: with-slots: tsc',
    ])
    expect(describeSlots({ holders: [{ file: 'h', pid: 7, slots: 1, memoryBytes: 0, disk: false, priority: 1, label: 'x', since: 0, requested: 0 }], waiting: [], oldWaiting: [] }, budget, 0)[1]).toBe('  holding: process 7, 1 slots, 0.0 GiB, for 0 s: x')
  })

  it('shows how the budget was derived, so a person can see where the figures came from', () => {
    const lines = describeSlots({ holders: [], waiting: [], oldWaiting: [] }, budget, 0, { machineBytes: 23 * GIB, headroomBytes: Math.floor(23 * GIB / 8), cpus: 12, overrides: [], rotational: false })
    // The budget is the test's own 20 GiB, not the 23 GiB less the headroom: the line reports the figures it is given.
    expect(lines[1]).toBe('  budget: 12 CPUs, 23.0 GiB of memory less 2.9 GiB of headroom is 20.0 GiB, 2 disk-heavy places (a disk that reports no seek cost)')
    // Each variable that overrode a measured figure is named with its value.
    const overridden = describeSlots({ holders: [], waiting: [], oldWaiting: [] }, budget, 0, { machineBytes: 23 * GIB, headroomBytes: 3 * GIB, cpus: 12, overrides: ['DELORUN_CHECKS_SLOTS=9', 'DELORUN_CHECKS_MEMORY_GIB=20'], rotational: true })
    expect(overridden[1]).toBe('  budget: 12 CPUs, 23.0 GiB of memory less 3.0 GiB of headroom is 20.0 GiB, 2 disk-heavy places (a spinning disk); overridden by DELORUN_CHECKS_SLOTS=9, DELORUN_CHECKS_MEMORY_GIB=20')
    // A machine that reports no disk says so rather than guessing one.
    expect(describeSlots({ holders: [], waiting: [], oldWaiting: [] }, budget, 0, { machineBytes: 23 * GIB, headroomBytes: 3 * GIB, cpus: 12, overrides: [] })[1]).toContain('(no disk reported)')
  })

  it('hand a grant to the re-executed run and refuse a malformed one', () => {
    const grant: SlotGrant = { slots: 6, memoryBytes: 5.5 * GIB, waitedMs: 1234.4 }
    expect(grantFromEnv(grantToEnv(grant))).toEqual({ slots: 6, memoryBytes: Math.round(5.5 * GIB), waitedMs: 1234 })
    expect(grantFromEnv(undefined)).toBeUndefined()
    expect(() => grantFromEnv('0:1:1')).toThrow('DELORUN_CHECKS_GRANT must be')
    expect(() => grantFromEnv('six')).toThrow('DELORUN_CHECKS_GRANT must be')
  })
})

describe('a machine hold', () => {
  const small: SlotBudget = { slots: 16, memoryBytes: 16 * GIB, diskRuns: 2 }
  const hold = (machine: Machine, fields: Record<string, unknown> = {}): void => {
    machine.files.set('/s/hold.json', JSON.stringify({ reason: 'cleanup', since: 500, allow: [], ...fields }))
  }
  /** A waiting request written by hand, as another run would. */
  const ask = (machine: Machine, pid: number, fields: { cwd?: string, since?: number, priority?: 0 | 1, min?: number, want?: number } = {}): void => {
    const priority = fields.priority ?? 1
    const since = fields.since ?? 1000
    machine.live.add(pid)
    const { cwd, ...rest } = fields
    if (cwd !== undefined) machine.files.set(`/s/cwd-${String(pid)}.json`, JSON.stringify({ pid, cwd }))
    machine.files.set(`/s/req-${String(priority)}-${String(since).padStart(15, '0')}-${String(pid)}.json`, JSON.stringify({ pid, want: 4, min: 4, memoryBytes: 0, disk: false, label: 'x', ...rest, priority, since }))
  }
  const decision = (machine: Machine, pid: number, within: SlotBudget = budget) => decide(readSlots(machine.host(pid), paths), pid, within)

  it('makes a request that fits wait with the reason, and grants the same request when the hold is removed', async () => {
    const machine = new Machine()
    hold(machine, { reason: 'tests are running' })
    machine.onSleep = (count) => { if (count === 3) machine.files.delete('/s/hold.json') }
    const grant = await takeSlots(machine.host(1), paths, budget, demand({ want: 2, min: 2 }))
    expect(grant.slots).toBe(2)
    expect(grant.waitedMs).toBe(3000)
    expect(machine.said).toHaveLength(1)
    expect(machine.said[0]).toContain('waiting for 2 of 20 slots: machine held: tests are running; position 1 of 1, 0 run(s) holding slots')
  })

  it('records the working directory beside the request, not in it, and removes it on the grant', async () => {
    const machine = new Machine()
    hold(machine)
    let request: unknown
    let sidecar: unknown
    machine.onSleep = () => {
      request = JSON.parse(machine.files.get('/s/req-1-000000000001000-1.json') ?? '{}')
      sidecar = JSON.parse(machine.files.get('/s/cwd-1.json') ?? '{}')
      machine.files.delete('/s/hold.json')
    }
    await takeSlots(machine.host(1), paths, budget, demand({ cwd: '/w/a/sub' }))
    expect(request).not.toHaveProperty('cwd')
    expect(sidecar).toMatchObject({ pid: 1, cwd: '/w/a/sub' })
    expect(machine.files.has('/s/cwd-1.json')).toBe(false)
    expect(machine.files.has('/s/held-1.json')).toBe(true)
  })

  it('keeps a new request file for a reader of the previous request format, which rejects an unknown key', async () => {
    const Previous = z.strictObject({ pid: z.number().int(), start: z.string().optional(), want: z.number().int().positive(), min: z.number().int().positive(), memoryBytes: z.number().nonnegative(), disk: z.boolean(), priority: z.union([z.literal(0), z.literal(1)]), label: z.string(), since: z.number() })
    const machine = new Machine()
    hold(machine)
    const seen: boolean[] = []
    machine.onSleep = () => {
      for (const file of machine.files.keys()) if (file.startsWith('/s/req-')) seen.push(Previous.safeParse(JSON.parse(machine.files.get(file) ?? '{}')).success)
      machine.files.delete('/s/hold.json')
    }
    await takeSlots(machine.host(1), paths, budget, demand({ cwd: '/w/a' }))
    expect(seen).toEqual([true])
  })

  it('marks each request with the rule it starts beside the head by, beside the request, and removes the mark on the grant or when the process ends', async () => {
    const machine = new Machine()
    hold(machine)
    let request: unknown
    let mark: unknown
    machine.onSleep = () => {
      request = JSON.parse(machine.files.get('/s/req-1-000000000001000-1.json') ?? '{}')
      mark = JSON.parse(machine.files.get('/s/rule-1.json') ?? '{}')
      machine.files.delete('/s/hold.json')
    }
    await takeSlots(machine.host(1), paths, budget, demand())
    expect(request).not.toHaveProperty('backfill')
    expect(mark).toMatchObject({ pid: 1, backfill: BACKFILL_RULE })
    expect(machine.files.has('/s/rule-1.json')).toBe(false)
    // A run that ends while it waits leaves no mark.
    const waiting = new Machine()
    hold(waiting)
    waiting.onSleep = () => { throw new Error('stopped while waiting') }
    await expect(takeSlots(waiting.host(1), paths, budget, demand())).rejects.toThrow('stopped while waiting')
    expect(waiting.files.has('/s/rule-1.json')).toBe(true)
    waiting.end(1)
    expect(waiting.files.has('/s/rule-1.json')).toBe(false)
  })

  it('reads a request without this rule\'s mark as older code\'s, and removes the mark of a dead process', () => {
    const machine = new Machine()
    ask(machine, 1)
    ask(machine, 2, { since: 1001 })
    ask(machine, 3, { since: 1002 })
    machine.files.set('/s/rule-1.json', JSON.stringify({ pid: 1, backfill: BACKFILL_RULE }))
    machine.files.set('/s/rule-3.json', JSON.stringify({ pid: 3, backfill: BACKFILL_RULE + 1 }))
    machine.files.set('/s/rule-5.json', JSON.stringify({ pid: 5, backfill: BACKFILL_RULE }))
    // Rule 1 bounded a run beside the head by the head alone: this code does not count on it.
    ask(machine, 4, { since: 1003 })
    machine.files.set('/s/rule-4.json', JSON.stringify({ pid: 4, backfill: 1 }))
    expect(BACKFILL_RULE).toBe(2)
    const state = readSlots(machine.host(9), paths)
    expect(state.waiting.map(each => [each.pid, each.oldRule ?? false])).toEqual([[1, false], [2, true], [3, true], [4, true]])
    expect(machine.files.has('/s/rule-5.json')).toBe(false)
    expect(machine.files.has('/s/rule-1.json')).toBe(true)
  })

  it('reads a request\'s working directory from its sidecar and removes the sidecar of a dead process', () => {
    const machine = new Machine()
    ask(machine, 1, { cwd: '/w/a' })
    machine.files.set('/s/cwd-5.json', JSON.stringify({ pid: 5, cwd: '/w/dead' }))
    const state = readSlots(machine.host(2), paths)
    expect(state.waiting.map(each => each.cwd)).toEqual(['/w/a'])
    expect(machine.files.has('/s/cwd-5.json')).toBe(false)
    expect(machine.files.has('/s/cwd-1.json')).toBe(true)
  })

  it('grants a request inside an allowed worktree, and not one in a sibling folder whose name starts the same', () => {
    const machine = new Machine()
    hold(machine, { allow: ['/w/a', '/v/'] })
    ask(machine, 1, { cwd: '/w/a', since: 1000 })
    ask(machine, 2, { cwd: '/w/a/delorun/apps', since: 1001 })
    ask(machine, 3, { cwd: '/w/ab', since: 1002 })
    ask(machine, 4, { cwd: '/v/sub', since: 1003 })
    expect('slots' in decision(machine, 1)).toBe(true)
    expect('slots' in decision(machine, 2)).toBe(true)
    expect(decision(machine, 3)).toEqual({ waits: 'machine held: cleanup' })
    expect('slots' in decision(machine, 4)).toBe(true)
  })

  it('does not let a request the hold blocks take slots or become the head ahead of an allowed request', () => {
    const machine = new Machine()
    machine.hold(9, { slots: 14 })
    hold(machine, { allow: ['/w/a'] })
    ask(machine, 1, { cwd: '/w/b', since: 1000 })
    ask(machine, 2, { cwd: '/w/b', min: 8, want: 8, since: 1001 })
    ask(machine, 3, { cwd: '/w/a', min: 2, want: 6, since: 1002 })
    expect(decision(machine, 3)).toEqual({ slots: 6, memoryBytes: 6 * GIB })
    expect(decision(machine, 1)).toEqual({ waits: 'machine held: cleanup' })
    expect(decision(machine, 2)).toEqual({ waits: 'machine held: cleanup' })
  })

  it('makes a request without a working directory wait, as an old request file records none', () => {
    const machine = new Machine()
    hold(machine, { allow: ['/w/a'] })
    ask(machine, 1)
    expect(decision(machine, 1)).toEqual({ waits: 'machine held: cleanup' })
    machine.files.delete('/s/hold.json')
    expect('slots' in decision(machine, 1)).toBe(true)
  })

  it('lets a holder that is running when the hold starts keep its grant, while a new request waits', async () => {
    const machine = new Machine()
    const grant = await takeSlots(machine.host(1), paths, budget, demand({ want: 4, min: 4 }))
    expect(grant.slots).toBe(4)
    hold(machine)
    ask(machine, 2)
    const state = readSlots(machine.host(2), paths)
    expect(state.holders.map(each => each.pid)).toEqual([1])
    expect(stepsBack(state, 1, budget)).toBe(false)
    expect(decide(state, 2, budget)).toEqual({ waits: 'machine held: cleanup' })
    expect(machine.files.has('/s/held-1.json')).toBe(true)
  })

  it('counts a hold file that is damaged or unreadable as a hold', () => {
    for (const text of ['{', '', '[]', JSON.stringify({ reason: 7, since: 1, allow: [] }), JSON.stringify({ reason: 'x', since: 1, allow: [], extra: true }), JSON.stringify({ reason: 'x', since: 1e300, allow: [] })]) {
      const machine = new Machine()
      machine.files.set('/s/hold.json', text)
      ask(machine, 1, { cwd: '/w/a' })
      expect(decision(machine, 1)).toEqual({ waits: 'machine held: hold file unreadable' })
    }
    const machine = new Machine()
    ask(machine, 1)
    const host = machine.host(1)
    const failing: QueueHost = { ...host, fs: { ...host.fs, read: path => { if (path === '/s/hold.json') throw new Error('EACCES'); return host.fs.read(path) } } }
    machine.files.set('/s/hold.json', '')
    expect(decide(readSlots(failing, paths), 1, budget)).toEqual({ waits: 'machine held: hold file unreadable' })
  })

  it('keeps the priority and the backfill rule when the hold lifts', () => {
    const machine = new Machine()
    hold(machine)
    ask(machine, 1, { since: 1000, want: 20 })
    ask(machine, 2, { since: 2000, priority: 0, want: 20 })
    expect(decision(machine, 1)).toEqual({ waits: 'machine held: cleanup' })
    expect(decision(machine, 2)).toEqual({ waits: 'machine held: cleanup' })
    machine.files.delete('/s/hold.json')
    expect('slots' in decision(machine, 2)).toBe(true)
    expect(decision(machine, 1)).toEqual({ waits: '0 of 20 slots are free and it needs 4' })

    const beside = new Machine()
    beside.hold(9, { slots: 12, since: 0 })
    hold(beside)
    ask(beside, 1, { min: 8, want: 8, since: 10 })
    ask(beside, 2, { min: 2, want: 4, since: 11 })
    expect(decision(beside, 2, small)).toEqual({ waits: 'machine held: cleanup' })
    beside.files.delete('/s/hold.json')
    expect(decision(beside, 1, small)).toEqual({ waits: '4 of 16 slots are free and it needs 8' })
    expect(decision(beside, 2, small)).toEqual({ slots: 2, memoryBytes: 2 * GIB })
  })

  it('is written by --hold in one step and printed, replaced by a later --hold, and removed by --unhold', () => {
    const machine = new Machine()
    const host = machine.host(1)
    expect(holdMachine(host, paths, 'tests are running', ['/w/a', '/w/b'])).toEqual([
      'machine held: tests are running; since 1970-01-01T00:00:01.000Z, 0 s ago',
      '  allowed worktree: /w/a',
      '  allowed worktree: /w/b',
    ])
    expect(JSON.parse(machine.files.get('/s/hold.json') ?? '')).toEqual({ reason: 'tests are running', since: 1000, allow: ['/w/a', '/w/b'] })
    expect([...machine.files.keys()]).toEqual(['/s/hold.json'])
    machine.time = 5000
    expect(holdMachine(host, paths, 'again', [])).toEqual(['machine held: again; since 1970-01-01T00:00:05.000Z, 0 s ago', '  allowed worktrees: none'])
    expect(JSON.parse(machine.files.get('/s/hold.json') ?? '')).toMatchObject({ reason: 'again', allow: [] })
    expect(unholdMachine(host, paths)).toEqual(['machine hold removed; waiting requests proceed in their order'])
    expect([...machine.files.keys()]).toEqual([])
    expect(unholdMachine(host, paths)).toEqual(['no machine hold was in force'])
  })

  it('removes a damaged hold file with --unhold', () => {
    const machine = new Machine()
    machine.files.set('/s/hold.json', '{')
    machine.files.set('/s/hold.json.tmp', '{')
    expect(unholdMachine(machine.host(1), paths)).toEqual(['machine hold removed; waiting requests proceed in their order'])
    expect([...machine.files.keys()]).toEqual([])
  })

  it('is printed first by --queue, with the reason, the time and the allowed worktrees', () => {
    const machine = new Machine()
    machine.time = 1000
    holdMachine(machine.host(1), paths, 'tests are running', ['/w/a'])
    const lines = describeSlots(readSlots(machine.host(1), paths), budget, 61_000)
    expect(lines.slice(0, 3)).toEqual([
      'machine held: tests are running; since 1970-01-01T00:00:01.000Z, 60 s ago',
      '  allowed worktree: /w/a',
      'slots: 0 of 20 held, 2 disk-heavy places, 20.0 GiB of memory; 0 waiting',
    ])
    expect(describeSlots({ holders: [], waiting: [], oldWaiting: [] }, budget, 0)[0]).toBe('slots: 0 of 20 held, 2 disk-heavy places, 20.0 GiB of memory; 0 waiting')
  })
})

describe('the pressure alarm', () => {
  /** A machine's pressure at one figure for every resource and window, so a spec states only what it is about. */
  const at = (some: number, full = 0): Pressure => ({
    cpu: { 10: { some, full }, 60: { some, full }, 300: { some, full } },
    memory: { 10: { some, full }, 60: { some, full }, 300: { some, full } },
    io: { 10: { some, full }, 60: { some, full }, 300: { some, full } },
  })
  /** The pressure this machine runs at, measured: cpu some avg300 12%, memory full avg300 0.11%, io some avg300 0.27%. */
  const baseline: Pressure = {
    cpu: { 10: { some: 0.66, full: 0 }, 60: { some: 1.29, full: 0 }, 300: { some: 12, full: 0 } },
    memory: { 10: { some: 0, full: 0 }, 60: { some: 0, full: 0 }, 300: { some: 0.04, full: 0.11 } },
    io: { 10: { some: 0, full: 0 }, 60: { some: 0.09, full: 0.09 }, 300: { some: 0.27, full: 0.24 } },
  }
  const request = (pid: number, since: number) => ({ file: String(pid), pid, want: 4, min: 4, memoryBytes: 0, disk: false, priority: 1 as const, label: '', since })

  it('does not fire on the pressure this machine runs at, so ordinary work is never held', () => {
    expect(overloadOf(baseline)).toBeUndefined()
    expect(decide({ holders: [], waiting: [request(1, 1)], oldWaiting: [], pressure: baseline }, 1, budget)).toEqual({ slots: 4, memoryBytes: 4 * GIB })
  })

  it('fires only on the five-minute window, so a spike of the last ten seconds never trips it', () => {
    // A burst that has just started: the ten-second average is saturated, the one-minute one has not caught up.
    const spike: Pressure = {
      cpu: { 10: { some: 99, full: 90 }, 60: { some: 40, full: 20 }, 300: { some: 12, full: 0 } },
      memory: { 10: { some: 99, full: 99 }, 60: { some: 30, full: 15 }, 300: { some: 0.04, full: 0.11 } },
      io: { 10: { some: 99, full: 99 }, 60: { some: 45, full: 40 }, 300: { some: 0.27, full: 0.24 } },
    }
    expect(overloadOf(spike)).toBeUndefined()
    expect('slots' in decide({ holders: [], waiting: [request(1, 1)], oldWaiting: [], pressure: spike }, 1, budget)).toBe(true)
  })

  it('fires when a resource has been over its threshold for the window, and names it', () => {
    const overloaded = overloadOf({ ...at(0), cpu: { 10: { some: 0, full: 0 }, 60: { some: 97.4, full: 0 }, 300: { some: 0, full: 0 } } })
    expect(overloaded).toEqual({ resources: [{ resource: 'cpu', percent: 97.4, threshold: 90 }], window: 60 })
    expect(describeOverload(overloaded!)).toBe('the machine is overloaded: cpu 97.4% of the last 60 s (over 90%)')
    // Memory and io are read the same way, on their `some` figure.
    expect(overloadOf({ ...at(0), memory: { 10: { some: 0, full: 0 }, 60: { some: 91, full: 90 }, 300: { some: 0, full: 0 } } })?.resources).toEqual([{ resource: 'memory', percent: 91, threshold: 90 }])
    // A machine that is busy but still serving work is not overloaded: the alarm is for saturation, not for load. A merge
    // tier at half the CPUs, and a disk at three quarters, are both well under it.
    expect(overloadOf({ ...at(0), cpu: { 10: { some: 0, full: 0 }, 60: { some: 50, full: 0 }, 300: { some: 50, full: 0 } } })).toBeUndefined()
    expect(overloadOf({ ...at(0), io: { 10: { some: 0, full: 0 }, 60: { some: 89.9, full: 0 }, 300: { some: 89.9, full: 0 } } })).toBeUndefined()
  })

  it('holds every new grant while it is on, and never interrupts a holder', async () => {
    const machine = new Machine()
    machine.hold(7, { slots: 4 })
    let pressure: Pressure | undefined = at(99)
    const grant = takeSlots(machine.host(1), paths, budget, demand({ want: 2, min: 2 }), () => pressure)
    machine.onSleep = (count) => {
      // The holder keeps its grant throughout, and the alarm lifts when the pressure falls.
      if (count === 2) expect(machine.files.has('/s/held-7.json')).toBe(true)
      if (count === 3) pressure = baseline
    }
    expect(await grant).toEqual({ slots: 2, memoryBytes: GIB, waitedMs: 3000 })
    expect(machine.said[0]).toContain('waiting for 2 of 20 slots: the machine is overloaded: cpu 99.0% of the last 60 s (over 90%)')
  })

  it('grants as before where the kernel reports no pressure, so a machine without it is never held', () => {
    expect(overloadOf(undefined)).toBeUndefined()
    expect(decide({ holders: [], waiting: [request(1, 1)], oldWaiting: [] }, 1, budget)).toEqual({ slots: 4, memoryBytes: 4 * GIB })
  })

  it('catches a burst: twenty lanes arriving at once start only what the ceiling allows, and the rest wait in order', () => {
    // The ceiling the brief asks for: near the hardware, so a burst cannot start twenty lanes and then trip the alarm.
    const ceiling: SlotBudget = { slots: 16, memoryBytes: 20 * GIB, diskRuns: 3 }
    const lanes = Array.from({ length: 20 }, (_unused, index) => request(index + 1, 1000 + index))
    const state = { holders: [], waiting: lanes, oldWaiting: [], pressure: baseline }
    // Each lane asks for four slots: four start, and the fifth waits behind them rather than overfilling the machine.
    const started = lanes.filter(lane => 'slots' in decide(state, lane.pid, ceiling))
    expect(started.map(lane => lane.pid)).toEqual([1, 2, 3, 4])
    expect(decide(state, 5, ceiling)).toEqual({ waits: '0 of 16 slots are free and it needs 4' })
    // The alarm is the second line of defence: a burst that gets past the ceiling still stops new grants once the machine
    // has been overloaded for the window, and the holders it started keep their grants.
    const overloaded = { ...state, pressure: at(99) }
    expect(decide(overloaded, 1, ceiling)).toEqual({ waits: 'the machine is overloaded: cpu 99.0% of the last 60 s (over 90%), memory 99.0% of the last 60 s (over 90%), io 99.0% of the last 60 s (over 90%)' })
  })

  it('is printed by --queue above the slots, so a person sees why new grants wait', () => {
    const lines = describeSlots({ holders: [], waiting: [], oldWaiting: [], pressure: at(99) }, budget, 0)
    expect(lines[0]).toBe('alarm: the machine is overloaded: cpu 99.0% of the last 60 s (over 90%), memory 99.0% of the last 60 s (over 90%), io 99.0% of the last 60 s (over 90%); new grants wait, holders keep theirs')
    expect(lines[1]).toBe('slots: 0 of 20 held, 2 disk-heavy places, 20.0 GiB of memory; 0 waiting')
    expect(describeSlots({ holders: [], waiting: [], oldWaiting: [], pressure: baseline }, budget, 0)).toHaveLength(1)
  })
})

/** The budget of the shared machine where the queue starved: 18 slots, 24 GiB and two disk-heavy places. */
const devbox: SlotBudget = { slots: 18, memoryBytes: 24 * GIB, diskRuns: 2 }
/**
 * The memory these scenarios give a merge tier. It models the queue's reserve rule, not this machine: a merge tier's real
 * figure is its largest check's, `gates:lint`, 12.25 GiB, and two of those do not both fit under 24 GiB, so the second
 * starts once the first's lint ends and the first gives back the memory its tail does not need (`shrinkHeld`). The
 * machine's budget is retuned for that separately.
 */
const MODELLED_MERGE_MEMORY = 10.5 * GIB
const asked = (pid: number, since: number, extra: Partial<SlotRequest> = {}): SlotRequest => ({ file: `req-${String(pid)}`, pid, want: 2, min: 2, memoryBytes: 0, disk: false, priority: 1, label: '', since, ...extra })
const holding = (pid: number, slots: number, memoryBytes: number, extra: Partial<SlotHolder> = {}): SlotHolder => ({ file: `held-${String(pid)}.json`, pid, slots, memoryBytes, disk: false, priority: 1, label: '', since: 0, requested: 0, ...extra })
const mergeTier = (pid: number, since: number): SlotRequest => asked(pid, since, { want: 18, min: 4, memoryBytes: MODELLED_MERGE_MEMORY, disk: true, label: 'merge tier' })
/** The ten small requests that waited there, 2 to 4 slots and 0 to 8 GiB each, as `with-slots` and lane runs ask. */
const SMALL = [[2, 0], [2, 4], [4, 8], [2, 0], [4, 0], [2, 2], [4, 4], [2, 0], [2, 8], [4, 2]] as const
const smalls = (since: number): SlotRequest[] => SMALL.map(([slots, gib], index) => asked(100 + index, since + index, { want: slots, min: slots, memoryBytes: gib * GIB }))
/**
 * The requests the queue grants now, each decided as its own process would decide it.
 * @param state - the machine's state.
 * @param budget - the machine's budget.
 * @returns the granted processes with their slots.
 */
const granted = (state: SlotState, budget: SlotBudget): Array<[number, number]> => state.waiting.flatMap((request) => {
  const decision = decide(state, request.pid, budget)
  return 'slots' in decision ? [[request.pid, decision.slots] as [number, number]] : []
})

describe('the reserve across the holders', () => {
  it('grants the second merge tier 4 slots, not 8, so 4 of 18 stay free while ten small requests wait', () => {
    // One merge tier holds 10 slots; the second asks for 4 to 18 with the ten small requests behind it. The old grant
    // gave it the 8 free slots: 10 + 8 = 18 of 18 held, 0 free, and all ten small requests waited for a merge tier to
    // end, one of them for 41 minutes.
    const state: SlotState = { oldWaiting: [], holders: [holding(1, 10, MODELLED_MERGE_MEMORY, { disk: true })], waiting: [mergeTier(2, 10), ...smalls(20)] }
    // Now it takes 4, its minimum and the 8 free less the reserve of 4: 10 + 4 = 14 of 18 held, 4 free, and the first
    // small request (2 slots) starts in the reserve.
    expect(decide(state, 2, devbox)).toEqual({ slots: 4, memoryBytes: MODELLED_MERGE_MEMORY })
    expect(granted(state, devbox)).toEqual([[2, 4], [100, 2]])
    // The merge tiers' declared memory, 21 of 24 GiB, is a minimum and stays reserved: the rest wait for memory, which the
    // tail of a merge tier gives back (below).
    expect(decide(state, 101, devbox)).toEqual({ waits: '0.3 GiB of memory is free and it needs 4.0 GiB' })
  })

  it('leaves the next waiting request\'s minimum free as well: from a cold start, two merge tiers take 10 and 4 of 18 slots and 4 stay for the small requests', () => {
    // An idle machine, with two merge tiers and the ten small requests waiting. Without the next request's minimum, the
    // first tier took 14 (18 less the reserve of 4) and the second its minimum of 4 out of the reserve: 18 of 18 held
    // again, and the small requests waited.
    const state: SlotState = { oldWaiting: [], holders: [], waiting: [mergeTier(2, 10), mergeTier(3, 11), ...smalls(20)] }
    // The first leaves the reserve of 4 and the second's minimum of 4 (10); the second leaves the reserve and the first
    // small request's 2, which leaves it its minimum (4); 4 slots stay free and the first small request starts.
    expect(granted(state, devbox)).toEqual([[2, 10], [3, 4], [100, 2]])
  })

  it('counts a run of an old worktree waiting in the previous queue as waiting', () => {
    const state: SlotState = { oldWaiting: [{ pid: 50, priority: 1, since: 99 }], holders: [holding(1, 10, MODELLED_MERGE_MEMORY, { disk: true })], waiting: [mergeTier(2, 10)] }
    expect(decide(state, 2, devbox)).toEqual({ slots: 4, memoryBytes: MODELLED_MERGE_MEMORY })
  })

  it('lets an elastic grant take every free slot when nothing waits behind it, as before', () => {
    const state: SlotState = { oldWaiting: [], holders: [holding(1, 10, MODELLED_MERGE_MEMORY, { disk: true })], waiting: [mergeTier(2, 10)] }
    expect(decide(state, 2, devbox)).toEqual({ slots: 8, memoryBytes: MODELLED_MERGE_MEMORY })
    // An idle machine still keeps the quarter per run.
    expect(decide({ ...state, holders: [] }, 2, devbox)).toEqual({ slots: 14, memoryBytes: MODELLED_MERGE_MEMORY })
  })

  it('keeps a quarter of the memory free from the slots a request that declares no memory buys', () => {
    // 18 slots and 12 GiB are free beside a holder of 8 GiB. The old grant took 15 slots and the 12 GiB they buy, all of
    // the memory; with a 2-slot request waiting behind it, it takes 5 slots and 5 GiB and leaves a quarter of the 20 GiB
    // and the 2 GiB the next request needs.
    const state: SlotState = { oldWaiting: [], holders: [holding(1, 2, 8 * GIB)], waiting: [asked(2, 10, { want: 20, min: 4 }), asked(3, 11)] }
    expect(decide(state, 2, budget)).toEqual({ slots: 5, memoryBytes: 5 * GIB })
    expect(decide(state, 3, budget)).toEqual({ slots: 2, memoryBytes: 2 * GIB })
    // Its minimum is never cut: with 6 GiB free it still gets the 4 slots and 4 GiB it needs.
    expect(decide({ ...state, holders: [holding(1, 2, 14 * GIB)] }, 2, budget)).toEqual({ slots: 4, memoryBytes: 4 * GIB })
  })

  it('counts an earlier request that waits for a disk-heavy place as waiting, and not a request the hold blocks', () => {
    const elastic = asked(3, 12, { want: 18, min: 4 })
    const diskWaits: SlotState = { oldWaiting: [], holders: [holding(8, 2, 0, { disk: true }), holding(9, 2, 0, { disk: true })], waiting: [asked(2, 11, { disk: true }), elastic] }
    // The disk-heavy request ahead keeps its 2 slots, and the elastic one that passes it leaves the reserve beside it.
    expect(decide(diskWaits, 3, devbox)).toEqual({ slots: 8, memoryBytes: 8 * (devbox.memoryBytes / devbox.slots) })
    const held: SlotState = { oldWaiting: [], holders: [], hold: { reason: 'release', since: 0, allow: ['/w/a'] }, waiting: [{ ...elastic, cwd: '/w/a' }, asked(4, 13, { cwd: '/w/b' })] }
    expect(decide(held, 3, devbox)).toEqual({ slots: 14, memoryBytes: 14 * (devbox.memoryBytes / devbox.slots) })
  })

  it('lets a trunk push take the reserve', () => {
    const state: SlotState = { oldWaiting: [], holders: [holding(1, 10, MODELLED_MERGE_MEMORY, { disk: true })], waiting: [{ ...mergeTier(2, 10), priority: 0 }, ...smalls(20)] }
    expect(decide(state, 2, devbox)).toEqual({ slots: 8, memoryBytes: MODELLED_MERGE_MEMORY })
  })
})

const BUDGETS = JSON.parse(readFileSync(new URL('../src/checks/budgets.json', import.meta.url), 'utf8')) as Budgets
/** The real catalogue's checks of a tree with the shake command, with their budgets from `budgets.json`. */
const CATALOGUE = catalog({ packages: [], programs: [], upstream: [], shake: true }, { workers: { fork: 12, upstream: 18 }, cacheDir: 'node_modules/.cache/delorun-checks', budgets: BUDGETS, staleRuntime: ['apps/cli'], gates: [] })
const byId = (id: string): Check => {
  const found = CATALOGUE.find(check => check.id === id)
  if (found === undefined) throw new Error(`the catalogue has no ${id}`)
  return found
}

describe('a run that needs less than it holds', () => {
  const shake = byId('shake')
  const closure = byId('tests:closure')

  it('needs for a merge tier\'s shake and closure tail only the larger of the two, since each runs alone', () => {
    expect([shake.exclusive, closure.exclusive]).toEqual([true, true])
    const need = remainingNeed([shake, closure])
    expect(need).toEqual({ slots: Math.max(shake.cpus, closure.cpus), memoryBytes: Math.max(shake.memoryBytes, closure.memoryBytes), disk: false })
    // Today's budgets: 4 CPUs each, 2.5 GiB for shake and 4.25 GiB for the closure.
    expect(need).toEqual({ slots: 4, memoryBytes: 4.25 * GIB, disk: false })
    // Checks that run together count summed beside the largest that runs alone, and a build keeps the disk-heavy place.
    const build = byId('build:artifacts')
    expect(remainingNeed([shake, build, byId('jsdoc')])).toEqual({ slots: Math.max(shake.cpus, build.cpus + 1), memoryBytes: Math.max(shake.memoryBytes, build.memoryBytes + byId('jsdoc').memoryBytes), disk: true })
    expect(remainingNeed([])).toEqual({ slots: 0, memoryBytes: 0, disk: false })
  })

  it('gives back what the tail does not need, and a small request waiting beside two merge tiers starts', async () => {
    const machine = new Machine()
    machine.starts.set(1, 'boot-1')
    // The second merge tier holds 8 slots, and the first is granted the other 10: 18 of 18 held.
    machine.hold(7, { slots: 8, memoryBytes: MODELLED_MERGE_MEMORY, disk: true })
    const merge = await takeSlots(machine.host(1), paths, devbox, { want: 18, min: 4, memoryBytes: MODELLED_MERGE_MEMORY, disk: true, priority: 1, label: 'merge tier' })
    expect(merge).toEqual({ slots: 10, memoryBytes: MODELLED_MERGE_MEMORY, waitedMs: 0 })
    // The merge tier re-executes itself in a memory scope; the re-executed run gives back the grant its parent recorded
    // once only shake and the closure are left.
    const child = machine.host(2)
    machine.onSleep = (count) => {
      if (count === 2) expect(shrinkHeld(child, paths, 1, remainingNeed([shake, closure]))).toMatchObject({ pid: 1, slots: 4, memoryBytes: 4.25 * GIB, disk: false })
    }
    const small = await takeSlots(machine.host(3), paths, devbox, { want: 2, min: 2, memoryBytes: 4 * GIB, disk: false, priority: 1, label: 'with-slots: vitest' })
    expect(machine.sleeps).toBe(2)
    expect(small).toEqual({ slots: 2, memoryBytes: 4 * GIB, waitedMs: 2000 })
    expect(machine.said[0]).toMatch(/: 0 of 18 slots are free and it needs 2;/)
    // The merge tier's file records the tail's need beside the other merge tier and the small run.
    const state = readSlots(machine.host(4), paths)
    expect(state.holders.map(each => [each.pid, each.slots, each.memoryBytes / GIB, each.disk]).sort((a, b) => Number(a[0]) - Number(b[0]))).toEqual([[1, 4, 4.25, false], [3, 2, 4, false], [7, 8, 10.5, true]])
  })

  it('starts the waiting small requests once the tail is all that is left of both merge tiers', () => {
    const before: SlotState = { oldWaiting: [], holders: [holding(1, 10, MODELLED_MERGE_MEMORY, { disk: true }), holding(2, 8, MODELLED_MERGE_MEMORY, { disk: true })], waiting: smalls(20) }
    expect(granted(before, devbox)).toEqual([])
    const tail = remainingNeed([shake, closure])
    const after: SlotState = { ...before, holders: [holding(1, tail.slots, tail.memoryBytes), holding(2, tail.slots, tail.memoryBytes)] }
    // 10 slots and 15.5 GiB are free: three small requests start in order, and the queue's reserve of a quarter of the
    // slots keeps the fourth at the head of the queue.
    expect(granted(after, devbox)).toEqual([[100, 2], [101, 2], [102, 4]])
  })

  it('never grows a grant, keeps at least one slot, and keeps the disk-heavy place only while a check left needs it', () => {
    const machine = new Machine()
    machine.starts.set(1, 'boot-1')
    machine.starts.set(3, 'boot-3')
    machine.hold(1, { start: 'boot-1', slots: 4, memoryBytes: 6 * GIB, disk: false })
    const host = machine.host(2)
    const before = machine.files.get('/s/held-1.json')
    expect(shrinkHeld(host, paths, 1, { slots: 10, memoryBytes: 10 * GIB, disk: true })).toBeUndefined()
    expect(machine.files.get('/s/held-1.json')).toBe(before)
    expect(shrinkHeld(host, paths, 1, { slots: 0, memoryBytes: 8 * GIB, disk: true })).toMatchObject({ slots: 1, memoryBytes: 6 * GIB, disk: false })
    machine.hold(3, { start: 'boot-3', slots: 6, memoryBytes: 6 * GIB, disk: true })
    expect(shrinkHeld(host, paths, 3, { slots: 6, memoryBytes: 6 * GIB, disk: true })).toBeUndefined()
    expect(shrinkHeld(host, paths, 3, { slots: 6, memoryBytes: 6 * GIB, disk: false })).toMatchObject({ slots: 6, disk: false })
  })

  it('writes the holder\'s fields and no other, keeps its claim order, and is never seen twice by a reader', () => {
    const machine = new Machine()
    machine.starts.set(1, 'boot-1')
    machine.hold(1, { start: 'boot-1', slots: 10, memoryBytes: MODELLED_MERGE_MEMORY, disk: true, since: 500, requested: 400 })
    const keys = Object.keys(JSON.parse(machine.files.get('/s/held-1.json') ?? '{}') as object).sort()
    const create = machine.fs.create
    const seen: number[][] = []
    machine.fs.create = (path, text) => {
      create(path, text)
      seen.push(readSlots(machine.host(5), paths).holders.map(each => each.pid))
    }
    shrinkHeld(machine.host(2), paths, 1, { slots: 4, memoryBytes: 6 * GIB, disk: false })
    // While the new file is written beside the old one, a reader counts the holder once.
    expect(seen).toEqual([[1]])
    const text = machine.files.get('/s/held-1.json') ?? '{}'
    // An older worktree's reader removes a holder's file with a key it does not know, so the keys stay the same.
    expect(Object.keys(JSON.parse(text) as object).sort()).toEqual(keys)
    expect(JSON.parse(text)).toMatchObject({ pid: 1, start: 'boot-1', slots: 4, memoryBytes: 6 * GIB, disk: false, since: 500, requested: 400, label: 'other' })
    expect([...machine.files.keys()].filter(path => path.includes('shrink'))).toEqual([])
  })

  it('leaves a file that is gone, records no start time, belongs to a dead process or to a process that reuses its id; the dead one is reclaimed as before', () => {
    const machine = new Machine()
    const host = machine.host(2)
    expect(shrinkHeld(host, paths, 1, { slots: 1, memoryBytes: 0, disk: false })).toBeUndefined()
    // Without a start time a process that reuses the id between the check and the rename would be taken for the holder.
    machine.hold(1)
    expect(shrinkHeld(host, paths, 1, { slots: 1, memoryBytes: 0, disk: false })).toBeUndefined()
    machine.hold(1, { start: 'boot-1' })
    machine.starts.set(1, 'boot-9')
    expect(shrinkHeld(host, paths, 1, { slots: 1, memoryBytes: 0, disk: false })).toBeUndefined()
    machine.live.delete(1)
    expect(shrinkHeld(host, paths, 1, { slots: 1, memoryBytes: 0, disk: false })).toBeUndefined()
    expect(JSON.parse(machine.files.get('/s/held-1.json') ?? '{}')).toMatchObject({ slots: 16 })
    expect(readSlots(host, paths).holders).toEqual([])
    expect(machine.files.has('/s/held-1.json')).toBe(false)
  })

  it('shrinks only its own grant: a holder handed down counts only when it is the run\'s parent', () => {
    const handed: SlotGrant = { slots: 10, memoryBytes: MODELLED_MERGE_MEMORY, waitedMs: 0, holder: 42 }
    // The run that took the grant holds it; a run re-executed in a memory scope is its holder's child.
    expect(grantHolder(true, undefined, { pid: 7, ppid: 1 })).toBe(7)
    expect(grantHolder(false, handed, { pid: 43, ppid: 42 })).toBe(42)
    // A value copied into another run's environment, or left over from an earlier run, names a process that is not the
    // parent, so that run shrinks nothing rather than another run's grant.
    expect(grantHolder(false, handed, { pid: 43, ppid: 41 })).toBeUndefined()
    expect(grantHolder(false, { slots: 10, memoryBytes: MODELLED_MERGE_MEMORY, waitedMs: 0 }, { pid: 43, ppid: 42 })).toBeUndefined()
    expect(grantHolder(false, undefined, { pid: 43, ppid: 42 })).toBeUndefined()
  })

  it('is told its holder by the run that took the grant, and the holder\'s release removes a shrink cut short', async () => {
    const grant: SlotGrant = { slots: 10, memoryBytes: MODELLED_MERGE_MEMORY, waitedMs: 5, holder: 4242 }
    expect(grantToEnv(grant)).toBe(`10:${String(MODELLED_MERGE_MEMORY)}:5:4242`)
    expect(grantFromEnv(grantToEnv(grant))).toEqual(grant)
    expect(() => grantFromEnv('1:1:1:0')).toThrow('DELORUN_CHECKS_GRANT must be')
    const machine = new Machine()
    await takeSlots(machine.host(1), paths, devbox, demand())
    machine.files.set('/s/shrink-1.json.tmp', '{')
    machine.end(1)
    expect([...machine.files.keys()].filter(path => path.startsWith('/s/'))).toEqual([])
  })
})
