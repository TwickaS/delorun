/**
 * A restart's preflight (C19, #368, L411): before a restart pauses a chat or stops the running Host, compose the profile
 * the successor would boot, as a dry run, and check it as the start and the successor's H3 would. A profile the start
 * refuses (a protected row disabled, missing or doubled, the sandbox row set wrongly) or whose sandbox protection is
 * weaker than the running Host's refuses the restart while this Host still runs. Rows the person's profile disabled or
 * removed since this Host booted pass, named, so the successor's H3 accepts them.
 *
 * @module @delorun/cli/update/restart-preflight
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { runDirectory } from '@delorun/home'
import type { BootRow, HostProtection, RestartPreflight } from '@delorun/home-process'
import { composedRows, type ComposedStart } from '../compose.ts'
import { CliError } from '../exit.ts'
import { composedRow } from '../patch-layers.ts'
import { protectionWeakenings } from '../sandbox-protection.ts'
import { bootProtectionOf } from './host.ts'

/** What the running Host booted with, which the preflight holds the composed profile to. */
export interface RestartPreflightBaseline {
  /** Every row the Host had at boot. */
  readonly rows: readonly BootRow[]
  /** The rows that were disabled or did not load at boot. */
  readonly failedRows: readonly BootRow[]
  /** The sandbox protection the Host booted with. */
  readonly protection: HostProtection | undefined
}

/**
 * Compose the successor's profile in a throwaway folder under the profile's run directory and check it.
 * @param home - the resolved Delorun home.
 * @param profile - the CLI profile.
 * @param compose - the start's composition as a dry run: its overlays go in the folder it is given, and it prints nothing.
 * @param baseline - what the running Host booted with.
 * @returns `refused` with the start's refusal or the protection the profile weakens; otherwise `passes`, naming the rows
 *   the profile disabled or removed since the Host booted.
 */
export async function restartPreflight(home: string, profile: string, compose: (overlayDirectory: string) => Promise<ComposedStart>, baseline: RestartPreflightBaseline): Promise<RestartPreflight> {
  const scratch = mkdtempSync(join(runDirectory(home, profile), 'restart-preflight-'))
  try {
    let composed: ComposedStart
    try {
      composed = await compose(scratch)
    } catch (error) {
      // The start's own refusal names each row, the file that sets it and the remedy; anything else fails closed.
      if (error instanceof CliError) return { kind: 'refused', detail: error.message }
      return { kind: 'refused', detail: `delorun: the profile ${profile} could not be checked before the restart: ${error instanceof Error ? error.message : String(error)}` }
    }
    const weaker = weakenings(baseline.protection, bootProtectionOf(composedRows(composed), composed.startOnlySockets))
    if (weaker.length > 0) return { kind: 'refused', detail: `delorun: the profile ${profile} would restart with weaker protection: the sandbox row ${weaker.join('; it ')}. Remove those settings, then restart again.` }
    return { kind: 'passes', namedRows: rowsTurnedOff(composed, baseline) }
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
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
 * The rows the Host loaded at boot that the composed profile disables or no longer has: the person turned them off, so
 * the successor's H3 accepts them as named. A row whose id the Loader made up is matched by plugin at H3 and is left out.
 * H3 also accepts every row whose plugin a named id equals, a protected row's changed settings among them, so a row whose
 * id is another row's plugin name is left out too: the successor's H3 then fails, and this Host boots again.
 * @param composed - the composed profile.
 * @param baseline - what the Host booted with.
 * @returns the rows' ids.
 */
function rowsTurnedOff(composed: ComposedStart, baseline: RestartPreflightBaseline): string[] {
  const failed = new Set(baseline.failedRows.map(row => row.id))
  const plugins = new Set(baseline.rows.map(row => row.name))
  return baseline.rows.filter(row => !row.generated && !failed.has(row.id) && !plugins.has(row.id)).flatMap((row) => {
    const entry = composedRow(composed.layers, row.id)
    return entry === undefined || entry.disabled === true ? [row.id] : []
  })
}
