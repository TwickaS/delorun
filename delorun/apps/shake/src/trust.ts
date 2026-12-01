/**
 * What a scenario may change about the run's release channel and release log, to prove what an install or an update
 * does when the log stays silent or contradicts the release, or when the channel names a release whose archive was
 * changed after signing. The harness puts both back after every scenario, so the next one starts from the run's own
 * channel and an agreeing log.
 *
 * @module @delorun/shake/trust
 */
import { join } from 'node:path'
import type { LogMode } from '@delorun/release/tests/journey/servers'
import { tamperedArchive } from '@delorun/release/tests/journey/parts'
import type { LocalChannel } from './fixtures/channel.ts'
import { derivedClosure, type ClosureDirectory } from './fixtures/closure.ts'

export type { LogMode } from '@delorun/release/tests/journey/servers'

/** The version the run's release carries, which the template home installs. */
export const INSTALLED_VERSION = '0.1.0'

/** The version of the release whose archive was changed after signing. */
export const TAMPERED_VERSION = '0.4.0'

/** The file inside the tampered release's archive that has one byte changed. */
export const TAMPERED_FILE = 'data-formats.json'

/** The run's release log and channel, as a scenario changes them. */
export interface ShakeTrust {
  /**
   * How the release log answers the launcher's reads from now on.
   * @param mode - `agree`, `silent` (an unreachable log) or `contradict` (a fork signed with the same key).
   */
  logMode(mode: LogMode): void
  /**
   * Sign release {@link TAMPERED_VERSION} after the installed release and serve the channel naming it. Its archive has
   * one byte of {@link TAMPERED_FILE} changed, while its signed file list describes the file before the change.
   * @returns the version the channel names now.
   */
  serveTampered(): Promise<string>
}

/** The run's trust handle, which the harness also resets after each scenario. */
export interface PreparedTrust extends ShakeTrust {
  /** Serve the run's own channel again, with an agreeing log. */
  reset(): void
}

/**
 * The run's trust handle over its channel.
 * @param channel - the run's channel.
 * @param installed - the channel directory naming the installed release, which {@link PreparedTrust.reset} serves.
 * @param tampered - makes the tampered release's closure, once.
 * @returns the handle.
 */
export function createTrust(channel: LocalChannel, installed: string, tampered: () => Promise<ClosureDirectory>): PreparedTrust {
  let closure: Promise<ClosureDirectory> | undefined
  return {
    logMode: mode => channel.logMode(mode),
    async serveTampered() {
      closure ??= tampered()
      channel.serve(await channel.publish('tampered', [await closure], installed))
      return TAMPERED_VERSION
    },
    reset() {
      channel.logMode('agree')
      channel.serve(installed)
    },
  }
}

/**
 * Release {@link TAMPERED_VERSION}: the base closure under that version, then its archive with one byte of
 * {@link TAMPERED_FILE} changed and the honest file list kept, as the journey made it.
 * @param base - the base closure.
 * @param cache - the commit's closure cache, which keeps the honest release.
 * @param work - a directory for the changed archive.
 * @returns the tampered closure.
 */
export async function tamperedRelease(base: ClosureDirectory, cache: string, work: string): Promise<ClosureDirectory> {
  const honest = await derivedClosure(base, cache, TAMPERED_VERSION, 'base')
  return { directory: await tamperedArchive(honest.directory, TAMPERED_VERSION, TAMPERED_FILE, join(work, `tampered-${TAMPERED_VERSION}`)), version: TAMPERED_VERSION }
}
