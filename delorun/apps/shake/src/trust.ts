/**
 * What a scenario may change about the run's release channel and release log, to prove what an install or an update
 * does when the log stays silent or contradicts the release, when the channel names a release whose archive was
 * changed after signing, and when it names a newer release, or one after that whose Host fails the update's health
 * check. The harness puts both back after every scenario, so the next one starts from the run's own channel and an
 * agreeing log.
 *
 * @module @delorun/shake/trust
 */
import { join } from 'node:path'
import type { LogMode } from '@delorun/release/tests/closures/servers'
import { tamperedArchive } from '@delorun/release/tests/closures/parts'
import type { LocalChannel } from './fixtures/channel.ts'
import { derivedClosure, type ClosureDirectory } from './fixtures/closure.ts'

export type { LogMode } from '@delorun/release/tests/closures/servers'

/** The version the run's release carries, which the template home installs. */
export const INSTALLED_VERSION = '0.5.0'

/** The version of the release whose archive was changed after signing. */
export const TAMPERED_VERSION = '0.6.0'

/** The version of the release an update goes to from {@link INSTALLED_VERSION}, the same closure. */
export const UPDATED_VERSION = '0.5.1'

/** The version of the release after {@link UPDATED_VERSION} whose Host never answers the update's health check. */
export const UNHEALTHY_VERSION = '0.5.2'

/**
 * The version of the release after {@link INSTALLED_VERSION} that migrates the chat data: its chat-states storage unit
 * is at version 2, which {@link INSTALLED_VERSION} refuses to read, and it is outside the engines range of the plugin
 * fixture that runs on 0.5 only, so its update report names both.
 */
export const MIGRATED_VERSION = '0.6.1'

/**
 * The version of the release after {@link UPDATED_VERSION} that rewrites the comment line next to the one a person's edit
 * of Delorun's bundle patch rewrites, so that edit conflicts with it.
 */
export const NEIGHBOUR_VERSION = '0.5.3'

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
  /**
   * Sign release {@link UPDATED_VERSION} after the installed release and serve the channel naming it.
   * @returns the version the channel names now.
   */
  serveUpdated(): Promise<string>
  /**
   * Sign release {@link UNHEALTHY_VERSION} after {@link UPDATED_VERSION} and serve the channel naming it. The studio's
   * index is removed from it, so the Host it starts never answers the update's health check.
   * @returns the version the channel names now.
   */
  serveUnhealthy(): Promise<string>
  /**
   * Sign release {@link MIGRATED_VERSION} after the installed release and serve the channel naming it.
   * @returns the version the channel names now.
   */
  serveMigrated(): Promise<string>
  /**
   * Sign release {@link NEIGHBOUR_VERSION} after {@link UPDATED_VERSION} and serve the channel naming it.
   * @returns the version the channel names now.
   */
  serveNeighbour(): Promise<string>
}

/** Each release a scenario may ask for, made once, when it first asks. */
export interface ReleaseMakers {
  /** Release {@link TAMPERED_VERSION}. */
  readonly tampered: () => Promise<ClosureDirectory>
  /** Release {@link UPDATED_VERSION}. */
  readonly updated: () => Promise<ClosureDirectory>
  /** Release {@link UNHEALTHY_VERSION}. */
  readonly unhealthy: () => Promise<ClosureDirectory>
  /** Release {@link MIGRATED_VERSION}. */
  readonly migrated: () => Promise<ClosureDirectory>
  /** Release {@link NEIGHBOUR_VERSION}. */
  readonly neighbour: () => Promise<ClosureDirectory>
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
 * @param makers - make each release's closure, once.
 * @returns the handle.
 */
export function createTrust(channel: LocalChannel, installed: string, makers: ReleaseMakers): PreparedTrust {
  const closures = new Map<keyof ReleaseMakers, Promise<ClosureDirectory>>()
  const closure = (name: keyof ReleaseMakers): Promise<ClosureDirectory> => {
    const made = closures.get(name) ?? makers[name]()
    closures.set(name, made)
    return made
  }
  const updated = async (): Promise<string> => channel.publish('updated', [await closure('updated')], installed)
  return {
    logMode: mode => channel.logMode(mode),
    async serveTampered() {
      channel.serve(await channel.publish('tampered', [await closure('tampered')], installed))
      return TAMPERED_VERSION
    },
    async serveUpdated() {
      channel.serve(await updated())
      return UPDATED_VERSION
    },
    async serveUnhealthy() {
      channel.serve(await channel.publish('unhealthy', [await closure('unhealthy')], await updated()))
      return UNHEALTHY_VERSION
    },
    async serveMigrated() {
      channel.serve(await channel.publish('migrated', [await closure('migrated')], installed))
      return MIGRATED_VERSION
    },
    async serveNeighbour() {
      channel.serve(await channel.publish('neighbour', [await closure('neighbour')], await updated()))
      return NEIGHBOUR_VERSION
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
