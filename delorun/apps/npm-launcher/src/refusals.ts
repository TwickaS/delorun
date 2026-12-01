/**
 * What the launcher prints when it stops, and what it offers: `@delorun/home`'s refusal format, the one `delorun`
 * shares, in contract C1's and C2's terms. Each refusal leads with what Delorun did, then why, naming the code and the
 * release, host or file it concerns, then what the person can do; none of them claims a check passed. Every refusal
 * passes `@delorun/logs`'s redactor before it is printed, and a failure the launcher did not catch prints the same way.
 *
 * @module @delorun/npm-launcher/refusals
 */
import { describeFailure, homeLayoutDescriber, installLastResort, renderRefusal, type FatalProcess, type Refusal, type RefusalDescriber } from '@delorun/home'
import { fileSystemDescriber, installDescriber, watchLimitDescriber } from '@delorun/install'
import { Redactor } from '@delorun/logs'
import { RELEASE_VERIFY_DESCRIBERS } from '@delorun/release-verify/refusal'
import { runtimeStoreDescriber } from '@delorun/runtime-store'

/** The launcher's exit codes. */
export const LAUNCHER_EXIT = {
  /** The runtime ran and ended with its own status. */
  ok: 0,
  /** Delorun refused or failed, and nothing ran. */
  failed: 1,
  /** The command line is wrong. */
  usage: 2,
} as const

/** An exit code the launcher returns. */
export type LauncherExit = (typeof LAUNCHER_EXIT)[keyof typeof LAUNCHER_EXIT]

/** A refusal, as the launcher prints it. */
export interface LauncherRefusal {
  /** The text for standard error, every line ending with a newline. */
  readonly text: string
  /** The exit code. */
  readonly exit: LauncherExit
  /** What the person can do, in order; empty when the launcher offers nothing. */
  readonly remedies: readonly string[]
}

/** What naming a remedy, or the disk of a write that names no path, needs. */
export interface RemedyContext {
  /** The resolved Delorun home. */
  readonly home: string
  /** The CLI profile. */
  readonly profile: string
}

/**
 * The describers of every typed error the launcher's packages raise on its path: the home's, the install's, the runtime
 * store's and the release-log check's; then, last, a write the file system refused because its disk is full or
 * read-only, which no typed error carries.
 */
export const LAUNCHER_DESCRIBERS: readonly RefusalDescriber[] = [homeLayoutDescriber, installDescriber, runtimeStoreDescriber, ...RELEASE_VERIFY_DESCRIBERS, fileSystemDescriber, watchLimitDescriber]

/** The launcher's redactor: `@delorun/logs`'s listed secret forms, since the launcher registers no secret value. */
const REDACTOR = new Redactor()

/**
 * A refusal as the launcher prints it: `@delorun/home`'s format through the launcher's redactor.
 * @param refusal - the refusal.
 * @returns the redacted text, every line ending with a newline.
 */
export function renderLauncherRefusal(refusal: Refusal): string {
  return renderRefusal(refusal, REDACTOR)
}

/**
 * The refusal for anything the launcher caught, which is what it prints before it stops.
 * @param error - the value thrown.
 * @param context - the profile a remedy's command names, and the home whose disk a full-disk refusal names.
 * @returns the refusal, its text redacted; an unrecognised failure reads `Delorun stopped: <message>` and offers no remedy.
 */
export function refusalFor(error: unknown, context: RemedyContext): LauncherRefusal {
  const refusal = describeFailure(error, LAUNCHER_DESCRIBERS, { profile: context.profile, home: context.home })
  return { text: renderLauncherRefusal(refusal), exit: LAUNCHER_EXIT.failed, remedies: refusal.remedies }
}

/**
 * What the launcher's last-resort refusals may name: the home, once the launcher has resolved it
 * ({@link noteLauncherHome}), so a write that names no path names that home's disk.
 */
const lastResortContext: { home?: string } = {}

/**
 * Give the launcher's last-resort handler the home the launcher resolved.
 * @param home - the resolved Delorun home.
 */
export function noteLauncherHome(home: string): void {
  lastResortContext.home = home
}

/** The last remedy of the launcher's fatal report: the launcher keeps no log. */
export const LAUNCHER_NO_LOG_POINTER = 'The launcher keeps no log, so this report is all it recorded; run the same command again, and report this if it repeats.'

/** What {@link installLauncherLastResort} reports through; the real process's by default. */
export interface LauncherFatalIo {
  /** The process whose events it reports. */
  readonly process: FatalProcess
  /** Writes to standard error. */
  readonly stderr: (text: string) => void
  /** Ends the process. */
  readonly exit: (code: number) => void
}

/**
 * Install `@delorun/home`'s last-resort handler for the launcher's process, once, before its main module loads: a failure
 * the launcher did not catch prints as a redacted refusal with the launcher's describers and exits 1, naming the home
 * once the launcher has resolved it. The runtime the launcher starts is a child process with a handler of its own.
 * @param io - the process, standard error and the exit.
 * @returns the uninstaller.
 * @throws {Error} when a handler is already installed on the process.
 */
export function installLauncherLastResort(io: LauncherFatalIo = {
  process,
  stderr: text => void process.stderr.write(text),
  exit: code => process.exit(code),
}): () => void {
  return installLastResort({ ...io, describers: LAUNCHER_DESCRIBERS, context: lastResortContext, redactor: REDACTOR, record: () => ({ pointer: LAUNCHER_NO_LOG_POINTER }) })
}
