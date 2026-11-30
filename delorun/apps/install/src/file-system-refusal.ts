/**
 * How a failure the file system raised reads when no typed Delorun error carries it: a write that found no room
 * (`ENOSPC`) or this user's quota used up (`EDQUOT`) is `NO_SPACE`, and one that met a read-only file system (`EROFS`)
 * is `NOT_WRITABLE`, with the install refusal's codes, reasons and remedies ([write-failure](./write-failure.ts)), so a
 * full disk reads the same whichever command meets it. The launcher and `delorun` list this describer after every other.
 *
 * The refusal names the folder of the path the error names. A write to a file already open names no path; then it
 * names the Delorun home, or the temporary folder when that is on another disk with less room, and no folder when the
 * program has not resolved its home to an absolute path. `EACCES` and `EPERM` stay with the plain report: a read, a
 * process signal or a port raises them too, so they do not show that Delorun could not write.
 *
 * @module @delorun/install/file-system-refusal
 */
import { statfsSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute } from 'node:path'
import { codedReason, refusalDescriber, type Refusal, type RefusalContext, type RefusalDescriber } from '@delorun/home'
import { installRemedies } from './refusal.ts'
import { NO_ROOM, noRoomReason, QUOTA_USED, type Room } from './write-failure.ts'

/** The `errno` code of a file system mounted read-only. */
const READ_ONLY = 'EROFS'

/** The disk that holds a path. */
export interface Disk {
  /** The file system's device number, which tells two disks apart. */
  readonly device: number
  /** The room left on it, or undefined when the file system does not say. */
  readonly room: Room | undefined
}

/** Reads the disk that holds a path. */
export type DiskReader = (path: string) => Disk | undefined

/**
 * The disk that holds a path, read at the path or, when it does not exist, at its nearest folder that does.
 * @param path - the path.
 * @returns the disk, or undefined when no folder on the way to the root can be read.
 */
export function diskOf(path: string): Disk | undefined {
  let current = path
  for (;;) {
    try {
      const { dev } = statSync(current)
      let room: Room | undefined
      try {
        const stats = statfsSync(current)
        room = { bytes: stats.bavail * stats.bsize, files: stats.ffree }
      } catch {
        room = undefined
      }
      return { device: dev, room }
    } catch (error) {
      const parent = dirname(current)
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || parent === current) return undefined
      current = parent
    }
  }
}

/**
 * A string field of a Node error.
 * @param error - the error.
 * @param field - `code` or `path`.
 * @returns the field, or undefined when the error has no such string.
 */
function errorField(error: Error, field: 'code' | 'path'): string | undefined {
  const value = (error as NodeJS.ErrnoException)[field]
  return typeof value === 'string' && value !== '' ? value : undefined
}

/**
 * Whether a failure is one this module describes: no room, a used-up quota, or a read-only file system.
 * @param error - the error.
 * @returns true for `ENOSPC`, `EDQUOT` and `EROFS`.
 */
export function isFileSystemFailure(error: Error): boolean {
  const code = errorField(error, 'code')
  return code === NO_ROOM || code === QUOTA_USED || code === READ_ONLY
}

/**
 * The home a refusal may name: the context's, when the program resolved it to an absolute path, not a placeholder such
 * as `~/.delorun` that names no folder to measure.
 * @param context - what a refusal may name.
 * @returns the home, or undefined.
 */
function resolvedHome(context: RefusalContext): string | undefined {
  return context.home !== undefined && isAbsolute(context.home) ? context.home : undefined
}

/** The write a refusal describes: the file, when the error names it, and the folder it names. */
interface Named {
  /** The file the error names, or words for a file it does not name. */
  readonly path: string
  /** The folder the refusal names and where the room was read. */
  readonly folder: string
  /** The room left there. */
  readonly room: Room | undefined
}

/**
 * The folder a refusal names and the room on its disk.
 * @param error - the error.
 * @param context - the home the program resolved, when it did.
 * @param read - reads a disk.
 * @returns the write, or undefined when there is no folder to name.
 */
function namedWrite(error: Error, context: RefusalContext, read: DiskReader): Named | undefined {
  const path = errorField(error, 'path')
  if (path !== undefined) return { path, folder: dirname(path), room: read(dirname(path))?.room }
  const homePath = resolvedHome(context)
  if (homePath === undefined) return undefined
  const home = read(homePath)
  const temporary = read(tmpdir())
  if (home?.room !== undefined && temporary?.room !== undefined && temporary.device !== home.device && temporary.room.bytes < home.room.bytes) return { path: 'a file there', folder: tmpdir(), room: temporary.room }
  return { path: 'a file there', folder: homePath, room: home?.room }
}

/**
 * The refusal for no room, a used-up quota, or a read-only file system.
 * @param error - an error {@link isFileSystemFailure} accepts.
 * @param context - what a refusal may name: the home, for a write that names no path.
 * @param read - reads a disk; the real file system's by default.
 * @returns the refusal, with `NO_SPACE` or `NOT_WRITABLE` and the install refusal's remedies.
 */
export function fileSystemRefusal(error: Error, context: RefusalContext, read: DiskReader = diskOf): Refusal {
  const code = errorField(error, 'code') ?? NO_ROOM
  if (code === READ_ONLY) {
    const path = errorField(error, 'path')
    const folder = path === undefined ? resolvedHome(context) : dirname(path)
    return {
      lead: folder === undefined ? 'Delorun stopped because a disk it writes to is read-only.' : `Delorun stopped because it cannot write to ${folder}.`,
      reason: codedReason('NOT_WRITABLE', `the file system is read-only (${error.message})`),
      remedies: installRemedies('NOT_WRITABLE'),
    }
  }
  const write = namedWrite(error, context, read)
  if (write === undefined) {
    return { lead: 'Delorun stopped because there is no room left on a disk it writes to.', reason: codedReason('NO_SPACE', error.message), remedies: installRemedies('NO_SPACE') }
  }
  // A used-up quota says nothing about the disk's room, as the install refusal reads it.
  const room = code === QUOTA_USED ? undefined : write.room
  return {
    lead: `Delorun stopped because there is no room left to write to ${write.folder}.`,
    reason: codedReason('NO_SPACE', `${noRoomReason({ path: write.path, folder: write.folder, step: 'the write', source: write.folder }, code, room)} (${error.message})`),
    remedies: installRemedies('NO_SPACE'),
  }
}

/** How no room, a used-up quota, or a read-only file system reads: Node's own `Error` by its `errno` code, listed last. */
export const fileSystemDescriber: RefusalDescriber<Error> = refusalDescriber(Error, (error, context) => fileSystemRefusal(error, context), isFileSystemFailure)
