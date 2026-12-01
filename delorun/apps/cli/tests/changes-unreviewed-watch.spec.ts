/**
 * The home process's live reload while protection is off (contract C21, "The protection setting"): the watcher loads
 * each settled save in a linked plugin's folder into the running Host as an applied change decided `unreviewed`, goes
 * back when the reload fails, follows the protection setting and the profile's links without a restart, leaves `.git`
 * out, and waits for a load in progress when it closes. The watches and `loadUnreviewed` are the real ones, observed
 * through wrappers.
 */
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync, type FSWatcher, type WatchListener } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { withFileLock } from '@deepseek-ai/dsh-atomic-write'
import { PROFILE_PATCH_FILENAME } from '@deepseek-ai/dsh-app-boot'
import { activeDirectory, attestTerminal, ChangesError, enforceApprovedContent, prepareReload, readApproved, readChangeLog, setProtection, type ReloadHost, type ReloadOutcome, type UnreviewedSync } from '@delorun/changes'
import type { DelorunLogger } from '@delorun/logs'
import { openHistory } from '@delorun/profile-safety'
import { PLUGIN_DEV_COMMAND } from '../src/changes/plugin-dev-patch.ts'
import { DEV_BUILD_WAIT_MS, notFollowedText, watchUnreviewed, type UnreviewedWatch } from '../src/changes/unreviewed-watch.ts'
import { WATCH_LIMIT_AGAIN } from '../src/changes/work-watch.ts'
import { registerDataUser } from '../src/home-exclusion.ts'
import { addDevRoot } from '../src/plugin-dev.ts'

/** A process id no process has: above the largest Linux allows (`PID_MAX_LIMIT`), as a plugin dev that has ended. */
const ENDED_PID = 4_194_305

/** Every watch opened, and whether it was closed. */
const watched = vi.hoisted(() => ({ calls: [] as { readonly path: string, readonly watcher: FSWatcher, readonly listener: WatchListener<string>, closed: boolean }[], fail: undefined as ((path: string) => Error | undefined) | undefined }))

/** What the wrapped `loadUnreviewed` and `unreviewedFolders` do besides calling the real ones. */
const hooks = vi.hoisted(() => ({
  loads: [] as string[],
  /** How many loads have finished. */
  settled: 0,
  /** Runs before the real load; a result replaces it. */
  beforeLoad: undefined as ((plugin: string) => Promise<UnreviewedSync | undefined>) | undefined,
  /** Thrown by the next look at which folders to watch. */
  foldersError: undefined as Error | undefined,
}))

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>()
  return {
    ...fs,
    watch: (path: string, options: { readonly recursive: boolean, readonly persistent: boolean }, listener: WatchListener<string>) => {
      const failure = watched.fail?.(path)
      if (failure !== undefined) throw failure
      const watcher = fs.watch(path, options, listener)
      const call = { path, watcher, listener, closed: false }
      const close = watcher.close.bind(watcher)
      watcher.close = () => {
        call.closed = true
        close()
      }
      watched.calls.push(call)
      return watcher
    },
  }
})

/** How long each profile-lock acquisition waited, in milliseconds. */
const lockWaits = vi.hoisted(() => ({ ms: [] as number[] }))

vi.mock('@deepseek-ai/dsh-atomic-write', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@deepseek-ai/dsh-atomic-write')>()
  return {
    ...actual,
    withFileLock: async <T>(filename: string, operation: () => Promise<T>, options?: { readonly waitMs?: number }): Promise<T> => {
      const asked = Date.now()
      return actual.withFileLock(filename, () => {
        lockWaits.ms.push(Date.now() - asked)
        return operation()
      }, options)
    },
  }
})

vi.mock('@delorun/changes', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@delorun/changes')>()
  return {
    ...actual,
    loadUnreviewed: async (...args: Parameters<typeof actual.loadUnreviewed>) => {
      hooks.loads.push(args[1])
      try {
        const replaced = await hooks.beforeLoad?.(args[1])
        return replaced ?? await actual.loadUnreviewed(...args)
      } finally {
        hooks.settled += 1
      }
    },
    unreviewedFolders: async (...args: Parameters<typeof actual.unreviewedFolders>) => {
      const error = hooks.foldersError
      hooks.foldersError = undefined
      if (error !== undefined) throw error
      return actual.unreviewedFolders(...args)
    },
  }
})

// Each case writes real git histories, scans folders and waits for real file events; under a loaded host that takes a while.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 })

const PROFILE = 'default'
const OK: ReloadOutcome = { ok: true }
const WAIT = { timeout: 60_000, interval: 50 }
const DEBOUNCE_MS = 50

let base: string
let home: string
let profileDir: string
let source: string
let logged: { readonly level: string, readonly message: string }[]
let logger: DelorunLogger
let open: UnreviewedWatch[]
/** Registrations of a running `plugin dev`, released after each case. */
let sessions: (() => void)[]

beforeEach(async () => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'delorun-unreviewed-watch-')))
  home = join(base, '.delorun')
  mkdirSync(home, { mode: 0o700 })
  profileDir = join(home, 'profiles', PROFILE)
  mkdirSync(join(profileDir, 'node_modules'), { recursive: true })
  writeFileSync(join(profileDir, 'package.json'), `${JSON.stringify({ name: `dsh-profile-${PROFILE}`, private: true, dependencies: {} }, undefined, 2)}\n`)
  source = linkFolder('plug')
  // The home has no protection record, so protection is off.
  await enforceApprovedContent({ home, profile: PROFILE, profileDir })
  logged = []
  logger = {
    error: (message) => { logged.push({ level: 'error', message }) },
    warn: (message) => { logged.push({ level: 'warn', message }) },
    info: (message) => { logged.push({ level: 'info', message }) },
    debug: () => {},
  }
  open = []
  sessions = []
  watched.calls = []
  watched.fail = undefined
  hooks.loads = []
  hooks.settled = 0
  hooks.beforeLoad = undefined
  hooks.foldersError = undefined
  lockWaits.ms = []
})

afterEach(async () => {
  for (const watcher of open.splice(0)) await watcher.close()
  for (const release of sessions.splice(0)) release()
  rmSync(base, { recursive: true, force: true })
})

/**
 * A plugin folder linked into the profile, as `delorun plugin add link:<folder>` leaves it.
 * @param name - the package name and the folder's name.
 * @param parent - the folder that holds the plugin's folder.
 * @returns the folder.
 */
function linkFolder(name: string, parent = base): string {
  const folder = join(parent, name)
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, 'package.json'), `{"name":"${name}","version":"1.0.0"}\n`)
  writeFileSync(join(folder, 'index.js'), 'export default "one"\n')
  const manifestPath = join(profileDir, 'package.json')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { dependencies: Record<string, string> }
  manifest.dependencies[name] = `link:${folder}`
  writeFileSync(manifestPath, `${JSON.stringify(manifest, undefined, 2)}\n`)
  symlinkSync(relative(join(profileDir, 'node_modules'), folder), join(profileDir, 'node_modules', name))
  return folder
}

/**
 * A reload that answers each call with the next outcome, then `ok`.
 * @param outcomes - the first answers; undefined means Delorun is not running.
 * @returns the reload and its number of calls.
 */
function host(...outcomes: (ReloadOutcome | undefined)[]): { readonly reload: ReloadHost, readonly calls: () => number } {
  let calls = 0
  return {
    reload: async () => {
      calls += 1
      return Promise.resolve(outcomes.length === 0 ? OK : outcomes.shift())
    },
    calls: () => calls,
  }
}

/**
 * Start a watcher that the spec closes afterwards.
 * @param reload - the Host's reload.
 * @param debounceMs - how long events settle.
 * @param buildWaitMs - how long a deferred change waits for its build; longer than any case by default.
 * @returns the watcher.
 */
function watching(reload: ReloadHost, debounceMs = DEBOUNCE_MS, buildWaitMs = 600_000): UnreviewedWatch {
  const watcher = watchUnreviewed({ home, profile: PROFILE, profileDir, reload, logger, debounceMs, buildWaitMs })
  open.push(watcher)
  return watcher
}

/**
 * Wait until the folder is watched and the load the new watch schedules has finished.
 * @param folder - the plugin's folder.
 * @param loads - how many loads have finished by then.
 * @returns the folder's open watch.
 */
async function watchedFolder(folder: string, loads = 1): Promise<(typeof watched.calls)[number]> {
  await vi.waitFor(() => {
    expect(watched.calls.some(call => call.path === folder && !call.closed)).toBe(true)
    expect(hooks.settled).toBeGreaterThanOrEqual(loads)
  }, WAIT)
  return watched.calls.findLast(call => call.path === folder && !call.closed)!
}

/**
 * @param level - a log level.
 * @returns the messages logged at it.
 */
function messages(level: string): string[] {
  return logged.filter(entry => entry.level === level).map(entry => entry.message)
}

/** @returns the text of `index.js` in plug's active directory. */
function activeIndex(): string {
  return readFileSync(join(activeDirectory(home, PROFILE, 'plug'), 'index.js'), 'utf8')
}

/** @returns the changes logged as loaded without review. */
async function unreviewedEntries(): Promise<Awaited<ReturnType<typeof readChangeLog>>['entries']> {
  return (await readChangeLog(home, PROFILE)).entries.filter(entry => entry.decidedFrom === 'unreviewed')
}

describe('a save in a linked plugin\'s folder loads live while protection is off', () => {
  it('lets several packs install back to back, and a start with them settle, without one profile-lock wait over a second', async () => {
    const names = ['one', 'two', 'three', 'four']
    watching(host().reload)
    await watchedFolder(source)
    lockWaits.ms = []
    const started = Date.now()
    for (const name of names) {
      // A pack install as the plugin manager runs it: the profile lock held while the link is written and the Host reloads.
      const pack = linkFolder(name, join(home, 'packs', 'current'))
      await withFileLock(join(profileDir, 'package.json'), async () => {
        await enforceApprovedContent({ home, profile: PROFILE, profileDir, lockWaitMs: 1_000 }).catch(() => undefined)
        await new Promise<void>((resolve) => { setTimeout(resolve, 1_200) })
      }, { waitMs: 5_000 })
      writeFileSync(join(pack, 'index.js'), 'export default "later"\n')
    }
    // A start's watcher over the same profile.
    const restarted = watching(host().reload)
    await new Promise<void>((resolve) => { setTimeout(resolve, DEBOUNCE_MS * 10) })
    await restarted.close()
    expect(Math.max(...lockWaits.ms)).toBeLessThan(1_000)
    expect(Date.now() - started).toBeLessThan(15_000)
    expect(messages('warn')).toEqual([])
    expect(hooks.loads.filter(plugin => names.includes(plugin))).toEqual([])
  })

  it('neither watches nor loads an unpacked plugin pack, so a pack install and a start never queue it for the profile lock', async () => {
    const pack = linkFolder('packed', join(home, 'packs', 'current'))
    await enforceApprovedContent({ home, profile: PROFILE, profileDir })
    watching(host().reload)
    await watchedFolder(source)
    writeFileSync(join(pack, 'index.js'), 'export default "two"\n')
    await new Promise<void>((resolve) => { setTimeout(resolve, DEBOUNCE_MS * 6) })
    expect(watched.calls.some(call => call.path === pack)).toBe(false)
    expect(hooks.loads).not.toContain('packed')
  })

  it('reloads the Host and logs an applied change decided unreviewed with one history version', async () => {
    const from = (await readApproved(profileDir)).plugins.plug!.version
    const watcherHost = host()
    watching(watcherHost.reload)
    await watchedFolder(source)
    const versions = (await openHistory({ profileDir }).list(50)).length
    writeFileSync(join(source, 'index.js'), 'export default "two"\n')
    await vi.waitFor(async () => { expect(await unreviewedEntries()).toHaveLength(1) }, WAIT)
    const [entry] = await unreviewedEntries()
    await vi.waitFor(() => { expect(messages('info')).toContain(`Loaded plug from its folder without review, because protection is off (${entry!.id}).`) }, WAIT)
    expect(entry).toMatchObject({ kind: 'plugin-edit', state: 'applied', from, subject: { plugin: 'plug', source }, historyVersion: expect.stringMatching(/^[0-9a-f]{40}$/u) })
    expect(watcherHost.calls()).toBe(1)
    expect(activeIndex()).toBe('export default "two"\n')
    expect((await readApproved(profileDir)).plugins.plug!.version).toBe(entry!.to)
    const history = await openHistory({ profileDir }).list(50)
    expect(history).toHaveLength(versions + 1)
    expect(history[0]!.summary).toBe(`Loaded without review: plug: changes in ${source}`)
  })

  it('a burst of saves within the debounce loads once, with the last save', async () => {
    const watcherHost = host()
    watching(watcherHost.reload, 1_000)
    await watchedFolder(source)
    const before = hooks.loads.length
    for (const text of ['two', 'three', 'four']) {
      writeFileSync(join(source, 'index.js'), `export default "${text}"\n`)
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    await vi.waitFor(() => {
      expect(watcherHost.calls()).toBe(1)
      expect(hooks.settled).toBe(before + 1)
    }, WAIT)
    expect(activeIndex()).toBe('export default "four"\n')
    expect(hooks.loads.length - before).toBe(1)
    expect(await unreviewedEntries()).toHaveLength(1)
  })

  it('logs that Delorun is not running when no Host answers, and the content loads at the next start', async () => {
    watching(host(undefined).reload)
    await watchedFolder(source)
    writeFileSync(join(source, 'index.js'), 'export default "two"\n')
    await vi.waitFor(() => { expect(messages('info')).toEqual([expect.stringMatching(/^Loaded plug from its folder without review, because protection is off \(c[0-9a-f]{10}\)\.$/u)]) }, WAIT)
    expect(activeIndex()).toBe('export default "two"\n')
  })
})

describe('a folder `delorun plugin dev` builds loads once per edit', () => {
  /** A second linked plugin whose loads show that the watcher has handled every earlier event. */
  let sentinel: string
  let sentinelEdits: number

  beforeEach(async () => {
    sentinel = linkFolder('sentinel')
    sentinelEdits = 0
    // A start brings the newly linked folder under Changes, so the watcher watches it.
    await enforceApprovedContent({ home, profile: PROFILE, profileDir })
  })

  /**
   * Make the plugin's folder one that `plugin dev` builds, or not.
   * @param builds - whether its package has a build script.
   * @param listed - whether the profile patch's `plugin dev` entry lists it.
   * @param running - whether a `plugin dev` runs in the home: the parent of this spec's process, registered as one.
   */
  function devFolder(builds: boolean, listed: boolean, running = listed): void {
    writeFileSync(join(source, 'package.json'), `${JSON.stringify({ name: 'plug', version: '1.0.0', ...builds ? { scripts: { build: 'tsdown' } } : {} })}\n`)
    if (listed) writeFileSync(join(profileDir, PROFILE_PATCH_FILENAME), addDevRoot('[]\n', source, PROFILE_PATCH_FILENAME))
    if (running) sessions.push(registerDataUser(home, 'shared', PLUGIN_DEV_COMMAND, process.ppid))
  }

  /**
   * Edit the plugin's source, as a person does under `plugin dev`.
   * @param text - the new source.
   */
  function editSource(text: string): void {
    mkdirSync(join(source, 'src'), { recursive: true })
    writeFileSync(join(source, 'src', 'index.ts'), text)
  }

  /** @returns the text of `src/index.ts` in plug's active directory. */
  function activeSource(): string {
    return readFileSync(join(activeDirectory(home, PROFILE, 'plug'), 'src', 'index.ts'), 'utf8')
  }

  /** @returns how many loads of plug have started. */
  function plugLoads(): number {
    return hooks.loads.filter(plugin => plugin === 'plug').length
  }

  /** @returns how many of plug's changes are logged as loaded without review. */
  async function plugEntries(): Promise<number> {
    return (await unreviewedEntries()).filter(entry => entry.subject.plugin === 'plug').length
  }

  /**
   * Edit the sentinel and wait for its load to finish. Events reach the watcher in the order they happen and settle
   * after the same debounce, and loads run one at a time, so every earlier event of plug has been handled by then.
   */
  async function handled(): Promise<void> {
    const from = hooks.loads.length
    sentinelEdits += 1
    writeFileSync(join(sentinel, 'index.js'), `export default ${String(sentinelEdits)}\n`)
    await vi.waitFor(() => {
      const at = hooks.loads.indexOf('sentinel', from)
      expect(at).toBeGreaterThanOrEqual(0)
      expect(hooks.settled).toBeGreaterThan(at)
    }, WAIT)
  }

  /**
   * Start a watcher and wait until both folders are watched and their first loads have finished.
   * @param buildWaitMs - how long a deferred change waits for its build; longer than any case by default.
   * @returns the watcher.
   */
  async function started(buildWaitMs?: number): Promise<UnreviewedWatch> {
    const settled = hooks.settled
    const watcher = watching(host().reload, DEBOUNCE_MS, buildWaitMs)
    await watchedFolder(source, settled + 2)
    await watchedFolder(sentinel, settled + 2)
    return watcher
  }

  it('waits 10 seconds at most for the build', () => {
    expect(DEV_BUILD_WAIT_MS).toBe(10_000)
  })

  it('leaves an edit under src/ to the build, and the build\'s output loads once, carrying the edit and ending the wait', async () => {
    devFolder(true, true)
    const waitMs = 1_500
    await started(waitMs)
    const [loads, entries] = [plugLoads(), await plugEntries()]
    editSource('export default "two"\n')
    const edited = Date.now()
    await handled()
    expect(plugLoads()).toBe(loads)
    // The build writes what the plugin loads.
    writeFileSync(join(source, 'index.js'), 'export default "two"\n')
    await vi.waitFor(() => { expect(plugLoads()).toBe(loads + 1) }, WAIT)
    await handled()
    expect(activeIndex()).toBe('export default "two"\n')
    expect(activeSource()).toBe('export default "two"\n')
    expect(await plugEntries()).toBe(entries + 1)
    // The wait the edit started ends with that load: past it, nothing loads again.
    await vi.waitFor(() => { expect(Date.now() - edited).toBeGreaterThan(waitMs + DEBOUNCE_MS * 4) }, WAIT)
    await handled()
    expect(plugLoads()).toBe(loads + 1)
  })

  it('loads a deferred edit once the build wait ends when no build output comes: a build that failed, wrote nothing outside src/, or never ran', async () => {
    devFolder(true, true)
    const waitMs = 1_500
    await started(waitMs)
    const [loads, entries] = [plugLoads(), await plugEntries()]
    editSource('export default "unbuilt"\n')
    const edited = Date.now()
    await handled()
    expect(plugLoads()).toBe(loads)
    await vi.waitFor(() => {
      expect(plugLoads()).toBe(loads + 1)
      expect(hooks.settled).toBeGreaterThan(hooks.loads.lastIndexOf('plug'))
    }, WAIT)
    expect(Date.now() - edited).toBeGreaterThanOrEqual(waitMs)
    expect(activeSource()).toBe('export default "unbuilt"\n')
    expect(await plugEntries()).toBe(entries + 1)
  })

  it('loads an edit under src/ at once when the folder has no build script, its entry does not list it, or no plugin dev runs', async () => {
    // No build script; no entry for the folder; an entry left by a plugin dev that did not end cleanly; one whose process has ended.
    const ended = (): void => { sessions.push(registerDataUser(home, 'shared', PLUGIN_DEV_COMMAND, ENDED_PID)) }
    for (const [builds, listed, running, extra] of [[false, true, true], [true, false, true], [true, true, false], [true, true, false, ended]] as const) {
      rmSync(join(profileDir, PROFILE_PATCH_FILENAME), { force: true })
      for (const release of sessions.splice(0)) release()
      devFolder(builds, listed, running)
      extra?.()
      const watcher = await started()
      const loads = plugLoads()
      editSource(`export default "${String(builds)} ${String(listed)} ${String(running)} ${String(extra !== undefined)}"\n`)
      await vi.waitFor(() => { expect(plugLoads()).toBe(loads + 1) }, WAIT)
      await watcher.close()
    }
  })

  it('loads an edit under src/ at once when an hmr entry lists the folder without the plugin dev marker', async () => {
    devFolder(true, false, true)
    writeFileSync(join(profileDir, PROFILE_PATCH_FILENAME), `- id: hmr\n  config:\n    root: [${JSON.stringify(source)}]\n`)
    await started()
    const loads = plugLoads()
    editSource('export default "unmarked"\n')
    await vi.waitFor(() => { expect(plugLoads()).toBe(loads + 1) }, WAIT)
  })

  it('carries a deferred edit in the load a save outside src/ makes', async () => {
    devFolder(true, true)
    await started()
    const [loads, entries] = [plugLoads(), await plugEntries()]
    editSource('export default "carried"\n')
    await handled()
    expect(plugLoads()).toBe(loads)
    writeFileSync(join(source, 'package.json'), `${JSON.stringify({ name: 'plug', version: '1.0.1', scripts: { build: 'tsdown' } })}\n`)
    await vi.waitFor(() => { expect(plugLoads()).toBe(loads + 1) }, WAIT)
    await handled()
    expect(activeSource()).toBe('export default "carried"\n')
    expect(await plugEntries()).toBe(entries + 1)
  })

  it('leaves a deferred edit that never loaded to the next start, which records it as loaded without review', async () => {
    devFolder(true, true)
    const watcher = await started()
    const [loads, entries] = [plugLoads(), await plugEntries()]
    editSource('export default "at the next start"\n')
    await handled()
    expect(plugLoads()).toBe(loads)
    // Delorun stops before the build's output or the wait.
    await watcher.close()
    await enforceApprovedContent({ home, profile: PROFILE, profileDir })
    expect(activeSource()).toBe('export default "at the next start"\n')
    expect(await plugEntries()).toBe(entries + 1)
  })
})

describe('a failed live reload goes back', () => {
  it('puts back what ran before and logs the change pending with the failure', async () => {
    const from = (await readApproved(profileDir)).plugins.plug!.version
    const watcherHost = host({ ok: false, error: 'plug threw at start' }, { ok: false, error: 'the old version failed too' })
    watching(watcherHost.reload)
    await watchedFolder(source)
    writeFileSync(join(source, 'index.js'), 'throw new Error("broken")\n')
    await vi.waitFor(() => { expect(messages('error')).toEqual(['Loading the version of plug that ran before also failed: the old version failed too. Restart Delorun.']) }, WAIT)
    const entry = (await readChangeLog(home, PROFILE)).entries.at(-1)!
    expect(entry).toMatchObject({ kind: 'plugin-edit', state: 'pending', lastFailure: { failure: 'plug threw at start' } })
    expect(messages('warn')).toEqual([`plug failed to load from its folder: plug threw at start. Delorun went back to the version that ran before (${entry.id}).`])
    expect((await readApproved(profileDir)).plugins.plug!.version).toBe(from)
    expect(activeIndex()).toBe('export default "one"\n')
    expect(watcherHost.calls()).toBe(2)
  })

  it('logs no second failure when going back loads, or finds Delorun stopped', async () => {
    for (const again of [OK, undefined]) {
      logged.length = 0
      const watcher = watching(host({ ok: false, error: 'plug threw' }, again).reload)
      await watchedFolder(source, hooks.settled + 1)
      writeFileSync(join(source, 'index.js'), `throw new Error("${String(again?.ok)}")\n`)
      await vi.waitFor(() => { expect(messages('warn')).toEqual([expect.stringMatching(/^plug failed to load from its folder: plug threw\. Delorun went back/u)]) }, WAIT)
      await watcher.close()
      expect(messages('error')).toEqual([])
    }
  })
})

describe('the watcher follows the protection setting and the profile', () => {
  it('turning protection on stops the live loads without a restart, and turning it off again resumes them', async () => {
    const watcherHost = host()
    watching(watcherHost.reload)
    const first = await watchedFolder(source)
    await setProtection(home, 'on', attestTerminal({ stdin: { isTTY: true }, stdout: { isTTY: true } }))
    await vi.waitFor(() => { expect(first.closed).toBe(true) }, WAIT)
    writeFileSync(join(source, 'index.js'), 'export default "two"\n')
    expect(watched.calls.filter(call => call.path === source && !call.closed)).toEqual([])
    rmSync(join(home, 'changes', 'protection.json'))
    await vi.waitFor(() => { expect(watcherHost.calls()).toBe(1) }, WAIT)
    expect(activeIndex()).toBe('export default "two"\n')
    expect(watched.calls.filter(call => call.path === source)).toHaveLength(2)
    expect(await unreviewedEntries()).toHaveLength(1)
  })

  it('a plugin linked while Delorun runs is watched, and an event for another file of the profile changes nothing', async () => {
    const watcherHost = host()
    watching(watcherHost.reload)
    await watchedFolder(source)
    const manifestWatch = watched.calls.find(call => call.path === profileDir)!
    manifestWatch.listener('change', 'package-lock.json')
    const other = linkFolder('other')
    // `delorun plugin add link:<folder>` moves the link to the active directory, which loads the folder while protection is off.
    await prepareReload({ home, profile: PROFILE, profileDir })
    const otherWatch = await watchedFolder(other)
    writeFileSync(join(other, 'index.js'), 'export default "two"\n')
    await vi.waitFor(() => { expect(watcherHost.calls()).toBe(1) }, WAIT)
    expect(readFileSync(join(activeDirectory(home, PROFILE, 'other'), 'index.js'), 'utf8')).toBe('export default "two"\n')
    expect(watched.calls.filter(call => call.path === source)).toHaveLength(1)
    // A plugin removed from the profile is no longer watched.
    const manifestPath = join(profileDir, 'package.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { dependencies: Record<string, string> }
    delete manifest.dependencies.other
    writeFileSync(manifestPath, `${JSON.stringify(manifest, undefined, 2)}\n`)
    await vi.waitFor(() => { expect(otherWatch.closed).toBe(true) }, WAIT)
  })

  it('leaves out events inside .git and for other files of changes/', async () => {
    watching(host().reload)
    const folder = await watchedFolder(source)
    const setting = watched.calls.find(call => call.path === join(home, 'changes'))!
    const before = hooks.loads.length
    folder.listener('rename', join('.git', 'HEAD'))
    setting.listener('change', 'store')
    await new Promise(resolve => setTimeout(resolve, DEBOUNCE_MS * 6))
    expect(hooks.loads.length).toBe(before)
    expect(watched.calls.filter(call => call.path === source)).toHaveLength(1)
    folder.listener('change', null)
    await vi.waitFor(() => { expect(hooks.loads.length).toBe(before + 1) }, WAIT)
  })

  it('reports a folder it cannot watch, which it tries again when the profile changes', async () => {
    rmSync(source, { recursive: true })
    const reloads = host()
    watching(reloads.reload)
    await vi.waitFor(() => { expect(messages('warn')).toEqual([expect.stringMatching(new RegExp(`^Delorun cannot watch ${source} to reload plug live: .*ENOENT`, 'u'))]) }, WAIT)
    mkdirSync(source)
    writeFileSync(join(source, 'package.json'), '{"name":"plug","version":"1.0.0"}\n')
    writeFileSync(join(source, 'index.js'), 'export default "back"\n')
    watched.calls.find(call => call.path === profileDir)!.listener('change', 'package.json')
    await vi.waitFor(() => { expect(reloads.calls()).toBe(1) }, WAIT)
    expect(activeIndex()).toBe('export default "back"\n')
  })

  it('reports when it cannot tell which folders to watch, as a refusal of Changes or another failure', async () => {
    hooks.foldersError = new Error('the disk is gone')
    watching(host().reload)
    await vi.waitFor(() => { expect(messages('warn')).toEqual(['Delorun could not tell which plugin folders to reload live: Error: the disk is gone']) }, WAIT)
    writeFileSync(join(home, 'changes', 'protection.json'), '{}\n', { mode: 0o600 })
    await vi.waitFor(() => { expect(messages('warn')[1]).toMatch(/^Delorun could not tell which plugin folders to reload live: .*protection\.json/u) }, WAIT)
  })
})

describe('what one live load reports', () => {
  it('logs a folder it cannot read and a failed load, and nothing for a load with nothing to do', async () => {
    const results: (UnreviewedSync | Error)[] = [
      { kind: 'unreadable', plugin: 'plug', detail: 'it changed while it was read' },
      new ChangesError('RECORD_UNREADABLE', 'log.json', 'log.json is not a record Delorun wrote'),
      new Error('the Host is gone'),
      { kind: 'protected', plugin: 'plug' },
      { kind: 'skipped', plugin: 'plug' },
    ]
    hooks.beforeLoad = async () => {
      const next = results.shift()
      if (next instanceof Error) throw next
      return Promise.resolve(next ?? { kind: 'unchanged', plugin: 'plug' })
    }
    watching(host().reload)
    // The load the new watch schedules reports the first result.
    const folder = await watchedFolder(source)
    for (let index = 0; index < 4; index += 1) {
      folder.listener('change', 'index.js')
      await vi.waitFor(() => { expect(hooks.loads).toHaveLength(index + 2) }, WAIT)
    }
    await vi.waitFor(() => {
      expect(messages('warn')).toEqual([
        'Delorun could not read the folder of plug, so it keeps running what it ran: it changed while it was read',
        'Delorun could not load plug from its folder: log.json is not a record Delorun wrote',
        'Delorun could not load plug from its folder: Error: the Host is gone',
      ])
    }, WAIT)
    expect(messages('info')).toEqual([])
  })
})

describe('this computer\'s limit of watched folders (#293)', () => {
  /**
   * The error `fs.watch` throws when the limit is used up.
   * @param path - the folder.
   * @returns the error.
   */
  function limitError(path: string): Error {
    return Object.assign(new Error(`ENOSPC: System limit for number of file watchers reached, watch '${path}'`), { code: 'ENOSPC', syscall: 'watch', path, errno: -28 })
  }

  it('starts without the setting and package.json watches, naming in one warning what it does not notice', () => {
    watched.fail = path => limitError(path)
    const watcher = watching(host().reload)
    expect(watcher).toBeDefined()
    const warnings = messages('warn').filter(message => message.includes('WATCH_LIMIT'))
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('this computer\'s limit of watched folders is used up')
    expect(warnings[0]).toContain(notFollowedText(true, true))
    expect(warnings[0]).toContain('close other programs that watch many folders')
  })

  it('gives the remedies once, and a short line for each folder whose watch the limit then refuses', async () => {
    watched.fail = path => limitError(path)
    watching(host().reload)
    await vi.waitFor(() => { expect(messages('warn')).toContain(`Delorun cannot watch ${source} to reload plug live: ${WATCH_LIMIT_AGAIN}`) }, WAIT)
    expect(messages('warn').filter(message => message.includes('close other programs that watch many folders'))).toHaveLength(1)
  })

  it('names only what the missing watch leaves unnoticed when one of the two opens', () => {
    watched.fail = path => path === profileDir ? limitError(path) : undefined
    watching(host().reload)
    expect(messages('warn').find(message => message.includes('WATCH_LIMIT'))).toContain(notFollowedText(false, true))
  })

  it('still stops the start for any other error a watch raises', () => {
    watched.fail = path => Object.assign(new Error(`EACCES: permission denied, watch '${path}'`), { code: 'EACCES', syscall: 'watch', path })
    expect(() => watchUnreviewed({ home, profile: PROFILE, profileDir, reload: host().reload, logger, debounceMs: DEBOUNCE_MS })).toThrow('EACCES')
  })

  it('says what each case leaves unnoticed, and that turning protection on still takes effect at once', () => {
    expect(notFollowedText(true, true)).toBe('Delorun does not notice protection turned off, or a plugin linked or removed, while it runs until the next start; turning protection on still takes effect at once.')
    expect(notFollowedText(true, false)).toContain('turning protection on still takes effect at once')
    expect(notFollowedText(false, true)).not.toContain('protection turned off')
  })
})

describe('closing the watcher', () => {
  it('waits for a load in progress, and runs no load that was queued behind it', async () => {
    let release = (): void => {}
    let entered = 0
    hooks.beforeLoad = async () => {
      entered += 1
      if (entered !== 2) return undefined
      return new Promise<undefined>((resolve) => { release = () => { resolve(undefined) } })
    }
    const watcherHost = host()
    const watcher = watchUnreviewed({ home, profile: PROFILE, profileDir, reload: watcherHost.reload, logger, debounceMs: DEBOUNCE_MS })
    const folder = await watchedFolder(source)
    writeFileSync(join(source, 'index.js'), 'export default "two"\n')
    folder.listener('change', 'index.js')
    await vi.waitFor(() => { expect(entered).toBe(2) }, WAIT)
    // A save while the load runs queues one more load behind it.
    folder.listener('change', 'index.js')
    await new Promise(resolve => setTimeout(resolve, DEBOUNCE_MS * 4))
    let closed = false
    const closing = watcher.close().then(() => { closed = true })
    await new Promise(resolve => setImmediate(resolve))
    expect(closed).toBe(false)
    release()
    await closing
    expect(activeIndex()).toBe('export default "two"\n')
    expect(watcherHost.calls()).toBe(1)
    expect(entered).toBe(2)
    expect(watched.calls.every(call => call.closed)).toBe(true)
  })

  it('closes at once after it started, before it looked at the profile', async () => {
    const watcher = watchUnreviewed({ home, profile: PROFILE, profileDir, reload: host().reload, logger })
    await watcher.close()
    expect(watched.calls.map(call => call.path)).toEqual([join(home, 'changes'), profileDir])
    expect(hooks.loads).toEqual([])
  })
})
