/**
 * The machine-wide budget that heavy check runs and wrapped commands share, in place of one run at a time. The machine has
 * a number of CPU slots (its parallelism unless `DELORUN_CHECKS_SLOTS` names another), the memory the runner budgets, and a
 * small number of disk-heavy places (`DELORUN_CHECKS_DISK_RUNS`, default 3) for installs, builds and the fork suite, because
 * the disk, not the CPU, saturates first on a shared machine.
 *
 * A run asks for slots by writing a request `req-<priority>-<milliseconds>-<pid>.json` into one directory. Requests are
 * served first come, first served within a priority, and priority 0 (a push to the trunk) goes ahead of waiting priority 1
 * requests; no holder is interrupted. A request is granted when its minimum fits beside the holders and every request ahead
 * of it has been granted, except that a request that touches no disk may pass one that waits only for a disk-heavy place, and
 * that a later request may start beside the head, the first waiting request that does not fit, when it fits and is granted
 * its minimum, and for every request waiting ahead of it the slots, memory and disk-heavy places held by runs queued behind
 * that one and granted after it began to wait, with this grant, stay within the machine less its minimum, memory and
 * disk-heavy place (when it needs one): so each waiting request fits as soon as the runs queued ahead of it, and those
 * already running when it asked, have finished, whatever the runs that started beside it are doing. A disk-heavy request
 * starts beside the head only on a free place. Those bounds alone let a head wait as long as a run that held before it
 * asked goes on, while later runs keep starting and finishing beside it, so once a request has waited ahead of a later one
 * for {@link HEAD_WAIT_MILLISECONDS}, nothing more starts beside it: the runs started beside it finish and none takes
 * their place.
 * The grant is elastic: the run gets what it asks for up to the free slots, and at most the machine less a reserve of a
 * quarter of the slots, so a small run can always start beside a large one. While another request waits (a later one, an
 * earlier one that does not start, or a run of an old worktree), the slots a grant takes above its minimum also leave a
 * quarter of the machine's slots and the next waiting request's minimum free, and for a request that declares no memory,
 * the memory those slots buy leaves a quarter of the memory and that request's need free, so the reserve holds across all
 * the holders and two elastic grants never fill the machine while work waits. Minimums are not cut, and a trunk push may
 * take the reserve. A request that nobody waits behind takes what is free, up to the machine less the reserve, and gives
 * back what it does not need as its checks end; that, not the reserve, frees the slots for requests that arrive later. A
 * grant is recorded as `held-<pid>.json` and removed when the process ends; the files of dead processes are removed by
 * whichever run notices them. A holder that needs less than it holds, such as a run whose remaining checks are lighter
 * than its grant, gives the difference back by rewriting its own file (`shrinkHeld`); a grant never grows. Each file
 * records its process's start time, so a later process that reuses the id is not taken for it. Two runs that claim at
 * once and overfill the slots, the memory or the disk-heavy places are resolved by the later request among those using
 * the overfilled resource stepping back.
 *
 * Runs of old worktrees take a ticket in the previous queue directory and the single lock file; a held ticket or the lock
 * of a live process that holds no grant counts as holding the whole machine, and an earlier waiting ticket there is served
 * first. Every request here also holds a waiting ticket there, held once granted, so an old run keeps first come, first
 * served with new runs and waits for new holders as it did for one holder. The old files record no start time, so a ticket,
 * the lock or a slot file without `start` counts for a process only if that process started before the file was last
 * written; a reused id of a later process, or the id of a thread of another process, holds nothing.
 *
 * The machine's pressure is an alarm rather than a ceiling. `decide` takes the pressure the caller read (`machine.ts`),
 * and while a resource has been over its threshold for the alarm's window it grants nothing new, with the reason
 * `the machine is overloaded: ...`; holders keep what they have, as they do under a hold, and the requests proceed in their
 * normal order once the pressure falls. A caller that reads no pressure, or a machine whose kernel reports none, grants as
 * it did before: the alarm holds work only on evidence of sustained overload, never on a missing reading.
 *
 * A machine hold stops the queue from granting anything new. `hold.json` in the same directory (`{ reason, since, allow }`)
 * makes every request wait with the reason `machine held: <reason>`, whatever slots are free, except a request whose working
 * directory is inside one of the worktree roots in `allow`; a request that records no working directory is not exempt.
 * The working directory is written to `cwd-<pid>.json` (`{ pid, start, cwd }`) before the request and removed when the
 * request is granted or the process ends, never into the request file: an older worktree's reader rejects a request file
 * with a key it does not know and removes it, while it skips every file that starts with neither `req-` nor `held-`. The
 * files of dead processes are removed like the others.
 *
 * Each request is marked the same way with the rule by which it starts beside the queue's head: `rule-<pid>.json`
 * (`{ pid, start, backfill }`, {@link BACKFILL_RULE}), written before the request and removed with it. A run counts on a
 * later request to start beside the head only when that request carries this rule's mark. A request of older code writes
 * no mark, or the mark of an earlier rule, and follows that rule: rule 1 bounds a request by the head alone, and code before
 * it never starts a disk-heavy request there. A run does not count on such a request to start there and treats it as
 * waiting ahead, so it keeps no room the request may never take. If it does start under its own rule, it may delay a
 * request behind the head until it finishes, and two claims at once are resolved by the later one stepping back. Code of
 * rule 1 reads this rule's mark the same way, as another rule's, so while both run neither counts on the other's requests.
 * Holders already running are never interrupted, and when the file goes the waiting requests proceed in their normal order.
 * A hold file that is not valid counts as a hold with the reason `hold file unreadable`, so a damaged file fails closed;
 * `run-checks --unhold` removes it. Runs of old worktrees do not read the hold: they take their turn in the previous queue
 * as before, so a hold binds only runs of a worktree that has this code.
 *
 * The file system, clock, process table and signals are injected, so the specs start no process.
 *
 * @module @delorun/tools/checks/slots
 */
import { z } from 'zod'
import { describeOverload, overloadOf, type Pressure } from './machine.ts'
import type { QueueHost } from './run-queue.ts'

/**
 * How long a request may wait at the head of the queue, or anywhere ahead of a later one, before nothing more starts
 * beside it. Until then a later request that fits starts beside it within the bounds `decide` keeps, which guarantee
 * that it fits once the runs that held before it asked have finished; but while those run long, later runs could keep
 * starting and finishing beside it, and the room it needs would never be free at once. Past this wait the later runs
 * already started beside it finish and none takes their place, so it waits at most this long, then the longest of those
 * runs, beyond the runs that held before it asked.
 */
export const HEAD_WAIT_MILLISECONDS = 5 * 60_000

/** How long a waiting run sleeps between looks at the requests. */
export const SLOT_POLL_MILLISECONDS = 1000
/** How often a waiting run repeats its position and the time it has waited. */
export const WAIT_REPORT_MILLISECONDS = 30_000
const MILLISECONDS_WIDTH = 15

/** The machine's budget. */
export interface SlotBudget {
  /** CPU slots on the machine. */
  readonly slots: number
  /** Memory the runs may hold together, in bytes. */
  readonly memoryBytes: number
  /** Disk-heavy holders at once. */
  readonly diskRuns: number
}

/** The variable through which a run hands its grant to the process it re-executes inside a memory scope. */
export const GRANT_ENV = 'DELORUN_CHECKS_GRANT'

/**
 * A grant as the re-executed process receives it.
 * @param grant - the grant.
 * @returns `<slots>:<memory bytes>:<milliseconds waited>`, and `:<holder pid>` when the grant names its holder.
 */
export function grantToEnv(grant: SlotGrant): string {
  return `${String(grant.slots)}:${String(Math.round(grant.memoryBytes))}:${String(Math.round(grant.waitedMs))}${grant.holder === undefined ? '' : `:${String(grant.holder)}`}`
}

/**
 * The grant a parent run handed down, if any.
 * @param text - the variable's value.
 * @returns the grant, or undefined when the variable is unset.
 * @throws Error when the value is not a grant, since a run must not guess its share of the machine.
 */
export function grantFromEnv(text: string | undefined): SlotGrant | undefined {
  if (text === undefined) return undefined
  const match = /^(\d+):(\d+):(\d+)(?::(\d+))?$/.exec(text)
  if (match === null || Number(match[1]) < 1 || (match[4] !== undefined && Number(match[4]) < 1)) throw new Error(`${GRANT_ENV} must be <slots>:<memory bytes>:<milliseconds>[:<holder pid>], got ${text}`)
  return { slots: Number(match[1]), memoryBytes: Number(match[2]), waitedMs: Number(match[3]), ...match[4] === undefined ? {} : { holder: Number(match[4]) } }
}

/** The variable through which `with-slots.ts` names itself beside the grant it hands down: `<pid>[:<start>]`. */
export const GRANT_WRAPPER_ENV = 'DELORUN_CHECKS_GRANT_WRAPPER'

/** The `with-slots.ts` process that holds a handed-down grant. */
export interface GrantWrapper {
  readonly pid: number
  /** Its start time from `/proc/<pid>/stat` (`processStart`), absent where the system has no `/proc`. */
  readonly start?: string
}

/**
 * A wrapper as {@link GRANT_WRAPPER_ENV} carries it.
 * @param wrapper - the wrapper.
 * @returns `<pid>`, and `:<start>` when its start time is known.
 */
export function wrapperToEnv(wrapper: GrantWrapper): string {
  return `${String(wrapper.pid)}${wrapper.start === undefined ? '' : `:${wrapper.start}`}`
}

/**
 * The wrapper named beside a handed-down grant, if any.
 * @param text - the variable's value.
 * @returns the wrapper, or undefined when the variable is unset.
 * @throws Error when the value is not a wrapper, since a run must not guess whether its grant is still held.
 */
export function wrapperFromEnv(text: string | undefined): GrantWrapper | undefined {
  if (text === undefined) return undefined
  const match = /^(\d+)(?::(\d+))?$/.exec(text)
  if (match === null || Number(match[1]) < 1) throw new Error(`${GRANT_WRAPPER_ENV} must be <pid>[:<start>], got ${text}`)
  return { pid: Number(match[1]), ...match[2] === undefined ? {} : { start: match[2] } }
}

/**
 * Whether the wrapper that handed a grant down still runs, and so still holds the grant: its process is alive and, where
 * its start time was recorded, started then, so a reused process id does not count.
 * @param wrapper - the wrapper.
 * @param processes - whether a process is alive, and when it started.
 * @returns true while the wrapper holds the grant.
 */
export function wrapperHolds(wrapper: GrantWrapper, processes: { readonly alive: (pid: number) => boolean, readonly startOf: (pid: number) => string | undefined }): boolean {
  return processes.alive(wrapper.pid) && (wrapper.start === undefined || processes.startOf(wrapper.pid) === wrapper.start)
}

/**
 * The process whose `held-<pid>.json` records a run's grant, which the run may shrink ({@link shrinkHeld}): the run itself
 * when it took the grant, or the parent that took it and re-executed the run in a memory scope. `systemd-run --scope`
 * executes the command in its own process, so the re-executed run is the parent's child, and a holder handed down in
 * {@link GRANT_ENV} counts only when it is the run's parent: a copied or stale value never shrinks another run's grant.
 * @param took - whether this process took the grant itself.
 * @param inherited - the grant a parent handed down, if any.
 * @param self - this process's id and its parent's.
 * @returns the holder, or undefined when the run may shrink no grant.
 */
export function grantHolder(took: boolean, inherited: SlotGrant | undefined, self: { readonly pid: number, readonly ppid: number }): number | undefined {
  if (took) return self.pid
  return inherited?.holder !== undefined && inherited.holder === self.ppid ? inherited.holder : undefined
}

/** What a run or command asks for. */
export interface SlotDemand {
  /** The slots it can use. */
  readonly want: number
  /** The fewest slots it can run with; at most `want`. */
  readonly min: number
  /** The memory it needs at least, in bytes; it is granted at least this, and the slots' share of the budget beyond it. */
  readonly memoryBytes: number
  /** Whether it installs, builds or runs the fork suite. */
  readonly disk: boolean
  /** 0 for a push to the trunk, otherwise 1. */
  readonly priority: 0 | 1
  /** What it runs, for `--queue`: such as the worktree and the checks. */
  readonly label: string
  /** The working directory it runs in, which a machine hold's allowed worktrees are matched against. */
  readonly cwd?: string
}

/** A grant. */
export interface SlotGrant {
  readonly slots: number
  readonly memoryBytes: number
  /** Milliseconds the run waited for it. */
  readonly waitedMs: number
  /** The process whose `held-<pid>.json` records the grant, when a parent run handed the grant down with it. */
  readonly holder?: number
}

/** What a holder still needs: the most its unfinished work can hold at once. */
export interface SlotNeed {
  readonly slots: number
  readonly memoryBytes: number
  /** Whether it still needs a disk-heavy place. */
  readonly disk: boolean
}

// `start` is the process's start time from QueueHost.startOf; a file without one is checked by the process id alone.
const Request = z.strictObject({ pid: z.number().int(), start: z.string().optional(), want: z.number().int().positive(), min: z.number().int().positive(), memoryBytes: z.number().nonnegative(), disk: z.boolean(), priority: z.union([z.literal(0), z.literal(1)]), label: z.string(), since: z.number() })
// The working directory of a waiting request lives in its own file, so the request file keeps the format older worktrees read.
const Cwd = z.strictObject({ pid: z.number().int(), start: z.string().optional(), cwd: z.string() })
// So does the mark of the rule by which the request starts beside the queue's head.
const Rule = z.strictObject({ pid: z.number().int(), start: z.string().optional(), backfill: z.number().int() })

/**
 * The rule by which a request of this code starts beside the queue's head, which its `rule-<pid>.json` names: within the
 * slot, memory and disk-heavy place bounds of `decide` for every request waiting ahead of it, a disk-heavy request
 * included. Rule 1 bounded it by the head alone.
 */
export const BACKFILL_RULE = 2
// `since` is when the run was granted; `requested` is when it asked, its place in the queue.
const Held = z.strictObject({ pid: z.number().int(), start: z.string().optional(), slots: z.number().int().positive(), memoryBytes: z.number().nonnegative(), disk: z.boolean(), priority: z.union([z.literal(0), z.literal(1)]), label: z.string(), since: z.number(), requested: z.number() })

const MAX_DATE_MILLISECONDS = 8.64e15
const Hold = z.strictObject({ reason: z.string(), since: z.number().min(0).max(MAX_DATE_MILLISECONDS), allow: z.array(z.string()) })

/** A machine hold, as read from `hold.json`. */
export type SlotHold = z.infer<typeof Hold>

/** The reason of a hold file that cannot be read. */
export const UNREADABLE_HOLD = 'hold file unreadable'

/** A waiting request, as read from its file. */
export type SlotRequest = z.infer<typeof Request> & {
  readonly file: string
  readonly cwd?: string
  /** Set when the request carries no mark of {@link BACKFILL_RULE}, or an earlier rule's: older code, which `decide` never counts on to start beside the head. */
  readonly oldRule?: true
}
/** A holder, as read from its file. */
export type SlotHolder = z.infer<typeof Held> & { readonly file: string }

/** Where the budget lives: its directory, and the previous queue's directory and lock file. */
export interface SlotPaths {
  readonly dir: string
  readonly oldQueue: string
  readonly oldLock: string
}

/** The machine's state as one run sees it. */
export interface SlotState {
  readonly waiting: readonly SlotRequest[]
  readonly holders: readonly SlotHolder[]
  /** A live process of an old worktree that holds the previous queue or lock without a grant here. */
  readonly oldHolder?: number
  /** Live runs of old worktrees waiting in the previous queue, with the priority and time of their tickets. */
  readonly oldWaiting: readonly { readonly pid: number, readonly priority: number, readonly since: number }[]
  /** The machine hold, when `hold.json` exists. */
  readonly hold?: SlotHold
  /** The machine's pressure, when the caller read it; the alarm holds new grants while a resource is over its threshold. */
  readonly pressure?: Pressure
  /**
   * The clock the requests' `since` is on, read only when a later request may start beside a waiting one. Without it no
   * request counts as having waited past {@link HEAD_WAIT_MILLISECONDS}, so later requests start beside a blocked head
   * by the bounds alone.
   */
  readonly now?: () => number
}

/** The hold file's name in the slots directory. */
const HOLD_FILE = 'hold.json'

/**
 * Parse a JSON file's text, or give undefined for text that is not JSON.
 * @param text - the text.
 * @returns the value.
 */
function json(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch (error) {
    // SyntaxError: a file written by another program, or cut short; it is no request.
    void error
    return undefined
  }
}

/**
 * The machine hold, if the slots directory has one. A file that cannot be read or is not a hold counts as a hold, so a
 * damaged file fails closed.
 * @param host - the file system.
 * @param paths - the directories.
 * @returns the hold, or undefined when there is no `hold.json`.
 */
export function readHold(host: QueueHost, paths: SlotPaths): SlotHold | undefined {
  const path = `${paths.dir}/${HOLD_FILE}`
  let text: string | undefined
  try {
    text = host.fs.read(path)
  } catch (unreadable) {
    // EACCES or EISDIR: the file exists but cannot be read, which holds the machine.
    void unreadable
    return { reason: UNREADABLE_HOLD, since: host.fs.modified(path) ?? 0, allow: [] }
  }
  if (text === undefined) return undefined
  const parsed = Hold.safeParse(json(text))
  return parsed.success ? parsed.data : { reason: UNREADABLE_HOLD, since: host.fs.modified(path) ?? 0, allow: [] }
}

/**
 * Hold the machine: write `hold.json` in one step, so a reader never sees it half written.
 * @param host - the file system and clock.
 * @param paths - the directories.
 * @param reason - why the machine is held.
 * @param allow - the worktree roots whose requests are exempt.
 * @returns the lines to print: the hold as `--queue` shows it.
 */
export function holdMachine(host: QueueHost, paths: SlotPaths, reason: string, allow: readonly string[]): string[] {
  const { fs } = host
  fs.ensureDir(paths.dir)
  const path = `${paths.dir}/${HOLD_FILE}`
  const now = host.now()
  const hold: SlotHold = { reason, since: now, allow: [...allow] }
  fs.remove(`${path}.tmp`)
  fs.create(`${path}.tmp`, JSON.stringify(hold))
  fs.rename(`${path}.tmp`, path)
  return describeHold(hold, now)
}

/**
 * Lift the machine hold, damaged or not.
 * @param host - the file system.
 * @param paths - the directories.
 * @returns the line to print.
 */
export function unholdMachine(host: QueueHost, paths: SlotPaths): string[] {
  const path = `${paths.dir}/${HOLD_FILE}`
  const held = host.fs.list(paths.dir).includes(HOLD_FILE)
  host.fs.remove(path)
  host.fs.remove(`${path}.tmp`)
  return [held ? 'machine hold removed; waiting requests proceed in their order' : 'no machine hold was in force']
}

/**
 * Whether a working directory is inside one of a hold's allowed worktrees: equal to a root or below it, so `/w/ab` is not
 * inside `/w/a`.
 * @param hold - the hold.
 * @param cwd - the request's working directory, or undefined when it recorded none.
 * @returns true when the request is exempt.
 */
function allowed(hold: SlotHold, cwd: string | undefined): boolean {
  if (cwd === undefined) return false
  return hold.allow.some((root) => {
    const base = root.replace(/\/+$/, '')
    return cwd === base || cwd.startsWith(`${base}/`)
  })
}

/**
 * The lines that show a hold: the reason, since when, and the allowed worktrees.
 * @param hold - the hold.
 * @param now - the current time in milliseconds.
 * @returns the lines.
 */
export function describeHold(hold: SlotHold, now: number): string[] {
  const lines = [`machine held: ${hold.reason}; since ${new Date(hold.since).toISOString()}, ${String(Math.max(0, Math.round((now - hold.since) / 1000)))} s ago`]
  if (hold.allow.length === 0) lines.push('  allowed worktrees: none')
  for (const root of hold.allow) lines.push(`  allowed worktree: ${root}`)
  return lines
}

/** How much later than a file's last write a process may start and still be taken for the writer: the boot time's resolution. */
const START_SLACK_MILLISECONDS = 2000

/**
 * Whether a process started no later than a file was last written, within the clock's resolution.
 * @param host - the process table.
 * @param pid - the process.
 * @param modified - when the file was last written, or undefined when it is gone.
 * @returns false only when both times are known and the process started after the write.
 */
function startedBefore(host: QueueHost, pid: number, modified: number | undefined): boolean {
  const started = host.startedAt(pid)
  return started === undefined || modified === undefined || started <= modified + START_SLACK_MILLISECONDS
}

/**
 * The live requests and holders, removing the files of dead processes and files that are not requests. A file that is gone
 * by the time it is read is skipped, not removed, since its process may have just replaced it.
 * @param host - the process and file system.
 * @param paths - the directories.
 * @param pressure - reads the machine's pressure, for the alarm; a caller that gives none is not held by it.
 * @returns the waiting requests in serving order, the holders, and an old worktree's holder.
 */
export function readSlots(host: QueueHost, paths: SlotPaths, pressure?: () => Pressure | undefined): SlotState {
  const { fs } = host
  const waiting: SlotRequest[] = []
  const holders: SlotHolder[] = []
  const directories = new Map<number, string>()
  const rules = new Map<number, number>()
  // A process is the one that wrote the file when it runs, is not a thread of another process, and started when the file
  // says; a file without a start time counts only for a process that started before the file was last written.
  const holds = (pid: number, path: string, start?: string): boolean => pid === host.pid
    || (host.alive(pid) && !host.isThread(pid) && (start === undefined ? startedBefore(host, pid, fs.modified(path)) : host.startOf(pid) === start))
  for (const file of fs.list(paths.dir)) {
    const path = `${paths.dir}/${file}`
    const schema = file.startsWith('req-') ? Request : file.startsWith('held-') ? Held : file.startsWith('cwd-') ? Cwd : file.startsWith('rule-') ? Rule : undefined
    if (schema === undefined) continue
    const text = fs.read(path)
    if (text === undefined) continue
    const parsed = schema.safeParse(json(text))
    if (parsed.success && holds(parsed.data.pid, path, parsed.data.start)) {
      if ('backfill' in parsed.data) rules.set(parsed.data.pid, parsed.data.backfill)
      else if ('cwd' in parsed.data) directories.set(parsed.data.pid, parsed.data.cwd)
      else if ('slots' in parsed.data) holders.push({ ...parsed.data, file })
      else waiting.push({ ...parsed.data, file })
    } else if (parsed.success || !file.endsWith('.tmp')) fs.remove(path)
  }
  // A request's working directory comes from the sidecar of the same process; a request without one records none.
  // A request without this code's rule mark is older code's.
  for (const [index, request] of waiting.entries()) {
    const cwd = directories.get(request.pid)
    waiting[index] = { ...request, ...cwd === undefined ? {} : { cwd }, ...rules.get(request.pid) === BACKFILL_RULE ? {} : { oldRule: true as const } }
  }
  waiting.sort((a, b) => a.priority - b.priority || a.since - b.since || a.pid - b.pid)
  // A new run holds a ticket in the previous queue too, waiting or held, so an old run keeps its place; it is not an old run.
  const granted = new Set([...holders, ...waiting].map(each => each.pid))
  const tickets = fs.list(paths.oldQueue).flatMap((file) => {
    const match = /^([01])-(\d+)-(\d+)(\.held)?$/.exec(file)
    const pid = Number(match?.[3])
    return match !== null && pid !== host.pid && !granted.has(pid) && holds(pid, `${paths.oldQueue}/${file}`) ? [{ pid, priority: Number(match[1]), since: Number(match[2]), held: match[4] !== undefined }] : []
  })
  const old = tickets.filter(ticket => ticket.held).map(ticket => ticket.pid)
  const oldWaiting = tickets.filter(ticket => !ticket.held).map(({ pid, priority, since }) => ({ pid, priority, since }))
  const lock = Number(fs.read(paths.oldLock))
  const hold = readHold(host, paths)
  const oldHolder = old[0] ?? (Number.isInteger(lock) && lock > 0 && lock !== host.pid && !granted.has(lock) && holds(lock, paths.oldLock) ? lock : undefined)
  const read = pressure?.()
  return { waiting, holders, oldWaiting, now: host.now, ...oldHolder === undefined ? {} : { oldHolder }, ...hold === undefined ? {} : { hold }, ...read === undefined ? {} : { pressure: read } }
}

/**
 * Whether a holder's request came after a waiting request in the queue's order: a lower priority, or the same priority
 * and a later request time, the process id breaking a tie as the queue does.
 * @param holder - the holder, whose `requested` is its request's time.
 * @param request - the waiting request.
 * @returns true when the holder was queued behind the request.
 */
function requestedAfter(holder: SlotHolder, request: SlotRequest): boolean {
  return holder.priority > request.priority || (holder.priority === request.priority && (holder.requested > request.since || (holder.requested === request.since && holder.pid > request.pid)))
}

/**
 * The grant a waiting request gets now, or undefined while it must wait.
 * @param state - the machine's state, which holds the request among the waiting ones.
 * @param pid - the requesting process.
 * @param budget - the machine's budget.
 * @returns the grant's slots and memory, or why the request waits.
 */
export function decide(state: SlotState, pid: number, budget: SlotBudget): { readonly slots: number, readonly memoryBytes: number } | { readonly waits: string } {
  // A held machine grants nothing new to a request outside the allowed worktrees; holders keep what they have.
  if (state.hold !== undefined && !allowed(state.hold, state.waiting.find(request => request.pid === pid)?.cwd)) return { waits: `machine held: ${state.hold.reason}` }
  // The alarm holds every new grant while the machine has been overloaded for its window. Holders are never interrupted:
  // the pressure falls as they finish, and the waiting requests then proceed in their normal order.
  const overload = overloadOf(state.pressure)
  if (overload !== undefined) return { waits: describeOverload(overload) }
  if (state.oldHolder !== undefined) return { waits: `an old worktree's run in process ${String(state.oldHolder)} holds the machine` }
  let slots = budget.slots - state.holders.reduce((sum, holder) => sum + holder.slots, 0)
  let memory = budget.memoryBytes - state.holders.reduce((sum, holder) => sum + holder.memoryBytes, 0)
  let disk = budget.diskRuns - state.holders.filter(holder => holder.disk).length
  const perSlot = budget.memoryBytes / budget.slots
  const reserve = Math.floor(budget.slots / 4)
  const memoryReserve = budget.memoryBytes / 4
  // A request's declared memory is a ceiling, not a floor: it is reserved what it declares, so a check that declares 4 GiB
  // is reserved 4 GiB whatever its slots. A request that declares none has nothing better to say and keeps the elastic
  // share of the budget its slots would buy, which is what `with-slots` without `--memory-gib` asks for.
  const needOf = (request: SlotRequest): number => request.memoryBytes > 0 ? request.memoryBytes : request.min * perSlot
  const memoryOf = (request: SlotRequest, granted: number): number => request.memoryBytes > 0 ? request.memoryBytes : granted * perSlot
  // The requests the hold does not block, in serving order; the one behind a request is the next to be served after it.
  const active = state.waiting.filter(request => state.hold === undefined || allowed(state.hold, request.cwd))
  const nextOf = (request: SlotRequest): SlotRequest | undefined => active[active.indexOf(request) + 1]
  // What a fitting request is granted from the free slots and memory: what it asks for, at most the machine less the
  // reserve. While another request waits (`contended`), the slots above its minimum also leave the reserve and the next
  // waiting request's minimum free, and so does the memory they buy, so two elastic grants never fill the machine between
  // them; a trunk push may take the reserve.
  const grantOf = (request: SlotRequest, free: number, freeMemory: number, contended: boolean): number => {
    if (request.priority === 0) return Math.max(request.min, Math.min(request.want, free))
    const elastic = Math.min(request.want, free, budget.slots - reserve)
    if (!contended) return Math.max(request.min, elastic)
    const next = nextOf(request)
    const keepSlots = reserve + (next?.min ?? 0)
    const keepMemory = memoryReserve + (next === undefined ? 0 : needOf(next))
    return Math.max(request.min, Math.min(elastic, free - keepSlots, request.memoryBytes > 0 ? elastic : Math.floor((freeMemory - keepMemory) / perSlot)))
  }
  // The first earlier request that does not fit is the head. It holds back every later one, except that a small later
  // request may start beside it while no request ahead is delayed (see `backfills`). A request that waits only for a
  // disk-heavy place holds back the later disk-heavy ones. Each earlier request that would start keeps for itself the grant
  // it would get.
  let ahead: string | undefined
  let diskAhead: string | undefined
  // Each earlier request that does not start in this pass, the head first, with the slots, memory and disk-heavy places
  // held by runs queued after it and granted after it began to wait, and by later requests that start beside it in this
  // pass: what it cannot count on getting back when the runs ahead of it finish. A run queued ahead of it is not late
  // however long it waited for its grant (its request's time, `requested`, gives its place; its grant time, `since`, does
  // not): it waits for that run in any case. Nor is a run that held before it asked, as a lane run is before a trunk push
  // that goes ahead of it: it gets that room back when the run finishes.
  const waitingAhead: { readonly pid: number, readonly since: number, readonly min: number, readonly need: number, readonly disk: number, lateSlots: number, lateMemory: number, lateDisk: number }[] = []
  /**
   * Count an earlier request that does not start in this pass, with the runs late for it.
   * @param request - the request.
   * @param need - the memory it needs.
   */
  const waitsAhead = (request: SlotRequest, need: number): void => {
    // A run granted in the very millisecond the request asked may have started beside it, so it counts: the safe side.
    const later = state.holders.filter(holder => requestedAfter(holder, request) && holder.since >= request.since)
    waitingAhead.push({
      pid: request.pid,
      since: request.since,
      min: request.min,
      need,
      disk: request.disk ? 1 : 0,
      lateSlots: later.reduce((sum, holder) => sum + holder.slots, 0),
      lateMemory: later.reduce((sum, holder) => sum + holder.memoryBytes, 0),
      lateDisk: later.filter(holder => holder.disk).length,
    })
  }
  // A request is granted while another waits when one is behind it, an earlier one waits for a disk-heavy place, or a run
  // of an old worktree waits in the previous queue.
  const contended = (request: SlotRequest): boolean => nextOf(request) !== undefined || diskAhead !== undefined || state.oldWaiting.length > 0
  // A later request may start beside the blocked head when it fits and, for every request waiting ahead of it, the runs
  // late for that one, with this one, leave room for its minimum, memory and disk-heavy place; so each fits as soon as
  // every run queued ahead of it, and every run that held when it asked, has finished, whatever the later runs are doing.
  // Bounding by the head alone would let a run started beside it delay the next request to become the head. A disk-heavy
  // request also needs a free place, which also means that no earlier request waits for one.
  // A request that has waited ahead longer than HEAD_WAIT_MILLISECONDS lets nothing more start beside it.
  let now: number | undefined
  const starvedAhead = (): { readonly pid: number, readonly waited: number } | undefined => {
    if (state.now === undefined) return undefined
    now ??= state.now()
    const read = now
    const starved = waitingAhead.find(earlier => read - earlier.since >= HEAD_WAIT_MILLISECONDS)
    return starved === undefined ? undefined : { pid: starved.pid, waited: read - starved.since }
  }
  const backfills = (request: SlotRequest, need: number): boolean => waitingAhead.length > 0
    && starvedAhead() === undefined
    && request.min <= slots
    && need <= memory
    && (!request.disk || disk > 0)
    && waitingAhead.every(earlier => earlier.lateSlots + request.min <= budget.slots - earlier.min
      && earlier.lateMemory + need <= budget.memoryBytes - earlier.need
      && (!request.disk || earlier.lateDisk + 1 <= budget.diskRuns - earlier.disk))
  for (const request of state.waiting) {
    // A request the hold blocks starts nothing while it lasts, so it neither takes slots nor holds back a later request.
    if (state.hold !== undefined && !allowed(state.hold, request.cwd)) continue
    const need = needOf(request)
    const fits = request.min <= slots && need <= memory
    const diskFree = !request.disk || disk > 0
    if (request.pid === pid) {
      const older = state.oldWaiting.find(ticket => ticket.priority < request.priority || (ticket.priority === request.priority && ticket.since < request.since))
      if (older !== undefined) return { waits: `an old worktree's run in process ${String(older.pid)} arrived earlier and waits in the previous queue` }
      if (ahead !== undefined) {
        if (backfills(request, need)) return { slots: request.min, memoryBytes: need }
        const starved = starvedAhead()
        return { waits: starved === undefined ? ahead : `the request of process ${String(starved.pid)} has waited ${String(Math.round(starved.waited / 1000))} s ahead in the queue, so nothing more starts beside it until it does` }
      }
      if (request.disk && diskAhead !== undefined) return { waits: diskAhead }
      if (request.min > slots) return { waits: `${String(slots)} of ${String(budget.slots)} slots are free and it needs ${String(request.min)}` }
      if (!fits) return { waits: `${(memory / 1024 ** 3).toFixed(1)} GiB of memory is free and it needs ${(need / 1024 ** 3).toFixed(1)} GiB` }
      if (!diskFree) return { waits: `the ${String(budget.diskRuns)} disk-heavy places are taken` }
      const granted = grantOf(request, slots, memory, contended(request))
      return { slots: granted, memoryBytes: Math.min(memory, memoryOf(request, granted)) }
    }
    if (!fits) {
      waitsAhead(request, need)
      ahead ??= `the request of process ${String(request.pid)} is ahead in the queue`
      continue
    }
    if (ahead !== undefined) {
      // A run does not count on an unmarked request, of older code, to start beside the head, so it keeps no room for it
      // and counts it as waiting (see `BACKFILL_RULE`).
      if (request.oldRule === true || !backfills(request, need)) {
        waitsAhead(request, need)
        continue
      }
      slots -= request.min
      memory -= need
      if (request.disk) disk -= 1
      for (const earlier of waitingAhead) {
        earlier.lateSlots += request.min
        earlier.lateMemory += need
        if (request.disk) earlier.lateDisk += 1
      }
      continue
    }
    const takes = grantOf(request, slots, memory, contended(request))
    const takesMemory = Math.min(memory, memoryOf(request, takes))
    slots -= takes
    memory -= takesMemory
    if (!request.disk) continue
    if (diskFree) disk -= 1
    else diskAhead ??= `the request of process ${String(request.pid)} waits ahead for a disk-heavy place`
  }
  return { waits: 'its request is gone' }
}

/**
 * Whether a process that has just recorded its grant gives it back: an old worktree's run holds the machine, or the
 * holders overfill the slots, the memory or the disk-heavy places and the process holds the latest grant among those
 * that use the overfilled resource.
 * @param state - the machine's state read after the grant was recorded.
 * @param pid - the process.
 * @param budget - the machine's budget.
 * @returns true when the process must wait again.
 */
export function stepsBack(state: SlotState, pid: number, budget: SlotBudget): boolean {
  if (state.oldHolder !== undefined) return true
  const latest = (holders: readonly SlotHolder[]): number | undefined => [...holders].sort((a, b) => a.priority - b.priority || a.requested - b.requested || a.pid - b.pid).at(-1)?.pid
  const disk = state.holders.filter(holder => holder.disk)
  const overfilled = [
    state.holders.reduce((sum, holder) => sum + holder.slots, 0) > budget.slots ? state.holders : [],
    state.holders.reduce((sum, holder) => sum + holder.memoryBytes, 0) > budget.memoryBytes ? state.holders : [],
    disk.length > budget.diskRuns ? disk : [],
  ]
  return overfilled.some(holders => latest(holders) === pid)
}

/** The memory variable that overrides the machine's budget, named in the refusal of a run the budget cannot hold. */
const MEMORY_BUDGET_ENV = 'DELORUN_CHECKS_MEMORY_GIB'

/**
 * The refusal of a run that declares more memory than the whole budget, which no wait can ever grant, or undefined when
 * the budget can hold it once the runs ahead of it finish.
 * @param budget - the machine's budget.
 * @param demand - what the run asks for.
 * @returns the reason, naming the need, the budget and both ways to give the run room.
 */
export function overBudget(budget: SlotBudget, demand: Pick<SlotDemand, 'memoryBytes' | 'label'>): string | undefined {
  if (demand.memoryBytes <= budget.memoryBytes) return undefined
  const need = (demand.memoryBytes / 1024 ** 3).toFixed(1)
  return `${demand.label} needs ${need} GiB of memory at once, and this machine's whole budget is ${(budget.memoryBytes / 1024 ** 3).toFixed(1)} GiB, so it would wait for ever; nothing was run. Give the machine more memory (in WSL, raise memory= in %UserProfile%\\.wslconfig on Windows and restart WSL; the budget is the memory the machine reports less an eighth), or, when the machine has the room, set ${MEMORY_BUDGET_ENV} to at least ${need}`
}

/**
 * Wait for a grant and hold it until the process ends.
 * @param host - the process and file system.
 * @param paths - the directories.
 * @param budget - the machine's budget.
 * @param demand - what the run asks for.
 * @param pressure - reads the machine's pressure for the alarm; a caller that gives none is not held by it.
 * @returns the grant.
 * @throws Error, before anything is queued, when the run declares more memory than the whole budget ({@link overBudget}).
 */
export async function takeSlots(host: QueueHost, paths: SlotPaths, budget: SlotBudget, demand: SlotDemand, pressure?: () => Pressure | undefined): Promise<SlotGrant> {
  // Slots are clamped to the budget below; memory cannot be, because a check's figure is what it needs to run.
  const refused = overBudget(budget, demand)
  if (refused !== undefined) throw new Error(refused)
  const { fs } = host
  fs.ensureDir(paths.dir)
  fs.ensureDir(paths.oldQueue)
  const want = Math.max(1, Math.min(demand.want, budget.slots))
  const min = Math.max(1, Math.min(demand.min, want))
  const since = host.now()
  const stamp = `${String(demand.priority)}-${String(since).padStart(MILLISECONDS_WIDTH, '0')}-${String(host.pid)}`
  const request = `${paths.dir}/req-${stamp}.json`
  const held = `${paths.dir}/held-${String(host.pid)}.json`
  const directory = `${paths.dir}/cwd-${String(host.pid)}.json`
  const rule = `${paths.dir}/rule-${String(host.pid)}.json`
  const waitingTicket = `${paths.oldQueue}/${stamp}`
  const ticket = `${waitingTicket}.held`
  // The rename replaces the file in one step, so a reader never finds it missing while it is rewritten.
  const write = (path: string, value: object): void => {
    fs.remove(`${path}.tmp`)
    fs.create(`${path}.tmp`, JSON.stringify(value))
    fs.rename(`${path}.tmp`, path)
  }
  const start = host.startOf(host.pid)
  const asked = { pid: host.pid, ...start === undefined ? {} : { start }, want, min, memoryBytes: demand.memoryBytes, disk: demand.disk, priority: demand.priority, label: demand.label, since }
  // The sidecar is written first, so a reader that finds the request finds its working directory.
  if (demand.cwd !== undefined) write(directory, { pid: host.pid, ...start === undefined ? {} : { start }, cwd: demand.cwd })
  write(rule, { pid: host.pid, ...start === undefined ? {} : { start }, backfill: BACKFILL_RULE })
  write(request, asked)
  // The same ticket in the previous queue keeps an old run that arrived later behind this one.
  fs.create(waitingTicket, '')
  host.guard(() => { fs.remove(request); fs.remove(directory); fs.remove(rule); fs.remove(held); fs.remove(shrinkFile(paths, host.pid)); fs.remove(waitingTicket); fs.remove(ticket) })
  let said: string | undefined
  let lastReport = since
  for (;;) {
    const state = readSlots(host, paths, pressure)
    const decision = decide(state, host.pid, budget)
    if ('slots' in decision) {
      write(held, { pid: host.pid, ...start === undefined ? {} : { start }, slots: decision.slots, memoryBytes: decision.memoryBytes, disk: demand.disk, priority: demand.priority, label: demand.label, since: host.now(), requested: since })
      fs.remove(request)
      // Another run may have claimed in the same instant: the later claim on each overfilled resource steps back.
      const after = readSlots(host, paths, pressure)
      if (!stepsBack(after, host.pid, budget)) {
        fs.remove(directory)
        fs.remove(rule)
        fs.rename(waitingTicket, ticket)
        return { slots: decision.slots, memoryBytes: decision.memoryBytes, waitedMs: host.now() - since }
      }
      fs.remove(held)
      write(request, asked)
    } else {
      const position = state.waiting.findIndex(each => each.pid === host.pid) + 1
      const now = host.now()
      const line = `run-checks: waiting for ${String(min)} of ${String(budget.slots)} slots: ${decision.waits}; position ${String(position)} of ${String(state.waiting.length)}, ${String(state.holders.length)} run(s) holding slots`
      if (line !== said || now - lastReport >= WAIT_REPORT_MILLISECONDS) {
        host.say(`${line}; waited ${String(Math.round((now - since) / 1000))} s (\`run-checks --queue\` shows the holders)\n`)
        said = line
        lastReport = now
      }
    }
    await host.sleep(SLOT_POLL_MILLISECONDS)
  }
}

/**
 * The file a shrink writes before it renames it over the holder's file. Its name starts with neither `req-` nor `held-`, so
 * no reader, of this worktree or an older one, counts the holder twice while both exist.
 * @param paths - the directories.
 * @param holder - the holder's process.
 * @returns the path.
 */
function shrinkFile(paths: SlotPaths, holder: number): string {
  return `${paths.dir}/shrink-${String(holder)}.json.tmp`
}

/**
 * Give back what a holder no longer needs: rewrite its `held-<pid>.json` with the smaller of what it holds and what it still
 * needs, for the slots (at least one) and the memory, and without its disk-heavy place when it needs none. A shrink never
 * grows a grant. It keeps every other field, so the order of claims (`requested`) and the time held stay, and writes no key
 * the file did not have, since an older worktree's reader removes a holder's file with a key it does not know. The new file
 * replaces the old one by a rename, so a reader finds the old grant or the new one and never none; a reader that saw the old
 * one only waits a poll longer, so the shrink needs no lock. The holder's process is the run itself, or the run that took the
 * grant and re-executed it, which waits for it ({@link grantHolder}). A file of another process, of a process whose id a
 * later one reuses, or without the start time that tells the two apart is left alone, and the holder's release removes the
 * file when it ends, as before.
 * @param host - the file system and process table.
 * @param paths - the directories.
 * @param holder - the process whose file records the grant.
 * @param need - what the holder still needs.
 * @returns the holder as rewritten, or undefined when nothing was given back: the file is gone, is not this holder's,
 * records no start time, or holds no more than the need.
 */
export function shrinkHeld(host: QueueHost, paths: SlotPaths, holder: number, need: SlotNeed): SlotHolder | undefined {
  const { fs } = host
  const file = `held-${String(holder)}.json`
  const text = fs.read(`${paths.dir}/${file}`)
  if (text === undefined) return undefined
  const parsed = Held.safeParse(json(text))
  if (!parsed.success || parsed.data.pid !== holder || parsed.data.start === undefined || !host.alive(holder) || host.startOf(holder) !== parsed.data.start) return undefined
  const held = parsed.data
  const slots = Math.max(1, Math.min(held.slots, Math.ceil(need.slots)))
  const memoryBytes = Math.min(held.memoryBytes, Math.max(0, need.memoryBytes))
  const disk = held.disk && need.disk
  if (slots === held.slots && memoryBytes === held.memoryBytes && disk === held.disk) return undefined
  const shrunk = { ...held, slots, memoryBytes, disk }
  const temporary = shrinkFile(paths, holder)
  fs.remove(temporary)
  fs.create(temporary, JSON.stringify(shrunk))
  fs.rename(temporary, `${paths.dir}/${file}`)
  return { ...shrunk, file }
}

/** Where a budget's figures came from, so `--queue` shows the derivation rather than a bare number. */
export interface BudgetOrigin {
  /** The machine's memory, before the headroom. */
  readonly machineBytes: number
  /** The memory kept outside the runs. */
  readonly headroomBytes: number
  /** The CPUs the machine reports. */
  readonly cpus: number
  /** The variables that overrode a measured figure, and their values. */
  readonly overrides: readonly string[]
  /** The disk's `rotational` flag, or undefined where the machine reports none. */
  readonly rotational?: boolean
  /** A declared figure far above the hardware, which the queue reports rather than overrides. */
  readonly warning?: string
}

/**
 * The line that says how the budget was derived: the machine's memory, the headroom taken off it, the CPUs, and each
 * variable that overrode a measured figure.
 * @param budget - the machine's budget.
 * @param origin - where the figures came from.
 * @returns the line.
 */
export function describeBudgetOrigin(budget: SlotBudget, origin: BudgetOrigin): string {
  const gib = (bytes: number): string => `${(bytes / 1024 ** 3).toFixed(1)} GiB`
  const disk = origin.rotational === undefined ? 'no disk reported' : origin.rotational ? 'a spinning disk' : 'a disk that reports no seek cost'
  const overrides = origin.overrides.length === 0 ? '' : `; overridden by ${origin.overrides.join(', ')}`
  return `budget: ${String(origin.cpus)} CPUs, ${gib(origin.machineBytes)} of memory less ${gib(origin.headroomBytes)} of headroom is ${gib(budget.memoryBytes)}, ${String(budget.diskRuns)} disk-heavy places (${disk})${overrides}`
}

/**
 * The lines `run-checks --queue` prints: the budget, each holder with its slots, memory and how long it has held, and each
 * waiting request in serving order.
 * @param state - the machine's state.
 * @param budget - the machine's budget.
 * @param now - the current time in milliseconds.
 * @param origin - where the budget's figures came from, when the caller knows.
 * @returns the lines, the machine hold first when there is one.
 */
export function describeSlots(state: SlotState, budget: SlotBudget, now: number, origin?: BudgetOrigin): string[] {
  const gib = (bytes: number): string => `${(bytes / 1024 ** 3).toFixed(1)} GiB`
  const used = state.holders.reduce((sum, holder) => sum + holder.slots, 0)
  const lines = state.hold === undefined ? [] : describeHold(state.hold, now)
  const overload = overloadOf(state.pressure)
  if (overload !== undefined) lines.push(`alarm: ${describeOverload(overload)}; new grants wait, holders keep theirs`)
  lines.push(`slots: ${String(used)} of ${String(budget.slots)} held, ${String(budget.diskRuns)} disk-heavy places, ${gib(budget.memoryBytes)} of memory; ${String(state.waiting.length)} waiting`)
  if (origin !== undefined && origin.warning !== undefined) lines.push(`  warning: ${origin.warning}`)
  if (origin !== undefined) lines.push(`  ${describeBudgetOrigin(budget, origin)}`)
  if (state.oldHolder !== undefined) lines.push(`  an old worktree's run in process ${String(state.oldHolder)} holds the whole machine`)
  if (state.oldWaiting.length > 0) lines.push(`  ${String(state.oldWaiting.length)} run(s) of old worktrees wait in the previous queue`)
  for (const holder of state.holders) lines.push(`  holding: process ${String(holder.pid)}, ${String(holder.slots)} slots, ${gib(holder.memoryBytes)}${holder.disk ? ', disk-heavy' : ''}${holder.priority === 0 ? ', trunk' : ''}, for ${String(Math.round((now - holder.since) / 1000))} s: ${holder.label}`)
  state.waiting.forEach((request, index) => { lines.push(`  waiting ${String(index + 1)}: process ${String(request.pid)}, ${String(request.min)}-${String(request.want)} slots${request.disk ? ', disk-heavy' : ''}${request.priority === 0 ? ', trunk' : ''}, for ${String(Math.round((now - request.since) / 1000))} s: ${request.label}`) })
  return lines
}
