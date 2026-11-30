/**
 * What a run asks of the machine-wide slot budget (`slots.ts`), and the run fitted to what it is granted. A run asks for the
 * slots its checks that will really run can keep busy at once, at least four when it can use them, the memory its largest
 * check needs, and a disk-heavy place when it builds, installs or runs the fork suite. Checks a stored pass serves ask
 * for nothing, and a run with nothing left to run takes no slots. A granted run narrows its test runners' `--maxWorkers`
 * to its slots; the pass cache does not key the worker count.
 *
 * The slots a run asks for are the CPUs its own memory ceiling keeps busy, never the sum of every check's CPUs. The runner
 * starts a check only while the memory it already holds plus that check stays inside the ceiling (`run.ts`), so a plan of
 * ninety checks that each need half a gigabyte runs a handful at a time however many CPUs it names. Asking for the sum
 * reserved the whole machine for work that used a fraction of it, and every other run waited behind that reservation.
 *
 * A run that has finished the checks its grant was sized for needs only what its remaining checks can hold at once
 * ({@link remainingNeed}), and gives the rest back to the queue (`shrinkHeld` in `slots.ts`), so a merge tier whose last
 * checks are the light, Docker-bound journey and closure lanes does not keep its whole grant to the end.
 *
 * @module @delorun/tools/checks/demand
 */
import type { PassCache } from './cache.ts'
import { WORKER_OPTIONS, type Check } from './plan.ts'
import type { SlotBudget, SlotDemand, SlotGrant, SlotNeed } from './slots.ts'
import { isForkSuite, type WithUnits } from './units.ts'

const GIB = 1024 ** 3
/** The fewest slots a run that can use more asks for, so it starts beside a large run and still makes progress. */
export const MIN_RUN_SLOTS = 4
/** The CPUs a granted run keeps beside its test runners for the compilers and generators it runs at the same time. */
const COMPILER_SLOTS = 2

/**
 * Whether a check works the disk hard: a build, a generator, the documentation site's build, or the fork suite.
 * @param check - the check.
 * @returns true for a disk-heavy check.
 */
export function diskHeavy(check: Pick<Check, 'id' | 'group'>): boolean {
  return check.group === 'generate' || check.group === 'docs-site' || isForkSuite(check.id)
}

/**
 * The checks of a plan that will run: not declined, and not served from a stored pass, whole or for every package.
 * @param plan - the plan.
 * @param cache - the pass cache, or undefined when the run has none.
 * @returns the checks, in plan order.
 */
export function checksToRun<T extends WithUnits>(plan: readonly T[], cache: Pick<PassCache, 'keyOf' | 'lookup' | 'unitKey' | 'lookupUnit'> | undefined): T[] {
  return plan.filter((check) => {
    if (check.declined !== undefined) return false
    if (cache === undefined) return true
    if (check.units !== undefined && check.units.length > 0) return check.units.some(unit => cache.lookupUnit(check, unit, cache.unitKey(check, unit)) === undefined)
    const key = cache.keyOf(check)
    return key === undefined || cache.lookup(check, key) === undefined
  })
}

/**
 * A plan without the checks that were planned only as another check's need when no check that would run needs them, such
 * as the native addon's build beside a fork suite every package of which a stored pass serves: no result depends on them.
 * The kept checks no longer name a dropped check among their needs, so the runner does not wait for its result.
 * @param plan - the plan.
 * @param running - the checks of the plan that will run, from {@link checksToRun}.
 * @returns the plan, in plan order.
 */
export function withoutIdleNeeds<T extends Check & { readonly reason: string }>(plan: readonly T[], running: readonly T[]): T[] {
  const runningIds = new Set(running.map(check => check.id))
  const byId = new Map(plan.map(check => [check.id, check]))
  const needed = new Set<string>()
  const visit = (check: T | undefined): void => {
    for (const need of check?.needs ?? []) {
      if (needed.has(need)) continue
      needed.add(need)
      visit(byId.get(need))
    }
  }
  for (const check of running) if (!check.reason.startsWith('needed by ')) visit(check)
  const kept = plan.filter(check => !runningIds.has(check.id) || !check.reason.startsWith('needed by ') || needed.has(check.id))
  const dropped = new Set(plan.filter(check => !kept.includes(check)).map(check => check.id))
  return kept.map(check => check.needs.some(need => dropped.has(need)) ? { ...check, needs: check.needs.filter(need => !dropped.has(need)) } : check)
}

/**
 * The option by which a check's runner takes its worker count, when its command has one.
 * @param check - the check.
 * @returns the option and its place in the command, or undefined.
 */
function workerOption(check: Check): { readonly option: string, readonly at: number } | undefined {
  for (const [at, arg] of check.command.entries()) {
    const option = WORKER_OPTIONS.find(each => arg.startsWith(each))
    if (option !== undefined) return { option, at }
  }
  return undefined
}

/**
 * The memory a check is counted at when a run asks for slots: its own figure, and for a runner that scales with its workers
 * the figure at the fewest workers a run may be granted, which is also how the run's ceiling is measured. A runner's memory
 * follows the grant (`fitToGrant`), so counting it at its widest would understate what the ceiling can hold. A check
 * budgeted per worker whose command takes no worker count, as the snapshot suite's, runs at its full size whatever the
 * grant, so it counts at that. Rounded up, as the catalogue rounds, so the ceiling holds the fitted runner exactly.
 * @param check - the check.
 * @returns the bytes.
 */
function demandMemoryOf(check: Check): number {
  if (check.budget.perWorker !== true || workerOption(check) === undefined) return check.memoryBytes
  return Math.ceil(check.budget.memoryGiB * GIB * Math.min(check.cpus, MIN_RUN_SLOTS))
}

/**
 * The CPUs a run can keep busy inside a memory ceiling: its checks taken cheapest memory per CPU first, so the answer is
 * the most the ceiling allows rather than what the checks would use if memory were free. A check too large for the
 * ceiling is passed over, and the smaller ones behind it are still counted.
 * @param checks - the checks that will run.
 * @param memoryBytes - the run's memory ceiling.
 * @returns the CPUs the ceiling can keep busy.
 */
export function concurrencyWithin(checks: readonly Check[], memoryBytes: number): number {
  const sized = checks.map(check => ({ cpus: check.cpus, memoryBytes: demandMemoryOf(check) }))
  const order = sized.sort((a, b) => a.memoryBytes / a.cpus - b.memoryBytes / b.cpus)
  let memory = 0
  let cpus = 0
  for (const check of order) {
    if (memory + check.memoryBytes > memoryBytes) continue
    memory += check.memoryBytes
    cpus += check.cpus
  }
  return cpus
}

/**
 * What a run asks for.
 * @param running - the checks that will run, from {@link checksToRun}; not empty.
 * @param budget - the machine's budget, whose memory per slot sets the run's share.
 * @param priority - 0 for a push to the trunk, otherwise 1.
 * @param label - what the run is, for `--queue`.
 * @param scratchBytes - the cap of temporary files on a memory file system, which the run's ceiling leaves out (`fitRun`), so the run asks for it on top.
 * @returns the demand.
 */
export function runDemand(running: readonly Check[], budget: SlotBudget, priority: 0 | 1, label: string, scratchBytes = 0): SlotDemand {
  const checksBytes = Math.max(...running.map(demandMemoryOf))
  const memoryBytes = checksBytes + scratchBytes
  const want = Math.max(1, Math.min(budget.slots, concurrencyWithin(running, checksBytes)))
  const min = Math.min(want, MIN_RUN_SLOTS)
  return { want, min, memoryBytes, disk: running.some(diskHeavy), priority, label }
}

/**
 * A plan fitted to a grant: a test runner whose worker count exceeds the slots it may use runs with that many workers,
 * and its CPUs and per-worker memory follow. A runner keeps two slots for the compilers beside it when the grant has more
 * than eight. A runner budgeted per worker also runs with no more workers than the run's memory ceiling holds, so it is
 * never declined for a size the grant gave it: its figure at the fewest workers is what set the ceiling.
 * @param plan - the plan.
 * @param slots - the granted slots.
 * @param memoryBytes - the run's memory ceiling.
 * @returns the plan, with the workers of each test runner at most the grant allows.
 */
export function fitToGrant<T extends Check>(plan: readonly T[], slots: number, memoryBytes: number): T[] {
  const bySlots = Math.max(1, slots > 8 ? slots - COMPILER_SLOTS : slots)
  return plan.map((check) => {
    const found = workerOption(check)
    if (found === undefined) return check
    const { option, at } = found
    const workers = Number(check.command[at]?.slice(option.length))
    const perWorkerBytes = check.budget.perWorker === true ? check.budget.memoryGiB * GIB : undefined
    const allowed = perWorkerBytes === undefined ? bySlots : Math.max(1, Math.min(bySlots, Math.floor(memoryBytes / perWorkerBytes)))
    if (workers <= allowed) return check
    const command = check.command.map((arg, index) => index === at ? `${option}${String(allowed)}` : arg)
    return { ...check, command, cpus: Math.min(check.cpus, allowed), memoryBytes: perWorkerBytes === undefined ? check.memoryBytes : Math.round(perWorkerBytes * allowed) }
  })
}

/** What a run plans inside: its checks, as fitted to its grant, and the CPUs and memory it schedules them in. */
export interface RunShare<T extends Check> {
  readonly plan: T[]
  readonly cpus: number
  readonly memoryBytes: number
}

/**
 * The share of the machine a run plans inside. A granted run, whether it took its grant or inherited it in
 * `DELORUN_CHECKS_GRANT` from the process that started it (its own re-execution in a memory scope, or `with-slots.ts`, so a
 * pre-flight, which takes no slots of its own, runs inside the wrapper's grant), starts checks on the granted CPUs and takes
 * its memory ceiling and fitted plan from {@link fitRun}: the granted memory, never more than the machine's, less temporary
 * files on a memory file system, at least 1 GiB, with its test runners fitted to the slots and that ceiling. Only a value
 * set by hand names 0 bytes (`with-slots.ts` hands down what the queue holds, which is never 0); such a grant stands for its
 * slots' share of the budget, what the queue reserves for a request that declares none, so a run never schedules inside
 * 0 bytes. A run without a grant plans on the whole machine.
 * @param plan - the plan.
 * @param grant - the run's grant, if any.
 * @param machine - the machine's CPUs and run memory, its slot budget, and the bytes temporary files may take from memory.
 * @returns the plan fitted to the grant, and the CPUs and memory the run schedules in.
 */
export function runShare<T extends Check>(plan: readonly T[], grant: Pick<SlotGrant, 'slots' | 'memoryBytes'> | undefined, machine: { readonly cpus: number, readonly memoryBytes: number, readonly budget: SlotBudget, readonly scratchBytes: number }): RunShare<T> {
  const granted = grant === undefined ? undefined : { slots: grant.slots, memoryBytes: grant.memoryBytes > 0 ? grant.memoryBytes : grant.slots * machine.budget.memoryBytes / machine.budget.slots }
  const fitted = fitRun(plan, granted, machine.memoryBytes, machine.scratchBytes)
  return { plan: [...fitted.plan], cpus: grant?.slots ?? machine.cpus, memoryBytes: fitted.memoryBytes }
}

/**
 * A run's memory ceiling and its plan fitted to it: the machine's memory, or the grant's when the queue granted one, less
 * the cap of temporary files on a memory file system, at least 1 GiB; and with a grant, the test runners fitted to its slots
 * and to that ceiling, not to the raw grant, so no runner is fitted larger than the run can hold.
 * @param plan - the plan.
 * @param grant - the queue's grant, or undefined for a run that took none.
 * @param memoryBytes - the machine's memory ceiling.
 * @param scratchBytes - the cap of temporary files on a memory file system, or 0.
 * @returns the fitted plan and the ceiling in bytes.
 */
export function fitRun<T extends Check>(plan: readonly T[], grant: { readonly slots: number, readonly memoryBytes: number } | undefined, memoryBytes: number, scratchBytes: number): { readonly plan: readonly T[], readonly memoryBytes: number } {
  const ceiling = Math.max(GIB, (grant === undefined ? memoryBytes : Math.min(memoryBytes, grant.memoryBytes)) - scratchBytes)
  return { plan: grant === undefined ? plan : fitToGrant(plan, grant.slots, ceiling), memoryBytes: ceiling }
}

/**
 * The most a run's unfinished checks can hold at once, which is all its grant must still cover. The runner starts a check
 * marked `exclusive` only when nothing runs and starts nothing beside it, so such checks count one at a time, the largest;
 * the others may all run together, so they count summed. A disk-heavy place is needed while one of them is disk-heavy.
 * Each check counts at its budgeted figures, as fitted to the grant.
 * @param unfinished - the checks that have not ended: running, or still to start.
 * @returns the slots, the memory in bytes and whether a disk-heavy place is needed.
 */
export function remainingNeed(unfinished: readonly Check[]): SlotNeed {
  const alone = unfinished.filter(check => check.exclusive === true)
  const together = unfinished.filter(check => check.exclusive !== true)
  return {
    slots: Math.max(0, ...alone.map(check => check.cpus), together.reduce((sum, check) => sum + check.cpus, 0)),
    memoryBytes: Math.max(0, ...alone.map(check => check.memoryBytes), together.reduce((sum, check) => sum + check.memoryBytes, 0)),
    disk: unfinished.some(diskHeavy),
  }
}

/**
 * Follow a run's checks as they end, and after each one tell `shrink` what the checks left still need
 * ({@link remainingNeed}), with the memory the run's temporary files on a memory file system take added. A check counts
 * as left until it ends, so a check that is running is always counted. Nothing is told once every check has ended, since
 * the run then releases its whole grant.
 * @param plan - the checks the run runs, as fitted to its grant.
 * @param scratchBytes - the memory the run's temporary files may take, 0 when they are on the disk.
 * @param shrink - told the need and the checks left.
 * @returns the function the runner's report calls with the id of each check that ends.
 */
export function givingBack<T extends Check>(plan: readonly T[], scratchBytes: number, shrink: (need: SlotNeed, left: readonly T[]) => void): (ended: string) => void {
  const ended = new Set<string>()
  return (id) => {
    ended.add(id)
    const left = plan.filter(check => !ended.has(check.id))
    if (left.length === 0) return
    const need = remainingNeed(left)
    shrink({ ...need, memoryBytes: need.memoryBytes + scratchBytes }, left)
  }
}
