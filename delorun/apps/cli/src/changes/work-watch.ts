/**
 * The home process's side of a work session (contract C21, "Work sessions"): while a session is open, each settled
 * change in the plugin's folder loads live in the running Host through [`loadWorkSession`](../../../../packages/changes/src/work.ts),
 * which copies the folder's content into the plugin's active directory and reloads the Host as `changes.reload` does
 * ([reload](./reload.ts)), going back to the content that last loaded when the reload fails.
 *
 * Delorun watches the folder itself instead of setting upstream's `hmr.root`, because the Host loads the plugin from its
 * active directory, so a source watch of the folder would watch files that are not loaded.
 *
 * The watcher follows `changes/profiles/<profile>/work-session.json`, so a session opened or closed by
 * `delorun changes work` or `done` is noticed, and while one is open it watches the plugin's folder recursively, leaving
 * out `.git`. Events are debounced; loads run one at a time under the profile write lock. At the session's end time
 * the watcher ends it without the person through the injected `expire`, which approves nothing and puts the version the
 * session started from back, and logs why it ended.
 *
 * As in the [unreviewed watcher](./unreviewed-watch.ts), one exception defers a load, never drops it (#300): when every
 * change that settled is under `src/` of a folder a running `delorun plugin dev` builds ([plugin dev patch](./plugin-dev-patch.ts)),
 * the change alone changes nothing the plugin loads, so the watcher waits for the build's output, whose load carries the
 * edit, and the plugin loads once per save. Any load ends the wait; when none comes within {@link DEV_BUILD_WAIT_MS},
 * because the build failed, wrote nothing outside `src/` or never ran, the folder loads then.
 *
 * @module @delorun/cli/changes/work-watch
 */
import { mkdirSync, watch, type FSWatcher, type WatchListener } from 'node:fs'
import { sep } from 'node:path'
import {
  CHANGES_ENTRIES,
  EXCLUDED_DIRECTORY,
  isChangesError,
  loadWorkSession,
  profileChangesDirectory,
  readWorkSession,
  WORK_SESSION_MAX_MINUTES,
  workFinishedLine,
  type ReloadHost,
  type WorkFinished,
  type WorkSync,
} from '@delorun/changes'
import { PRIVATE_DIR_MODE } from '@delorun/contract-home-layout'
import { isWatchLimitFailure, WATCH_LIMIT, watchLimitFacts, watchLimitReason, watchLimitRemedies, watchLimitWarning } from '@delorun/install'
import type { DelorunLogger } from '@delorun/logs'
import { DEV_BUILD_WAIT_MS, devBuildsSource, isSourceChange } from './plugin-dev-patch.ts'

/** How long, in milliseconds, the folder and the session record stay quiet before a change loads. */
export const WORK_DEBOUNCE_MS = 300

/** The profile whose work sessions the home process follows. */
export interface WorkWatchOptions {
  /** The Delorun home. */
  readonly home: string
  /** The profile's name. */
  readonly profile: string
  /** The profile's directory. */
  readonly profileDir: string
  /** Reloads the running Host ([reload](./reload.ts)). */
  readonly reload: ReloadHost
  /** The home process's logger, which receives every load and failure. */
  readonly logger: DelorunLogger
  /**
   * End the open session without the person once its end time passed; the start module passes the `@delorun/changes/stop`
   * entry's function with the reason `expired` and the Host's reload.
   * @returns what ending it did; undefined when no session's end time passed.
   */
  readonly expire: () => Promise<WorkFinished | undefined>
  /** How long events settle before a load; {@link WORK_DEBOUNCE_MS} by default. */
  readonly debounceMs?: number
  /** How long a deferred change under `src/` waits for its build; {@link DEV_BUILD_WAIT_MS} by default. */
  readonly buildWaitMs?: number
  /** The clock that decides when a session's end time passed; `() => new Date()` by default. */
  readonly now?: () => Date
}

/** A running watcher. */
export interface WorkWatch {
  /**
   * Stop watching and wait for a load in progress.
   * @returns when nothing of the watcher runs.
   */
  close(): Promise<void>
}

/**
 * Whether a watch event names a path inside a `.git` directory, which is not part of a plugin's content.
 * @param name - a path relative to the watched folder, as a watch event names it.
 * @returns whether it is inside a `.git` directory.
 */
export function inGit(name: string | null): boolean {
  return name !== null && name.split(sep).includes(EXCLUDED_DIRECTORY)
}

/**
 * Watch a path without keeping the process alive; a watcher that fails later is logged and stays closed.
 * @param logger - receives the failure.
 * @param path - the folder or directory.
 * @param recursive - whether to watch below it.
 * @param listener - receives each event.
 * @returns the watcher.
 * @throws the filesystem error when the path cannot be watched.
 */
export function openWatch(logger: DelorunLogger, path: string, recursive: boolean, listener: WatchListener<string>): FSWatcher {
  const watcher = watch(path, { recursive, persistent: false }, listener)
  watcher.on('error', (error) => { logger.warn(`Delorun stopped watching ${path}: ${error.message}`) })
  return watcher
}

/**
 * Watch a path the home process can run without. When this computer's limit of watched folders is used up (#293), it
 * logs a warning in the limit's own words, naming what Delorun does not follow, and goes on without the watch.
 * @param logger - receives the warning and a later failure.
 * @param words - the watcher's words for a failed watch, which give the limit's remedies once.
 * @param path - the folder or directory.
 * @param recursive - whether to watch below it.
 * @param listener - receives each event.
 * @param notFollowed - what Delorun does not follow without this watch, as one or more sentences.
 * @returns the watcher, or undefined when the limit kept the watch from opening.
 * @throws any other filesystem error the watch raises.
 */
export function openOptionalWatch(logger: DelorunLogger, words: WatchFailureWords, path: string, recursive: boolean, listener: WatchListener<string>, notFollowed: string): FSWatcher | undefined {
  const opened = openWatchUnlessLimit(logger, path, recursive, listener)
  if (opened instanceof Error) {
    logger.warn(words.warning(opened, notFollowed))
    return undefined
  }
  return opened
}

/**
 * Watch a path, or hand back the watch limit's error when this computer's limit of watched folders is used up.
 * @param logger - receives a later failure.
 * @param path - the folder or directory.
 * @param recursive - whether to watch below it.
 * @param listener - receives each event.
 * @returns the watcher, or the watch limit's error.
 * @throws any other filesystem error the watch raises.
 */
export function openWatchUnlessLimit(logger: DelorunLogger, path: string, recursive: boolean, listener: WatchListener<string>): FSWatcher | Error {
  try {
    return openWatch(logger, path, recursive, listener)
  } catch (error) {
    if (error instanceof Error && isWatchLimitFailure(error)) return error
    throw error
  }
}

/** The reason a watcher logs for the watch limit after it has logged the remedies once. */
export const WATCH_LIMIT_AGAIN = `${WATCH_LIMIT}: this computer's limit of watched folders is still used up; an earlier warning says how to raise it.`

/**
 * One watcher's words for a failed watch. Once the limit is used up every later watch fails too, and a watcher retries
 * at each refresh, so the limit's remedies are logged once and each later failure gets a short line.
 */
export interface WatchFailureWords {
  /**
   * Why a watch failed: the watch limit's reason and remedies the first time, {@link WATCH_LIMIT_AGAIN} after, and any
   * other error's message.
   */
  readonly reason: (error: unknown) => string
  /** The warning for a watch the watcher goes on without ([`watchLimitWarning`](../../../install/src/watch-limit-refusal.ts)), which gives the remedies. */
  readonly warning: (error: Error, notFollowed: string) => string
}

/**
 * Words for one watcher's failed watches.
 * @returns the words, which have given no remedies yet.
 */
export function watchFailureWords(): WatchFailureWords {
  let explained = false
  return {
    reason: (error) => {
      if (!(error instanceof Error && isWatchLimitFailure(error))) return error instanceof Error ? error.message : String(error)
      if (explained) return WATCH_LIMIT_AGAIN
      explained = true
      const facts = watchLimitFacts(error)
      return `${watchLimitReason(facts)}. ${watchLimitRemedies(facts).join(' ')}`
    },
    warning: (error, notFollowed) => {
      explained = true
      return watchLimitWarning(error, notFollowed)
    },
  }
}

/**
 * Follow the profile's work sessions and load each settled change of the open session's folder. A settled change that
 * lies wholly under `src/` of a folder a running `delorun plugin dev` builds is deferred to that build, whose output
 * loads with it; any load ends the wait, and the folder loads when none comes within the build wait.
 * @param options - the profile, the Host's reload, the logger, the debounce and the build wait.
 * @returns the watcher.
 */
export function watchWork(options: WorkWatchOptions): WorkWatch {
  const { home, profile, profileDir, reload, logger, expire } = options
  const debounceMs = options.debounceMs ?? WORK_DEBOUNCE_MS
  const buildWaitMs = options.buildWaitMs ?? DEV_BUILD_WAIT_MS
  const now = options.now ?? (() => new Date())
  const ctx = { home, profile, profileDir, now }
  let timer: NodeJS.Timeout | undefined
  let ending: NodeJS.Timeout | undefined
  let settling = Promise.resolve()
  let folder: { readonly source: string, readonly watcher: FSWatcher } | undefined
  /** Whether every event settling now names a path under `src/` of the session's folder; undefined when none settles. */
  let sourceOnly: boolean | undefined
  /** The load that ends a deferred change's wait for its build. */
  let buildWait: NodeJS.Timeout | undefined

  const open = (path: string, recursive: boolean, listener: WatchListener<string>): FSWatcher => openWatch(logger, path, recursive, listener)
  const words = watchFailureWords()
  // The load reads the whole folder, so it carries every change a wait deferred and ends the wait.
  const loadNow = (): void => {
    clearTimeout(buildWait)
    buildWait = undefined
    settling = settling.then(settle)
  }
  // Load once events settle; changed names the path a folder event gave, and undefined (the session record, the end
  // time, the start) loads whatever it is.
  const schedule = (changed?: string | null): void => {
    sourceOnly = (sourceOnly ?? true) && changed !== undefined && isSourceChange(changed)
    clearTimeout(timer)
    timer = setTimeout(() => {
      const deferred = sourceOnly === true
      sourceOnly = undefined
      const source = folder?.source
      // Decided once per settle: the patch, the package and the registrations are read here, not on each event.
      if (!deferred || source === undefined || !devBuildsSource(home, profileDir, source)) {
        loadNow()
        return
      }
      // The wait runs from the first deferred change, so no edit waits longer than the build wait.
      if (buildWait !== undefined) return
      buildWait = setTimeout(loadNow, buildWaitMs)
      buildWait.unref()
    }, debounceMs)
    timer.unref()
  }
  const follow = (source: string | undefined): void => {
    if (folder?.source === source) return
    if (folder !== undefined) {
      folder.watcher.close()
      logger.info(`Delorun no longer watches ${folder.source}: the work session on it ended.`)
    }
    folder = undefined
    if (source === undefined) return
    try {
      folder = { source, watcher: open(source, true, (_event, name) => { if (!inGit(name)) schedule(name) }) }
    } catch (error) {
      logger.warn(`Delorun cannot watch ${source} for your work session: ${words.reason(error)}`)
    }
  }
  const endAt = (endsAt: string | undefined): void => {
    clearTimeout(ending)
    if (endsAt === undefined) return
    // A later look arms the timer again, so a far end time read from the record never overflows the timer's range.
    const delay = Math.min(Math.max(Date.parse(endsAt) - now().getTime(), 0), WORK_SESSION_MAX_MINUTES * 60_000)
    ending = setTimeout(() => { schedule() }, delay)
    ending.unref()
  }
  const ended = (finished: WorkFinished | undefined, endsAt: string): void => {
    if (finished === undefined) return
    logger.info(`Your work session on ${finished.plugin} ended at its time limit, ${endsAt}. ${workFinishedLine(finished)}`)
    if (finished.reload?.ok === false) logger.error(`Loading the approved version of ${finished.plugin} after the session ended failed: ${finished.reload.error}. Restart Delorun.`)
  }
  const report = (sync: WorkSync): void => {
    if (sync.kind === 'loaded') {
      logger.info(`Loaded ${sync.plugin} from its folder in your work session.`)
    } else if (sync.kind === 'went-back') {
      logger.warn(`${sync.plugin} failed to load from its folder: ${sync.failure}. Delorun went back to the version that last loaded.`)
      if (sync.again !== undefined && !sync.again.ok) logger.error(`Loading the version of ${sync.plugin} that last loaded also failed: ${sync.again.error}. Restart Delorun.`)
    } else if (sync.kind === 'folder-gone') {
      logger.warn(`The folder of ${sync.plugin} is gone; Delorun keeps running the version that last loaded.`)
    }
  }
  const settle = async (): Promise<void> => {
    try {
      const session = await readWorkSession(home, profile)
      follow(session?.source)
      endAt(session?.endsAt)
      const sync = await loadWorkSession(ctx, reload)
      if (sync.kind === 'expired') ended(await expire(), sync.endsAt)
      else report(sync)
    } catch (error) {
      logger.warn(`Delorun could not load your work session's folder: ${isChangesError(error) ? error.detail : String(error)}`)
    }
  }

  const directory = profileChangesDirectory(home, profile)
  mkdirSync(directory, { recursive: true, mode: PRIVATE_DIR_MODE })
  const sessions = openOptionalWatch(logger, words, directory, false, (_event, name) => { if (name === CHANGES_ENTRIES.workSession) schedule() }, 'Delorun does not notice a work session opened or closed with delorun changes work or done while it runs until the next start; a session open now is still followed.')
  schedule()
  return {
    close: async () => {
      clearTimeout(timer)
      clearTimeout(ending)
      clearTimeout(buildWait)
      sessions?.close()
      folder?.watcher.close()
      // A load already queued still runs, so the Host takes the last edit before the session ends; a folder it began
      // watching meanwhile is closed after it.
      await settling
      clearTimeout(ending)
      folder?.watcher.close()
    },
  }
}
