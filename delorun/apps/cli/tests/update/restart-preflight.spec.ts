/**
 * A restart's preflight (`delorun/apps/cli/src/update/restart-preflight.ts`, C19, #368, L411) over a real home set up
 * with `delorun setup --yes`: the profile the successor would boot is composed as a dry run that replaces none of the
 * running Host's overlays; a profile the start refuses, or one with weaker sandbox protection than the running Host's,
 * refuses the restart with the start's own words; rows the person's profile turned off since boot pass as named.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { stringify } from 'yaml'
import type { BootRow, HostProtection } from '@delorun/home-process'
import { prepareHome, type CommandContext } from '../../src/command.ts'
import { composeDelorunProfile, composedRows, NO_APPROVED_CONTENT, type ComposedStart } from '../../src/compose.ts'
import { CliError, EXIT } from '../../src/exit.ts'
import { main } from '../../src/main.ts'
import { NO_RELEASE_PACKS } from '../../src/release-packs.ts'
import { upstreamDependencies } from '../../src/start.ts'
import { bootProtectionOf } from '../../src/update/host.ts'
import { removeRestartScratch, restartPreflight, type RestartPreflightBaseline } from '../../src/update/restart-preflight.ts'

let osHome: string
let delorunHome: string
let context: CommandContext

beforeEach(async () => {
  osHome = realpathSync(mkdtempSync(join(tmpdir(), 'delorun-restart-preflight-')))
  delorunHome = join(osHome, '.delorun')
  vi.stubEnv('HOME', osHome)
  vi.stubEnv('USERPROFILE', osHome)
  vi.stubEnv('DSH_HOME', join(osHome, '.dsh'))
  vi.stubEnv('DELORUN_HOME', undefined)
  vi.stubEnv('DELORUN_PROFILE', undefined)
  context = { env: { HOME: osHome, DSH_HOME: join(osHome, '.dsh'), DEEPSEEK_API_KEY: 'fixture-key' }, stdout: () => undefined, stderr: () => undefined }
  expect(await main(['setup', '--yes'], context)).toBe(EXIT.ok)
  await prepareHome(context, undefined, true)
}, 60_000)

afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(osHome, { recursive: true, force: true })
})

/** What the compose printed, by dry run and by boot. */
let printed: string[] = []

/**
 * Compose the default profile as the start does, or as the preflight's dry run does.
 * @param overlayDirectory - the dry run's folder; absent for a boot.
 * @returns the composed start.
 */
async function compose(overlayDirectory?: string): Promise<ComposedStart> {
  const output = { stdout: (text: string) => { printed.push(text) }, stderr: (text: string) => { printed.push(text) } }
  return composeDelorunProfile({ home: delorunHome, profile: 'default', kind: 'cli', output: overlayDirectory === undefined ? output : { stdout: () => {}, stderr: () => {} }, env: {}, osHome, ...overlayDirectory === undefined ? {} : { overlayDirectory } }, { prepareProfile: upstreamDependencies().prepareProfile, approvedPluginContent: NO_APPROVED_CONTENT, releasePacks: NO_RELEASE_PACKS })
}

/** The profile's own patch, with a patch appended. */
function appendToProfilePatch(patch: object): string {
  const path = join(delorunHome, 'profiles', 'default', 'cordis.patch.yml')
  writeFileSync(path, `${readFileSync(path, 'utf8')}\n${stringify([patch])}`)
  return path
}

const row = (id: string, name: string, generated = false): BootRow => ({ id, name, generated })

/**
 * What a Host booted on the profile as it is now would hand the preflight, with extra rows.
 * @param extra - rows the Host had beside the required ones.
 * @param failed - rows that were disabled or did not load at boot.
 * @param protection - its protection, by default the composed one.
 */
async function baselineOf(extra: readonly BootRow[] = [], failed: readonly BootRow[] = [], protection?: HostProtection): Promise<RestartPreflightBaseline> {
  const composed = await compose()
  const rows = composedRows(composed)
  return {
    rows: [...rows.map(each => row(each.id, each.name)), ...extra],
    // As a booted Host's `failedRows`: the opt-in rows a bundle inserts disabled among them.
    failedRows: [...rows.filter(each => each.disabled).map(each => row(each.id, each.name)), ...failed],
    protection: protection ?? bootProtectionOf(rows, composed.startOnlySockets),
  }
}

const preflight = (baseline: RestartPreflightBaseline) => restartPreflight(delorunHome, 'default', compose, baseline)

/** The running Host's overlays and every file in its run directory, to show a dry run changes none. */
function runDirectory(): Record<string, string> {
  const dir = join(delorunHome, 'run', 'default')
  return Object.fromEntries(readdirSync(dir, { withFileTypes: true }).filter(entry => entry.isFile()).map(entry => [entry.name, readFileSync(join(dir, entry.name), 'utf8')]))
}

describe('a restart\'s preflight (#368)', { timeout: 60_000 }, () => {
  beforeEach(() => { printed = [] })

  it('passes the profile the Host booted on, naming nothing, and leaves the run directory as the boot left it', async () => {
    const baseline = await baselineOf()
    // A running Host's overlay, marked so a dry run that wrote over it shows.
    const overlay = join(delorunHome, 'run', 'default', 'sandbox.patch.yml')
    writeFileSync(overlay, `${readFileSync(overlay, 'utf8')}# the running Host's\n`)
    const before = runDirectory()
    printed = []
    expect(await preflight(baseline)).toEqual({ kind: 'passes', namedRows: [] })
    expect(runDirectory()).toEqual(before)
    expect(readdirSync(join(delorunHome, 'run', 'default')).filter(name => name.startsWith('restart-preflight-'))).toEqual([])
    expect(printed).toEqual([])
  })

  it('refuses a profile that disables a protected row, with the start\'s refusal naming the row and the file', async () => {
    const baseline = await baselineOf()
    const path = appendToProfilePatch({ id: 'delorun-multiview', disabled: true })
    const answer = await preflight(baseline)
    expect(answer.kind).toBe('refused')
    const detail = answer.kind === 'refused' ? answer.detail : ''
    expect(detail).toContain('would boot without protections Delorun requires')
    expect(detail).toContain(`delorun-multiview is disabled (set in ${path})`)
    expect(detail).toContain('delorun recover safe-mode')
    expect(readdirSync(join(delorunHome, 'run', 'default')).filter(name => name.startsWith('restart-preflight-'))).toEqual([])
  })

  it('names the rows the person disabled or removed since boot, and not a row that failed then or whose id was made up', async () => {
    const baseline = await baselineOf([row('ui-settings-models', '@deepseek-ai/dsh-ui-settings-models'), row('person-gone', './gone.js'), row('a1b2c3', './made-up.js', true), row('failed-at-boot', './failed.js')], [row('failed-at-boot', './failed.js')])
    appendToProfilePatch({ id: 'ui-settings-models', disabled: true })
    expect(await preflight(baseline)).toEqual({ kind: 'passes', namedRows: ['ui-settings-models', 'person-gone'] })
  })

  it('does not name a removed row whose id is another row\'s plugin, which H3 would read as naming that plugin\'s rows', async () => {
    // H3 accepts every row of a named plugin, a protected row's changed settings included.
    const baseline = await baselineOf([row('@delorun/plugin-fetch-guard', './shadow.js')])
    expect(await preflight(baseline)).toEqual({ kind: 'passes', namedRows: [] })
  })

  it('refuses a profile whose sandbox protection is weaker than the running Host\'s, saying how', async () => {
    const booted = await baselineOf()
    const stricter = { ...booted.protection!, deniedSockets: [...booted.protection!.deniedSockets, '/run/booted-only.sock'], privateTmp: true }
    const answer = await preflight({ ...booted, protection: stricter })
    expect(answer).toMatchObject({ kind: 'refused' })
    expect(answer.kind === 'refused' ? answer.detail : '').toContain('would restart with weaker protection: the sandbox row no longer denies /run/booted-only.sock')
  })

  it('throws a failure the start does not word, for the restart to refuse and log, and leaves no folder behind', async () => {
    const baseline = await baselineOf()
    await expect(restartPreflight(delorunHome, 'default', () => Promise.reject(new Error('disk full')), baseline)).rejects.toThrow('disk full')
    expect(readdirSync(join(delorunHome, 'run', 'default')).filter(name => name.startsWith('restart-preflight-'))).toEqual([])
    // A run directory it cannot make its folder in throws too, before anything is composed.
    let composed = 0
    await expect(restartPreflight(delorunHome, 'gone', () => { composed += 1; return compose() }, baseline)).rejects.toThrow()
    expect(composed).toBe(0)
  })

  it('escapes the characters a terminal acts on in a refusal and bounds its length', async () => {
    const answer = await restartPreflight(delorunHome, 'default', () => Promise.reject(new CliError(EXIT.failed, `delorun: row \u001b[2Jx\n${'y'.repeat(5000)}`)), await baselineOf())
    const detail = answer.kind === 'refused' ? answer.detail : ''
    expect(detail).toContain('row \\u001b[2Jx\n')
    expect(detail.length).toBeLessThanOrEqual(4001)
  })

  it('does not name an id two rows had at boot, nor one that is a plugin name in the composed profile', async () => {
    const baseline = await baselineOf([row('twice', './a.js'), row('twice', './b.js'), row('@deepseek-ai/dsh-client-ui-settings-models', './c.js')])
    expect(await preflight(baseline)).toEqual({ kind: 'passes', namedRows: [] })
  })

  it('leaves the folders a killed preflight left behind for the next boot to remove', () => {
    const dir = join(delorunHome, 'run', 'default')
    mkdirSync(join(dir, 'restart-preflight-abc123', 'nested'), { recursive: true })
    writeFileSync(join(dir, 'kept.yml'), '[]\n')
    removeRestartScratch(delorunHome, 'default')
    expect(readdirSync(dir).filter(name => name.startsWith('restart-preflight-'))).toEqual([])
    expect(existsSync(join(dir, 'kept.yml'))).toBe(true)
    removeRestartScratch(delorunHome, 'no-such-profile')
  })

  it('in safe mode, writes its own safe-mode overlay in its folder and leaves the running Host\'s in place', async () => {
    expect(await main(['recover', 'safe-mode'], context)).toBe(EXIT.ok)
    const baseline = await baselineOf()
    const overlay = join(delorunHome, 'run', 'default', 'safe-mode.patch.yml')
    // The running Host's overlay, marked; a dry run would write over it, or remove it when no row needs disabling now.
    writeFileSync(overlay, `${existsSync(overlay) ? readFileSync(overlay, 'utf8') : '[]\n'}# the running Host's\n`)
    const before = runDirectory()
    printed = []
    expect(await preflight(baseline)).toMatchObject({ kind: 'passes' })
    expect(runDirectory()).toEqual(before)
    expect(printed).toEqual([])
  })
})
