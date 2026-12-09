/**
 * A restart's preflight (C19, #368, L411): before a restart pauses a chat or stops the running Host, compose the profile
 * the successor would boot, as a dry run, and check it as the start and the successor's H3 would. A profile the start
 * refuses (a protected row disabled, missing or doubled, the sandbox row set wrongly) or whose sandbox protection is
 * weaker than the running Host's refuses the restart while this Host still runs. Rows the person's profile disabled or
 * removed since this Host booted pass, named, so the successor's H3 accepts them. It composes from the profile's files
 * with this process's code: a refusal only a new runtime's bundles or release would bring is not foreseen, and the
 * successor's own health check still fails closed on it.
 *
 * @module @delorun/cli/update/restart-preflight
 */
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { runDirectory } from '@delorun/home'
import type { BootRow, HostProtection, RestartPreflight } from '@delorun/home-process'
import { composedRows, type ComposedStart } from '../compose.ts'
import { CliError } from '../exit.ts'
import { composedRow, isRecord } from '../patch-layers.ts'
import { protectionWeakenings } from '../sandbox-protection.ts'
import { printable } from '../terminal-text.ts'
import { bootProtectionOf } from './host.ts'

/** The prefix of a preflight's throwaway folder in the profile's run directory. */
const SCRATCH_PREFIX = 'restart-preflight-'

/** The longest refusal the preflight hands on: the studio shows it, and every device with the restart grant reads it. */
const DETAIL_LIMIT = 4000

/** The running Host's rows as they are and the protection it booted with, which the preflight holds the composed profile to. */
export interface RestartPreflightBaseline {
  /** Every row the Host has now. */
  readonly rows: readonly BootRow[]
  /** The rows the Host has disabled or that did not load, as it runs now. */
  readonly failedRows: readonly BootRow[]
  /** The sandbox protection the Host booted with. */
  readonly protection: HostProtection | undefined
}

/**
 * Compose the successor's profile in a throwaway folder under the profile's run directory and check it.
 * @param home - the resolved Delorun home.
 * @param profile - the CLI profile.
 * @param compose - the start's composition as a dry run: its overlays go in the folder it is given, and it prints nothing.
 * @param baseline - the running Host's rows and protection.
 * @returns `refused` with the start's refusal or the protection the profile weakens; otherwise `passes`, naming the rows
 *   the profile disabled or removed since the Host booted.
 * @throws {Error} any other failure to compose or to make the folder; the restart then refuses, logging the error.
 */
export async function restartPreflight(home: string, profile: string, compose: (overlayDirectory: string) => Promise<ComposedStart>, baseline: RestartPreflightBaseline): Promise<RestartPreflight> {
  let scratch: string | undefined
  try {
    scratch = mkdtempSync(join(runDirectory(home, profile), SCRATCH_PREFIX))
    let composed: ComposedStart
    try {
      composed = await compose(scratch)
    } catch (error) {
      // The start's own refusal names each row, the file that sets it and the remedy.
      if (error instanceof CliError) return { kind: 'refused', detail: shown(error.message) }
      throw error
    }
    const weaker = weakenings(baseline.protection, bootProtectionOf(composedRows(composed), composed.startOnlySockets))
    if (weaker.length > 0) return { kind: 'refused', detail: shown(`delorun: the profile ${profile} would restart with weaker protection: the sandbox row ${weaker.join('; it ')}. Remove those settings, then restart again.`) }
    return { kind: 'passes', namedRows: rowsTurnedOff(composed, baseline) }
  } finally {
    if (scratch !== undefined) rmSync(scratch, { recursive: true, force: true })
  }
}

/**
 * Remove the folders of preflights a killed process left behind. The boot calls it while it holds the profile's lock,
 * before any restart of the Host it boots can check a profile.
 * @param home - the resolved Delorun home.
 * @param profile - the CLI profile.
 */
export function removeRestartScratch(home: string, profile: string): void {
  const dir = runDirectory(home, profile)
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return
  }
  for (const name of names.filter(each => each.startsWith(SCRATCH_PREFIX))) rmSync(join(dir, name), { recursive: true, force: true })
}

/**
 * A refusal as the studio shows it: each line with the characters a terminal acts on escaped, at most
 * {@link DETAIL_LIMIT} characters.
 * @param detail - the refusal.
 * @returns it, shown safely.
 */
function shown(detail: string): string {
  const text = detail.split('\n').map(printable).join('\n')
  return text.length <= DETAIL_LIMIT ? text : `${text.slice(0, DETAIL_LIMIT)}…`
}

/**
 * How the composed protection is weaker than the running Host's.
 * @param before - the running Host's protection, or undefined when it booted with none.
 * @param after - the composed profile's.
 * @returns each weakening in words; none when the Host booted with no protection to hold to.
 */
function weakenings(before: HostProtection | undefined, after: HostProtection | undefined): string[] {
  if (before === undefined) return []
  if (after === undefined) return ['sets no protected home']
  return protectionWeakenings(before, after)
}

/**
 * The rows the Host has loaded that the composed profile disables or no longer has: the person turned them off, so
 * the successor's H3 accepts them as named. A row whose id the Loader made up is matched by plugin at H3 and is left out.
 * H3 also accepts every row whose plugin a named id equals, a protected row's changed settings among them, so a row whose
 * id is a plugin name, in the running Host or in the composed profile, is left out too, and so is an id two of its rows have: the
 * successor's H3 then fails for that row, and this Host boots again.
 * @param composed - the composed profile.
 * @param baseline - the running Host's rows and protection.
 * @returns the rows' ids.
 */
function rowsTurnedOff(composed: ComposedStart, baseline: RestartPreflightBaseline): string[] {
  const failed = new Set(baseline.failedRows.map(row => row.id))
  const plugins = new Set([...baseline.rows.map(row => row.name), ...pluginNames(composed.layers.flatMap(layer => layer.patches))])
  const counts = new Map<string, number>()
  for (const row of baseline.rows) counts.set(row.id, (counts.get(row.id) ?? 0) + 1)
  return baseline.rows.filter(row => !row.generated && !failed.has(row.id) && !plugins.has(row.id) && counts.get(row.id) === 1).flatMap((row) => {
    const entry = composedRow(composed.layers, row.id)
    return entry === undefined || entry.disabled === true ? [row.id] : []
  })
}

/**
 * Every plugin name the patches and the rows they insert name, at any depth.
 * @param entries - the patches or entries.
 * @returns the names.
 */
function pluginNames(entries: readonly unknown[]): string[] {
  return entries.filter(isRecord).flatMap(entry => [
    ...typeof entry.name === 'string' ? [entry.name] : [],
    ...pluginNames(Array.isArray(entry.insert) ? entry.insert : []),
    ...pluginNames(Array.isArray(entry.config) ? entry.config : []),
  ])
}
