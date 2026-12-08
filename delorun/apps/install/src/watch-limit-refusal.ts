/**
 * How the limit of watched folders reads (#293). When this user's watches are used up, `fs.watch` throws `ENOSPC` with
 * the system call `watch` (Node's name for `inotify_add_watch`). That is not a full disk, so
 * [the file-system refusal](./file-system-refusal.ts) leaves it alone, and this module gives it words of its own:
 * `WATCH_LIMIT`, the limit's name and its value where Linux reports one, and the two remedies: raise the limit, which
 * needs root and so is the person's step, or close other programs that watch many folders.
 *
 * The CLI's home process goes on without a watch it can do without and logs {@link watchLimitWarning}; a command whose
 * purpose is the watch, such as `delorun plugin dev`, stops with {@link watchLimitRefusal}. The launcher and `delorun`
 * list {@link watchLimitDescriber} beside the file-system one.
 *
 * @module @delorun/install/watch-limit-refusal
 */
import { readFileSync } from 'node:fs'
import { codedReason, refusalDescriber, type Refusal, type RefusalDescriber } from '@delorun/home'

/** The code a refusal for the watch limit carries. */
export const WATCH_LIMIT = 'WATCH_LIMIT'

/** The Linux setting that limits the folders one user watches. */
export const WATCH_LIMIT_SETTING = 'fs.inotify.max_user_watches'

/** Where Linux reports {@link WATCH_LIMIT_SETTING}'s value. */
const WATCH_LIMIT_FILE = '/proc/sys/fs/inotify/max_user_watches'

/** The value a remedy raises the limit to at least: what many Linux distributions now ship, and editors recommend. */
export const RAISED_WATCH_LIMIT = 524_288

/** The system calls, as Node names them in an error's `syscall`, that add a watch. */
const WATCH_CALLS: ReadonlySet<string> = new Set(['watch', 'inotify_add_watch'])

/**
 * Whether a failure is the watch limit: `ENOSPC` from a system call that adds a watch.
 * @param error - the error.
 * @returns true for the watch limit.
 */
export function isWatchLimitFailure(error: Error): boolean {
  const { code, syscall } = error as NodeJS.ErrnoException
  return code === 'ENOSPC' && typeof syscall === 'string' && WATCH_CALLS.has(syscall)
}

/**
 * The limit's value now, read from {@link WATCH_LIMIT_FILE}.
 * @param read - reads the file; the system's by default.
 * @returns the value, or undefined where it cannot be read, as on a system other than Linux.
 */
export function currentWatchLimit(read: () => string = () => readFileSync(WATCH_LIMIT_FILE, 'utf8')): number | undefined {
  try {
    const value = Number(read().trim())
    return Number.isSafeInteger(value) && value > 0 ? value : undefined
  } catch {
    return undefined
  }
}

/** What the watch-limit words are built from. */
export interface WatchLimitFacts {
  /** The folder whose watch failed, when the error names it. */
  readonly path: string | undefined
  /** The limit's value now, where it can be read. */
  readonly limit: number | undefined
  /** The operating system, which decides whether the Linux setting is named. */
  readonly platform: NodeJS.Platform
}

/**
 * The facts of a watch-limit failure on this computer.
 * @param error - an error {@link isWatchLimitFailure} accepts.
 * @param limit - the limit's value now; read from the system by default.
 * @param platform - the operating system; this one by default.
 * @returns the facts.
 */
export function watchLimitFacts(error: Error, limit: number | undefined = currentWatchLimit(), platform: NodeJS.Platform = process.platform): WatchLimitFacts {
  const { path } = error as NodeJS.ErrnoException
  return { path: typeof path === 'string' && path !== '' ? path : undefined, limit, platform }
}

/**
 * Why the watch failed, as a coded reason.
 * @param facts - the failure's facts.
 * @returns `WATCH_LIMIT: …`.
 */
export function watchLimitReason(facts: WatchLimitFacts): string {
  const setting = facts.platform === 'linux' ? ` (${WATCH_LIMIT_SETTING}${facts.limit === undefined ? '' : `, now ${String(facts.limit)}`})` : ''
  const folder = facts.path === undefined ? 'a folder' : facts.path
  return codedReason(WATCH_LIMIT, `this computer's limit of watched folders is used up${setting}, so Delorun could not watch ${folder}; other programs, such as editors and bundlers, hold most of them`)
}

/**
 * What the person can do: raise the limit, which needs root, or close other programs that watch folders.
 * @param facts - the failure's facts.
 * @returns the remedies.
 */
export function watchLimitRemedies(facts: WatchLimitFacts): string[] {
  const close = 'close other programs that watch many folders, such as editors and bundlers, then run the same command again.'
  if (facts.platform !== 'linux') return [`Close ${close.slice('close '.length)}`]
  const raised = Math.max(RAISED_WATCH_LIMIT, (facts.limit ?? 0) * 2)
  return [
    `Raise the limit, which needs root: sudo sysctl ${WATCH_LIMIT_SETTING}=${String(raised)}. To keep it after a restart: echo ${WATCH_LIMIT_SETTING}=${String(raised)} | sudo tee /etc/sysctl.d/90-delorun-watches.conf`,
    `Or ${close}`,
  ]
}

/**
 * The refusal of a command whose purpose is the watch.
 * @param error - an error {@link isWatchLimitFailure} accepts.
 * @param facts - the failure's facts; read from this computer by default.
 * @returns the refusal.
 */
export function watchLimitRefusal(error: Error, facts: WatchLimitFacts = watchLimitFacts(error)): Refusal {
  return { lead: 'Delorun could not watch a folder it needs.', reason: watchLimitReason(facts), remedies: watchLimitRemedies(facts) }
}

/**
 * The warning the home process logs when it goes on without a watch.
 * @param error - an error {@link isWatchLimitFailure} accepts.
 * @param notFollowed - what Delorun does not follow without the watch, as one or more sentences.
 * @param facts - the failure's facts; read from this computer by default.
 * @returns the warning, one line.
 */
export function watchLimitWarning(error: Error, notFollowed: string, facts: WatchLimitFacts = watchLimitFacts(error)): string {
  return `Delorun runs on without watching ${facts.path ?? 'a folder'}: ${watchLimitReason(facts)}. ${notFollowed} ${watchLimitRemedies(facts).join(' ')}`
}

/** Describes the watch limit; the launcher and `delorun` list it beside the file-system describer. */
export const watchLimitDescriber: RefusalDescriber<Error> = refusalDescriber(Error, error => watchLimitRefusal(error), isWatchLimitFailure)
