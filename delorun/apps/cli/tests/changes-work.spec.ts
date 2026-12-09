/**
 * The home process's side of a work session (contract C21, "Work sessions"): the watcher loads each settled edit of
 * the open session's folder into the plugin's active directory and reloads the Host, goes back when the reload fails,
 * follows sessions opened and ended by `delorun changes work` and `done`, and ends a session at its end time; Delorun
 * stopping ends the session, and a start after a home process that did not stop ends it first, each without the person,
 * so nothing new is approved. The home has protection on, so what a folder holds outside a session waits for review.
 */
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync, type FSWatcher, type WatchListener } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PROFILE_PATCH_FILENAME } from '@deepseek-ai/dsh-app-boot'
import { activeDirectory, attestTerminal, enforceApprovedContent, finishWork, readApproved, readChangeLog, readWorkFailure, readWorkSession, reviewWork, setProtection, startWork, type ChangesContext, type ReloadHost, type ReloadOutcome, type WorkFinished } from '@delorun/changes'
import { finishWorkWithoutPerson } from '@delorun/changes/stop'
import type { DelorunLogger } from '@delorun/logs'
import { DEV_BUILD_WAIT_MS, PLUGIN_DEV_COMMAND } from '../src/changes/plugin-dev-patch.ts'
import { afterChangesBoot, startChanges } from '../src/changes/start.ts'
import { WATCH_LIMIT_AGAIN, WORK_DEBOUNCE_MS, watchWork, type WorkWatch } from '../src/changes/work-watch.ts'
import { registerDataUser } from '../src/home-exclusion.ts'
import { addDevRoot } from '../src/plugin-dev.ts'

const watched = vi.hoisted(() => ({ calls: [] as { readonly path: string, readonly watcher: FSWatcher, readonly listener: WatchListener<string> }[], fail: undefined as ((path: string) => Error | undefined) | undefined }))

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>()
  return {
    ...fs,
    watch: (path: string, options: { readonly recursive: boolean, readonly persistent: boolean }, listener: WatchListener<string>) => {
      const failure = watched.fail?.(path)
      if (failure !== undefined) throw failure
      const watcher = fs.watch(path, options, listener)
      watched.calls.push({ path, watcher, listener })
      return watcher
    },
  }
})

// Each case writes real git histories, scans folders and waits for real file events; under a loaded host that takes a while.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 })

const PROFILE = 'default'
const OK: ReloadOutcome = { ok: true }

let base: string
let home: string
let profileDir: string
let source: string
let logged: { readonly level: string, readonly message: string }[]
let logger: DelorunLogger
let open: WorkWatch[]
/** Releases the `plugin dev` registrations a case made. */
let devRuns: (() => void)[]

beforeEach(async () => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'delorun-changes-work-')))
  home = join(base, '.delorun')
  mkdirSync(home, { mode: 0o700 })
  await setProtection(home, 'on', terminal())
  source = join(base, 'plug')
  mkdirSync(source)
  writeFileSync(join(source, 'package.json'), '{"name":"plug","version":"1.0.0"}\n')
  writeFileSync(join(source, 'index.js'), 'export default "one"\n')
  profileDir = join(home, 'profiles', PROFILE)
  mkdirSync(join(profileDir, 'node_modules'), { recursive: true })
  writeFileSync(join(profileDir, 'package.json'), `${JSON.stringify({ name: `dsh-profile-${PROFILE}`, private: true, dependencies: { plug: `link:${source}` } }, undefined, 2)}\n`)
  symlinkSync(relative(join(profileDir, 'node_modules'), source), join(profileDir, 'node_modules', 'plug'))
  await enforceApprovedContent({ home, profile: PROFILE, profileDir })
  logged = []
  logger = {
    error: (message) => { logged.push({ level: 'error', message }) },
    warn: (message) => { logged.push({ level: 'warn', message }) },
    info: (message) => { logged.push({ level: 'info', message }) },
    debug: () => {},
  }
  open = []
  devRuns = []
  watched.calls = []
  watched.fail = undefined
})

afterEach(async () => {
  for (const watcher of open.splice(0)) await watcher.close()
  for (const release of devRuns.splice(0)) release()
  rmSync(base, { recursive: true, force: true })
})

/** @returns the context the library calls run with. */
function ctx(): ChangesContext {
  return { home, profile: PROFILE, profileDir }
}

/** @returns a proof that the person is at a terminal. */
function terminal(): ReturnType<typeof attestTerminal> {
  return attestTerminal({ stdin: { isTTY: true }, stdout: { isTTY: true } })
}

/**
 * A reload that answers each call with the next outcome, then `ok`.
 * @param outcomes - the first answers; undefined means Delorun is not running.
 * @returns the reload, its number of calls, and the session length `startWork` takes.
 */
function host(...outcomes: (ReloadOutcome | undefined)[]): { readonly reload: ReloadHost, readonly calls: () => number, readonly minutes: number } {
  let calls = 0
  return {
    reload: async () => {
      calls += 1
      return Promise.resolve(outcomes.length === 0 ? OK : outcomes.shift())
    },
    calls: () => calls,
    minutes: 60,
  }
}

/**
 * Start a watcher that the spec closes afterwards.
 * @param reload - the Host's reload.
 * @param options - how it ends a session at its end time, its clock, and how long a deferred change waits for its build.
 * @returns the watcher.
 */
function watching(reload: ReloadHost, options: { readonly expire?: () => Promise<WorkFinished | undefined>, readonly now?: () => Date, readonly buildWaitMs?: number } = {}): WorkWatch {
  const { expire, now, buildWaitMs } = options
  const watcher = watchWork({ home, profile: PROFILE, profileDir, reload, logger, debounceMs: 50, expire: expire ?? (async () => Promise.resolve(undefined)), ...now === undefined ? {} : { now }, ...buildWaitMs === undefined ? {} : { buildWaitMs } })
  open.push(watcher)
  return watcher
}

/**
 * Make the open session end at another time, as a record Delorun wrote.
 * @param endsAt - the new end time.
 */
async function endingAt(endsAt: Date): Promise<void> {
  const session = await readWorkSession(home, PROFILE)
  writeFileSync(join(home, 'changes', 'profiles', PROFILE, 'work-session.json'), `${JSON.stringify({ ...session, endsAt: endsAt.toISOString() }, null, 2)}\n`, { mode: 0o600 })
}

/** @returns the text of `index.js` in the plugin's active directory. */
function activeIndex(): string {
  return readFileSync(join(activeDirectory(home, PROFILE, 'plug'), 'index.js'), 'utf8')
}

/**
 * @param level - a log level.
 * @returns the messages logged at it.
 */
function messages(level: string): string[] {
  return logged.filter(entry => entry.level === level).map(entry => entry.message)
}

describe('a work session\'s edits load live', () => {
  it('copies a folder edit into the active directory and reloads the Host once', async () => {
    const watcherHost = host()
    const watcher = watching(watcherHost.reload)
    await startWork(ctx(), 'plug', terminal(), host())
    writeFileSync(join(source, 'index.js'), 'export default "two"\n')
    await vi.waitFor(() => {
      expect(activeIndex()).toBe('export default "two"\n')
      expect(messages('info')).toContain('Loaded plug from its folder in your work session.')
    }, { timeout: 60_000, interval: 50 })
    await watcher.close()
    expect(watcherHost.calls()).toBe(1)
    expect((await readWorkSession(home, PROFILE))?.lastLoaded).toBeDefined()
  })

  it('leaves out edits inside .git, and stops watching the folder when the session ends', async () => {
    const watcherHost = host()
    watching(watcherHost.reload)
    await startWork(ctx(), 'plug', terminal(), host())
    await vi.waitFor(() => { expect(watched.calls.map(call => call.path)).toContain(source) }, { timeout: 60_000, interval: 50 })
    mkdirSync(join(source, '.git'))
    writeFileSync(join(source, '.git', 'HEAD'), 'ref: refs/heads/main\n')
    const folderWatch = watched.calls.find(call => call.path === source)!
    folderWatch.listener('rename', null)
    writeFileSync(join(source, 'index.js'), 'export default "two"\n')
    await vi.waitFor(() => { expect(activeIndex()).toBe('export default "two"\n') }, { timeout: 60_000, interval: 50 })
    await finishWork(ctx(), 'plug', terminal(), { ...host(), approve: (await reviewWork(ctx(), 'plug')).folder })
    await vi.waitFor(() => { expect(messages('info')).toContain(`Delorun no longer watches ${source}: the work session on it ended.`) }, { timeout: 60_000, interval: 50 })
    expect(watcherHost.calls()).toBe(1)
    expect(await readWorkSession(home, PROFILE)).toBeUndefined()
  })
})

describe('a work session on a folder `delorun plugin dev` builds loads once per save (#300)', () => {
  const WAIT = { timeout: 60_000, interval: 50 }
  /** Long enough for a save's events to settle and a load to run, were one to start. */
  const QUIET_MS = 1_000

  /**
   * Make the plugin's folder one that `plugin dev` builds, or not, and open a work session on it under a watcher.
   * @param builds - whether its package has a build script.
   * @param running - whether the profile patch's `plugin dev` entry lists it and a `plugin dev` runs in the home: the
   * parent of this spec's process, registered as one.
   * @param buildWaitMs - how long a deferred change waits for its build; longer than any case by default.
   * @returns the watcher's Host, with no load yet.
   */
  async function devSession(builds: boolean, running: boolean, buildWaitMs = 600_000): Promise<ReturnType<typeof host>> {
    writeFileSync(join(source, 'package.json'), `${JSON.stringify({ name: 'plug', version: '1.0.0', ...builds ? { scripts: { build: 'tsdown' } } : {} })}\n`)
    await enforceApprovedContent({ home, profile: PROFILE, profileDir })
    if (running) {
      writeFileSync(join(profileDir, PROFILE_PATCH_FILENAME), addDevRoot('[]\n', source, PROFILE_PATCH_FILENAME))
      devRuns.push(registerDataUser(home, 'shared', PLUGIN_DEV_COMMAND, process.ppid))
    }
    const watcherHost = host()
    watching(watcherHost.reload, { buildWaitMs })
    await startWork(ctx(), 'plug', terminal(), host())
    await vi.waitFor(() => { expect(watched.calls.map(call => call.path)).toContain(source) }, WAIT)
    await new Promise(resolve => setTimeout(resolve, QUIET_MS))
    expect(watcherHost.calls()).toBe(0)
    return watcherHost
  }

  /**
   * Save the plugin's source, as a person does under `plugin dev`.
   * @param text - the new source.
   */
  function editSource(text: string): void {
    mkdirSync(join(source, 'src'), { recursive: true })
    writeFileSync(join(source, 'src', 'index.ts'), text)
  }

  /** @returns the text of `src/index.ts` in the plugin's active directory. */
  function activeSource(): string {
    return readFileSync(join(activeDirectory(home, PROFILE, 'plug'), 'src', 'index.ts'), 'utf8')
  }

  it('waits 10 seconds at most for the build, as the unreviewed watcher does', () => {
    expect(DEV_BUILD_WAIT_MS).toBe(10_000)
  })

  it('leaves a save under src/ to the build, and the build\'s output loads once, carrying the save and ending the wait', async () => {
    const waitMs = 1_500
    const watcherHost = await devSession(true, true, waitMs)
    editSource('export default "two"\n')
    const saved = Date.now()
    await new Promise(resolve => setTimeout(resolve, QUIET_MS))
    expect(watcherHost.calls()).toBe(0)
    // The build writes what the plugin loads.
    writeFileSync(join(source, 'index.js'), 'export default "two"\n')
    await vi.waitFor(() => { expect(watcherHost.calls()).toBe(1) }, WAIT)
    expect(activeIndex()).toBe('export default "two"\n')
    expect(activeSource()).toBe('export default "two"\n')
    // The wait the save started ends with that load: past it, nothing loads again.
    await vi.waitFor(() => { expect(Date.now() - saved).toBeGreaterThan(waitMs + QUIET_MS) }, WAIT)
    expect(watcherHost.calls()).toBe(1)
  })

  it('loads a deferred save once the build wait ends when no build output comes: a build that failed, wrote nothing outside src/, or never ran', async () => {
    const waitMs = 1_500
    const watcherHost = await devSession(true, true, waitMs)
    editSource('export default "unbuilt"\n')
    const saved = Date.now()
    await vi.waitFor(() => { expect(watcherHost.calls()).toBe(1) }, WAIT)
    expect(Date.now() - saved).toBeGreaterThanOrEqual(waitMs)
    expect(activeSource()).toBe('export default "unbuilt"\n')
  })

  it('loads a save under src/ at once when the folder has no build script or no plugin dev builds it', async () => {
    for (const [builds, running] of [[false, true], [true, false]] as const) {
      const watcherHost = await devSession(builds, running)
      editSource(`export default "${String(builds)} ${String(running)}"\n`)
      await vi.waitFor(() => { expect(watcherHost.calls()).toBe(1) }, WAIT)
      expect(activeSource()).toBe(`export default "${String(builds)} ${String(running)}"\n`)
      for (const watcher of open.splice(0)) await watcher.close()
      for (const release of devRuns.splice(0)) release()
      await finishWork(ctx(), 'plug', terminal(), { ...host(), approve: (await reviewWork(ctx(), 'plug')).folder })
      rmSync(join(profileDir, PROFILE_PATCH_FILENAME), { force: true })
      watched.calls = []
    }
  })
})

describe('a failed reload in a work session leaves the previous version running', () => {
  it('puts the content that last loaded back, names the error in changes-work.json, and keeps the session open', async () => {
    const watcherHost = host(OK, { ok: false, error: 'plug threw at start' }, { ok: false, error: 'the old version failed too' })
    watching(watcherHost.reload)
    await startWork(ctx(), 'plug', terminal(), host())
    writeFileSync(join(source, 'index.js'), 'export default "two"\n')
    await vi.waitFor(() => { expect(messages('info')).toContain('Loaded plug from its folder in your work session.') }, { timeout: 60_000, interval: 50 })
    writeFileSync(join(source, 'index.js'), 'throw new Error("broken")\n')
    await vi.waitFor(async () => { expect(await readWorkFailure(home, PROFILE)).toMatchObject({ schema: 'delorun.changes-work/1', plugin: 'plug', error: 'plug threw at start' }) }, { timeout: 60_000, interval: 50 })
    await vi.waitFor(() => { expect(messages('error')).toEqual(['Loading the version of plug that last loaded also failed: the old version failed too. Restart Delorun.']) }, { timeout: 60_000, interval: 50 })
    expect(activeIndex()).toBe('export default "two"\n')
    expect((await readWorkSession(home, PROFILE))?.plugin).toBe('plug')
    expect(messages('warn')).toContain('plug failed to load from its folder: plug threw at start. Delorun went back to the version that last loaded.')
  })

  it('reports a failure when going back finds Delorun stopped, and loads nothing while Delorun is not running', async () => {
    const watcherHost = host({ ok: false, error: 'plug threw' }, undefined, undefined)
    watching(watcherHost.reload)
    await startWork(ctx(), 'plug', terminal(), host())
    writeFileSync(join(source, 'index.js'), 'throw new Error("broken")\n')
    await vi.waitFor(() => { expect(messages('warn')).toContain('plug failed to load from its folder: plug threw. Delorun went back to the version that last loaded.') }, { timeout: 60_000, interval: 50 })
    writeFileSync(join(source, 'index.js'), 'export default "three"\n')
    await vi.waitFor(() => { expect(activeIndex()).toBe('export default "three"\n') }, { timeout: 60_000, interval: 50 })
    expect(messages('error')).toEqual([])
  })
})

/**
 * The error `fs.watch` throws when this computer's limit of watched folders is used up.
 * @param path - the folder.
 * @returns the error.
 */
function limitError(path: string): Error {
  return Object.assign(new Error(`ENOSPC: System limit for number of file watchers reached, watch '${path}'`), { code: 'ENOSPC', syscall: 'watch', path, errno: -28 })
}

describe('the watcher', () => {
  it('reports a folder that is gone, one it cannot watch, a watch error and a record it cannot read', async () => {
    await startWork(ctx(), 'plug', terminal(), host())
    rmSync(source, { recursive: true })
    watching(host().reload)
    await vi.waitFor(() => {
      expect(messages('warn')).toEqual(expect.arrayContaining([
        expect.stringMatching(new RegExp(`^Delorun cannot watch ${source} for your work session: .*ENOENT`)),
        'The folder of plug is gone; Delorun keeps running the version that last loaded.',
      ]))
    }, { timeout: 60_000, interval: 50 })
    const sessions = watched.calls.find(call => call.path.endsWith(join('profiles', PROFILE)))!
    sessions.watcher.emit('error', new Error('the watch broke'))
    expect(messages('warn')).toContain(`Delorun stopped watching ${sessions.path}: the watch broke`)
    sessions.listener('change', null)
    writeFileSync(join(sessions.path, 'work-session.json'), '{}\n', { mode: 0o600 })
    await vi.waitFor(() => { expect(messages('warn')).toEqual(expect.arrayContaining([expect.stringMatching(/^Delorun could not load your work session's folder: .*work-session\.json is not a record Delorun wrote/)])) }, { timeout: 60_000, interval: 50 })
  })

  it('starts without the sessions watch when the watch limit is used up, says what it does not notice, and still follows a session open now (#293)', async () => {
    await startWork(ctx(), 'plug', terminal(), host())
    const sessions = join(home, 'changes', 'profiles', PROFILE)
    watched.fail = path => path === sessions ? limitError(path) : undefined
    const watcherHost = host()
    const watcher = watching(watcherHost.reload)
    const warning = messages('warn').find(message => message.includes('WATCH_LIMIT'))
    expect(warning).toContain(`Delorun runs on without watching ${sessions}: WATCH_LIMIT: this computer's limit of watched folders is used up`)
    expect(warning).toContain('Delorun does not notice a work session opened or closed with delorun changes work or done while it runs until the next start; a session open now is still followed.')
    await vi.waitFor(() => { expect(watched.calls.some(call => call.path === source)).toBe(true) }, { timeout: 60_000, interval: 50 })
    writeFileSync(join(source, 'index.js'), 'export default "two"\n')
    await vi.waitFor(() => { expect(activeIndex()).toBe('export default "two"\n') }, { timeout: 60_000, interval: 50 })
    await watcher.close()
  })

  it('gives the remedies once when neither the sessions record nor the session folder can be watched', async () => {
    await startWork(ctx(), 'plug', terminal(), host())
    watched.fail = path => limitError(path)
    watching(host().reload)
    await vi.waitFor(() => { expect(messages('warn')).toContain(`Delorun cannot watch ${source} for your work session: ${WATCH_LIMIT_AGAIN}`) }, { timeout: 60_000, interval: 50 })
    expect(messages('warn').filter(message => message.includes('close other programs that watch many folders'))).toHaveLength(1)
  })

  it('reports the session folder\'s watch limit in its words, and still stops the start for another error of the sessions watch', async () => {
    await startWork(ctx(), 'plug', terminal(), host())
    watched.fail = path => path === source ? limitError(path) : undefined
    watching(host().reload)
    await vi.waitFor(() => { expect(messages('warn')).toEqual(expect.arrayContaining([expect.stringMatching(new RegExp(`^Delorun cannot watch ${source} for your work session: WATCH_LIMIT: .*close other programs that watch many folders`))])) }, { timeout: 60_000, interval: 50 })
    watched.fail = path => Object.assign(new Error(`EACCES: permission denied, watch '${path}'`), { code: 'EACCES', syscall: 'watch', path })
    expect(() => watchWork({ home, profile: PROFILE, profileDir, reload: host().reload, logger, expire: async () => Promise.resolve(undefined) })).toThrow('EACCES')
  })

  it('reports a failure that is not one of Changes, and closes without a session', async () => {
    const watcher = watching(async () => Promise.reject(new Error('the Host is gone')))
    await startWork(ctx(), 'plug', terminal(), host())
    writeFileSync(join(source, 'index.js'), 'export default "two"\n')
    await vi.waitFor(() => { expect(messages('warn')).toContain('Delorun could not load your work session\'s folder: Error: the Host is gone') }, { timeout: 60_000, interval: 50 })
    await watcher.close()
    const idle = watchWork({ home, profile: PROFILE, profileDir, reload: host().reload, logger, expire: async () => Promise.resolve(undefined) })
    await idle.close()
    expect(WORK_DEBOUNCE_MS).toBeGreaterThan(0)
  })
})

describe('a work session ends at its bound', () => {
  it('ends the session at its end time without the person, puts the version it started from back and says why', async () => {
    const from = (await readApproved(profileDir)).plugins.plug!.version
    const watcherHost = host()
    const end = afterChangesBoot({ home, profile: PROFILE, logger }, { reload: watcherHost.reload })
    await startWork(ctx(), 'plug', terminal(), host())
    writeFileSync(join(source, 'index.js'), 'export default "two"\n')
    // The load rewrites the session record when it finishes, so the end time is changed after it.
    await vi.waitFor(() => { expect(messages('info')).toContain('Loaded plug from its folder in your work session.') }, { timeout: 60_000, interval: 50 })
    const endsAt = new Date(Date.now() + 500)
    await endingAt(endsAt)
    await vi.waitFor(async () => { expect(await readWorkSession(home, PROFILE)).toBeUndefined() }, { timeout: 60_000, interval: 50 })
    expect(activeIndex()).toBe('export default "one"\n')
    expect((await readApproved(profileDir)).plugins.plug?.version).toBe(from)
    expect(Date.now()).toBeGreaterThanOrEqual(endsAt.getTime())
    expect(watcherHost.calls()).toBe(2)
    // The ending is logged after the session record is removed, so it is awaited too.
    await vi.waitFor(() => { expect(messages('info')).toContain(`Your work session on plug ended at its time limit, ${endsAt.toISOString()}. Nothing was approved: plug keeps the version it had when the session started (${from.slice(0, 7)}), and what its folder holds waits for your review: delorun changes list`) }, { timeout: 60_000, interval: 50 })
    await end()
    expect(messages('error')).toEqual([])
  })

  it('reports a Host that fails to load the approved version after the end, and an end that found no session', async () => {
    const failing = host({ ok: false, error: 'plug threw' })
    await startWork(ctx(), 'plug', terminal(), host())
    await endingAt(new Date(Date.now() - 1))
    const end = afterChangesBoot({ home, profile: PROFILE, logger }, { reload: failing.reload })
    await vi.waitFor(() => { expect(messages('error')).toEqual(['Loading the approved version of plug after the session ended failed: plug threw. Restart Delorun.']) }, { timeout: 60_000, interval: 50 })
    await end()
    const limits = messages('info').filter(message => message.includes('time limit')).length
    await startWork(ctx(), 'plug', terminal(), host())
    const nothingToEnd = vi.fn(async () => Promise.resolve(undefined))
    const watcher = watching(host().reload, { now: () => new Date(Date.now() + 61 * 60_000), expire: nothingToEnd })
    await vi.waitFor(() => { expect(nothingToEnd).toHaveBeenCalled() }, { timeout: 60_000, interval: 50 })
    await watcher.close()
    expect((await readWorkSession(home, PROFILE))?.plugin).toBe('plug')
    expect(messages('info').filter(message => message.includes('time limit'))).toHaveLength(limits)
    const late = () => new Date(Date.now() + 61 * 60_000)
    const expiring = watching(host().reload, { now: late, expire: () => finishWorkWithoutPerson({ ...ctx(), now: late }, 'expired') })
    await vi.waitFor(async () => {
      expect(await readWorkSession(home, PROFILE)).toBeUndefined()
      expect(messages('info').filter(message => message.includes('time limit'))).toHaveLength(limits + 1)
    }, { timeout: 60_000, interval: 50 })
    await expiring.close()
    expect(messages('error')).toHaveLength(1)
  })
})

describe('ending a work session without the person approves nothing new', () => {
  it('Delorun stopping keeps the version the session started from when the Host closes, and the folder\'s state waits for review', async () => {
    const from = (await readApproved(profileDir)).plugins.plug!.version
    const watcherHost = host()
    const end = afterChangesBoot({ home, profile: PROFILE, logger }, { reload: watcherHost.reload })
    await startWork(ctx(), 'plug', terminal(), host())
    writeFileSync(join(source, 'index.js'), 'export default "two"\n')
    await vi.waitFor(() => { expect(watcherHost.calls()).toBe(1) }, { timeout: 60_000, interval: 50 })
    writeFileSync(join(source, 'index.js'), 'export default "three"\n')
    await end()
    expect(await readWorkSession(home, PROFILE)).toBeUndefined()
    expect((await readApproved(profileDir)).plugins.plug?.version).toBe(from)
    expect(activeIndex()).toBe('export default "one"\n')
    expect((await readChangeLog(home, PROFILE)).entries.filter(entry => entry.kind === 'plugin-edit')).toEqual([])
    expect(messages('info')).toContain(`Your work session on plug ended as Delorun stopped. Nothing was approved: plug keeps the version it had when the session started (${from.slice(0, 7)}), and what its folder holds waits for your review: delorun changes list`)
    await afterChangesBoot({ home, profile: PROFILE, logger }, { reload: host().reload })()
  })

  it('a start after a crash keeps the version the session started from, and the folder\'s state waits for review', async () => {
    const printed: string[] = []
    const from = (await readApproved(profileDir)).plugins.plug!.version
    await startWork(ctx(), 'plug', terminal(), host())
    writeFileSync(join(source, 'index.js'), 'export default "two"\n')
    await startChanges({ home, profile: PROFILE }, text => void printed.push(text))
    expect((await readWorkSession(home, PROFILE))?.plugin).toBe('plug')
    await startChanges({ home, profile: PROFILE, ownsHome: true }, text => void printed.push(text))
    expect(await readWorkSession(home, PROFILE)).toBeUndefined()
    expect((await readApproved(profileDir)).plugins.plug?.version).toBe(from)
    expect((await readChangeLog(home, PROFILE)).entries.filter(entry => entry.kind === 'plugin-edit')).toEqual([])
    expect(activeIndex()).toBe('export default "one"\n')
    expect(printed.join('')).toContain(`Your work session on plug ended when Delorun stopped. Nothing was approved: plug keeps the version it had when the session started (${from.slice(0, 7)})`)
  })

  it('a session past its end keeps the version it started from', async () => {
    const from = (await readApproved(profileDir)).plugins.plug!.version
    await startWork(ctx(), 'plug', terminal(), host())
    const late = { ...ctx(), now: () => new Date(Date.now() + 61 * 60_000) }
    expect(await finishWorkWithoutPerson(late, 'expired')).toMatchObject({ ended: 'expired', approved: from })
    expect((await readApproved(profileDir)).plugins.plug?.version).toBe(from)
  })

  it('logs a session it cannot end, which the next start ends', async () => {
    await startWork(ctx(), 'plug', terminal(), host())
    writeFileSync(join(home, 'changes', 'profiles', PROFILE, 'work-session.json'), '{}\n', { mode: 0o600 })
    await afterChangesBoot({ home, profile: PROFILE, logger }, { reload: host().reload })()
    expect(messages('warn')).toEqual(expect.arrayContaining([expect.stringMatching(/^Delorun could not end your work session as it stopped; the next start ends it: .*not a record Delorun wrote/)]))
  })

  it('logs a session it cannot end for a failure that is not one of Changes', async () => {
    await startWork(ctx(), 'plug', terminal(), host())
    // Removing the session record from a directory Delorun cannot write fails with the filesystem's error.
    const records = join(home, 'changes', 'profiles', PROFILE)
    chmodSync(records, 0o500)
    try {
      await afterChangesBoot({ home, profile: PROFILE, logger }, { reload: host().reload })()
    } finally {
      chmodSync(records, 0o700)
    }
    expect(messages('warn')).toEqual(expect.arrayContaining([expect.stringMatching(/^Delorun could not end your work session as it stopped; the next start ends it: Error: EACCES/)]))
  })
})
