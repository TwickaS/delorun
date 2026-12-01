/**
 * The home process's live reload while protection is off (contract C21, "The protection setting"): each settled change
 * in a linked plugin's folder loads in the running Host through [`loadUnreviewed`](../../../../packages/changes/src/unreviewed.ts),
 * which approves the folder's content, records it as an applied change decided `unreviewed` and one profile history
 * version, and reloads the Host as `changes.reload` does ([reload](./reload.ts)); a failed reload goes back to the
 * content that ran before and is logged.
 *
 * The watcher follows `changes/protection.json` and the profile's `package.json`, so turning protection on or off and a
 * plugin linked or removed while Delorun runs change which folders it watches without a restart. While protection is on it
 * watches no folder. Each folder is watched recursively, leaving out `.git`; events are debounced per plugin as a work
 * session's are ([work watch](./work-watch.ts)), and loads run one at a time under the profile write lock. A plugin in a
 * work session is left to that session.
 *
 * One exception defers a load, never drops it: when every change that settled is under `src/` of a folder a running
 * `delorun plugin dev` builds ([plugin dev patch](./plugin-dev-patch.ts)), the change alone changes nothing the plugin
 * loads, so the watcher waits for the build's output, whose load carries the edit, and the plugin loads once per edit.
 * Any load of the plugin ends the wait; when none comes within {@link DEV_BUILD_WAIT_MS}, because the build failed,
 * wrote nothing outside `src/` or never ran, the plugin loads then.
 *
 * @module @delorun/cli/changes/unreviewed-watch
 */
import { mkdirSync, type FSWatcher } from 'node:fs'
import { CHANGES_ENTRIES, changesDirectory, isChangesError, loadUnreviewed, unreviewedFolders, type ReloadHost, type UnreviewedSync } from '@delorun/changes'
import { PRIVATE_DIR_MODE } from '@delorun/contract-home-layout'
import { watchLimitWarning } from '@delorun/install'
import type { DelorunLogger } from '@delorun/logs'
import { devBuildsSource, isSourceChange } from './plugin-dev-patch.ts'
import { inGit, openWatch, openWatchUnlessLimit, watchFailureText, WORK_DEBOUNCE_MS } from './work-watch.ts'

/** How long a settled change under `src/` of a folder `plugin dev` builds waits for the build's output before it loads anyway. */
export const DEV_BUILD_WAIT_MS = 10_000

/** The profile whose linked plugins the home process reloads while protection is off. */
export interface UnreviewedWatchOptions {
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
  /** How long events settle before a load; {@link WORK_DEBOUNCE_MS} by default. */
  readonly debounceMs?: number
  /** How long a deferred change under `src/` waits for its build; {@link DEV_BUILD_WAIT_MS} by default. */
  readonly buildWaitMs?: number
}

/** A running watcher. */
export interface UnreviewedWatch {
  /**
   * Stop watching and wait for a load in progress.
   * @returns when nothing of the watcher runs.
   */
  close(): Promise<void>
}

/**
 * Log what one load did.
 * @param logger - the home process's logger.
 * @param sync - what the load did.
 */
function report(logger: DelorunLogger, sync: UnreviewedSync): void {
  switch (sync.kind) {
    case 'loaded':
    case 'not-running':
      logger.info(`Loaded ${sync.plugin} from its folder without review, because protection is off (${sync.entry.id}).`)
      return
    case 'went-back':
      logger.warn(`${sync.plugin} failed to load from its folder: ${sync.failure}. Delorun went back to the version that ran before (${sync.entry.id}).`)
      if (sync.again !== undefined && !sync.again.ok) logger.error(`Loading the version of ${sync.plugin} that ran before also failed: ${sync.again.error}. Restart Delorun.`)
      return
    case 'unreadable':
      logger.warn(`Delorun could not read the folder of ${sync.plugin}, so it keeps running what it ran: ${sync.detail}`)
      return
    case 'protected':
    case 'unchanged':
    case 'skipped':
      return
  }
}

/**
 * What the home process does not notice while it runs without the watch of the protection setting, of the profile's
 * `package.json`, or of both. A change it does not notice is read at the next start, or when the other watch, if it
 * runs, triggers the same look at which folders to watch.
 * @param setting - whether the protection setting is not watched.
 * @param manifest - whether the profile's `package.json` is not watched.
 * @returns the sentence.
 */
export function notFollowedText(setting: boolean, manifest: boolean): string {
  const on = 'turning protection on still takes effect at once.'
  if (setting && manifest) return `Delorun does not notice protection turned off, or a plugin linked or removed, while it runs until the next start; ${on}`
  if (setting) return `Delorun does not notice protection turned off while it runs until the next start or until a plugin is linked or removed; ${on}`
  return 'Delorun does not notice a plugin linked or removed while it runs until the next start or until protection is turned on or off.'
}

/**
 * Follow the protection setting and the profile's linked plugins, and load each settled change of a linked plugin's
 * folder while protection is off. A settled change that lies wholly under `src/` of a folder a running `delorun plugin
 * dev` builds is deferred to that build, whose output loads with it, so each edit loads once; any load of the plugin ends
 * the wait, and the plugin loads when none comes within the build wait.
 * @param options - the profile, the Host's reload, the logger, the debounce and the build wait.
 * @returns the watcher.
 */
export function watchUnreviewed(options: UnreviewedWatchOptions): UnreviewedWatch {
  const { home, profile, profileDir, reload, logger } = options
  const debounceMs = options.debounceMs ?? WORK_DEBOUNCE_MS
  const buildWaitMs = options.buildWaitMs ?? DEV_BUILD_WAIT_MS
  const ctx = { home, profile, profileDir }
  const folders = new Map<string, { readonly source: string, readonly watcher: FSWatcher }>()
  const timers = new Map<string, NodeJS.Timeout>()
  /** Per plugin whose events are settling, whether each of them lies under `src/`. */
  const sourceOnly = new Map<string, boolean>()
  /** Per plugin whose change waits for its build, the load that ends the wait. */
  const waits = new Map<string, NodeJS.Timeout>()
  let queue = Promise.resolve()
  let closed = false
  let refreshTimer: NodeJS.Timeout | undefined

  const run = (work: () => Promise<void>): void => {
    queue = queue.then(work)
  }
  // The load reads the whole folder, so it carries every change a wait deferred and ends the wait.
  const loadNow = (plugin: string): void => {
    clearTimeout(waits.get(plugin))
    waits.delete(plugin)
    run(async () => {
      if (closed) return
      try {
        report(logger, await loadUnreviewed(ctx, plugin, reload))
      } catch (error) {
        logger.warn(`Delorun could not load ${plugin} from its folder: ${isChangesError(error) ? error.detail : String(error)}`)
      }
    })
  }
  // Load once the plugin's events settle; changed names the path an event gave, and undefined loads whatever it is.
  const settle = (plugin: string, changed?: string | null): void => {
    sourceOnly.set(plugin, (sourceOnly.get(plugin) ?? true) && changed !== undefined && isSourceChange(changed))
    clearTimeout(timers.get(plugin))
    const timer = setTimeout(() => {
      timers.delete(plugin)
      const deferred = sourceOnly.get(plugin) === true
      sourceOnly.delete(plugin)
      const source = folders.get(plugin)?.source
      // Decided once per settle: the patch, the package and the registrations are read here, not on each event.
      if (!deferred || source === undefined || !devBuildsSource(home, profileDir, source)) {
        loadNow(plugin)
        return
      }
      // The wait runs from the first deferred change, so no edit waits longer than the build wait.
      if (waits.has(plugin)) return
      const wait = setTimeout(() => {
        waits.delete(plugin)
        loadNow(plugin)
      }, buildWaitMs)
      wait.unref()
      waits.set(plugin, wait)
    }, debounceMs)
    timer.unref()
    timers.set(plugin, timer)
  }
  const unwatch = (plugin: string): void => {
    folders.get(plugin)?.watcher.close()
    folders.delete(plugin)
    clearTimeout(timers.get(plugin))
    timers.delete(plugin)
    sourceOnly.delete(plugin)
    clearTimeout(waits.get(plugin))
    waits.delete(plugin)
  }
  const refresh = async (): Promise<void> => {
    if (closed) return
    let wanted: readonly { readonly plugin: string, readonly source: string }[]
    try {
      wanted = await unreviewedFolders(ctx)
    } catch (error) {
      logger.warn(`Delorun could not tell which plugin folders to reload live: ${isChangesError(error) ? error.detail : String(error)}`)
      return
    }
    const names = new Set(wanted.map(({ plugin }) => plugin))
    for (const plugin of [...folders.keys()]) {
      if (!names.has(plugin)) unwatch(plugin)
    }
    for (const { plugin, source } of wanted) {
      if (folders.get(plugin)?.source === source) continue
      unwatch(plugin)
      try {
        folders.set(plugin, {
          source,
          watcher: openWatch(logger, source, true, (_event, name) => { if (!inGit(name)) settle(plugin, name) }),
        })
      } catch (error) {
        logger.warn(`Delorun cannot watch ${source} to reload ${plugin} live: ${watchFailureText(error)}`)
        continue
      }
      // A folder newly watched may have changed since it was last loaded.
      settle(plugin)
    }
  }
  const scheduleRefresh = (): void => {
    clearTimeout(refreshTimer)
    refreshTimer = setTimeout(() => { run(refresh) }, debounceMs)
    refreshTimer.unref()
  }

  const directory = changesDirectory(home)
  mkdirSync(directory, { recursive: true, mode: PRIVATE_DIR_MODE })
  // Without these two watches the Host still runs (#293). Turning protection on still takes effect at once, because each
  // load reads the setting again under the profile write lock; only what starts a folder's watch waits.
  const setting = openWatchUnlessLimit(logger, directory, false, (_event, name) => { if (name === CHANGES_ENTRIES.protection) scheduleRefresh() })
  const manifest = openWatchUnlessLimit(logger, profileDir, false, (_event, name) => { if (name === 'package.json') scheduleRefresh() })
  const limited = [setting, manifest].find(opened => opened instanceof Error)
  if (limited instanceof Error) logger.warn(watchLimitWarning(limited, notFollowedText(setting instanceof Error, manifest instanceof Error)))
  run(refresh)
  return {
    close: async () => {
      closed = true
      clearTimeout(refreshTimer)
      if (!(setting instanceof Error)) setting.close()
      if (!(manifest instanceof Error)) manifest.close()
      for (const plugin of [...folders.keys()]) unwatch(plugin)
      await queue
    },
  }
}
