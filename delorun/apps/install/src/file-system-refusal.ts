/**
 * How a failure the file system raised reads when no typed Delorun error carries it: a write that found no room
 * (`ENOSPC`) or this user's quota used up (`EDQUOT`) is `NO_SPACE`, and one that met a read-only file system (`EROFS`)
 * is `NOT_WRITABLE`, with the install refusal's codes, reasons and remedies ([write-failure](./write-failure.ts)), so a
 * full disk reads the same whichever command meets it. The launcher and `delorun` list this describer after every other
 * but [the watch limit's](./watch-limit-refusal.ts).
 *
 * Only a write raises them here: an error whose system call is one that writes, or that names none. `fs.watch` raises
 * `ENOSPC` when the limit of watched folders is reached, which is not a full disk, so it is left to the watch limit's. The
 * refusal names the folder of the path the error names, the destination's for a copy, a link or a rename. A write to a
 * file already open names no path; then it names the Delorun home, or the temporary folder when that disk is out of room
 * and the home's is not, never for a used-up quota, which says nothing about a disk's room; and no folder when the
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
import { NO_ROOM, noRoomReason, outOfRoom, QUOTA_USED, roomOf, type Room } from './write-failure.ts'

/** The `errno` code of a file system mounted read-only. */
const READ_ONLY = 'EROFS'

/**
 * The system calls, as Node names them in an error's `syscall`, that write, create, move or remove a file; `listen` and
 * `bind` create a socket file.
 */
const WRITE_CALLS: ReadonlySet<string> = new Set(['open', 'write', 'writev', 'close', 'fsync', 'fdatasync', 'ftruncate', 'mkdir', 'mkdtemp', 'copyfile', 'rename', 'link', 'symlink', 'unlink', 'rmdir', 'rm', 'chmod', 'fchmod', 'utime', 'futime', 'listen', 'bind'])

/** What to do on a file system mounted read-only, which no change of a folder's permissions makes writable. */
export const READ_ONLY_REMEDY = 'That file system is read-only: remount it read-write, or check the disk for errors, then run the same command again.'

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
        room = roomOf(statfsSync(current))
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
 * @param field - `code`, `syscall`, `path`, or `dest`, the destination of a copy, a link or a rename.
 * @returns the field, or undefined when the error has no such string.
 */
function errorField(error: Error, field: 'code' | 'syscall' | 'path' | 'dest'): string | undefined {
  // Node's own errors carry `dest` too, which `ErrnoException` does not declare.
  const value = (error as NodeJS.ErrnoException & { readonly dest?: unknown })[field]
  return typeof value === 'string' && value !== '' ? value : undefined
}

/**
 * Whether a failure is one this module describes: a write that found no room, a used-up quota, or a read-only file
 * system.
 * @param error - the error.
 * @returns true for `ENOSPC`, `EDQUOT` and `EROFS` from a system call that writes, or from none named.
 */
export function isFileSystemFailure(error: Error): boolean {
  const code = errorField(error, 'code')
  const call = errorField(error, 'syscall')
  return (code === NO_ROOM || code === QUOTA_USED || code === READ_ONLY) && (call === undefined || WRITE_CALLS.has(call))
}

/**
 * @param error - the error.
 * @returns the file it names: the destination of a copy, a link or a rename, otherwise its path.
 */
function namedPath(error: Error): string | undefined {
  return errorField(error, 'dest') ?? errorField(error, 'path')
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

/**
 * @param room - the room left on a disk.
 * @returns whether nothing is left on it: no bytes free, or no file entries where the file system counts them.
 */
function exhausted(room: Room): boolean {
  return room.bytes === 0 || room.files === 0
}

/**
 * Whether a write that names no path is blamed on the temporary folder's disk rather than the home's: only when that
 * disk is out of room and the home's is not, or, when both are, when it alone has nothing left or, failing that, has
 * fewer bytes free.
 * @param home - the room on the home's disk.
 * @param temporary - the room on the temporary folder's disk, another disk.
 * @returns whether the temporary folder is named.
 */
function blamesTemporary(home: Room, temporary: Room): boolean {
  if (!outOfRoom(temporary)) return false
  if (!outOfRoom(home)) return true
  if (exhausted(home) !== exhausted(temporary)) return exhausted(temporary)
  return temporary.bytes < home.bytes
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
 * @param code - its code, `ENOSPC` or `EDQUOT`.
 * @param context - the home the program resolved, when it did.
 * @param read - reads a disk.
 * @returns the write, or undefined when there is no folder to name.
 */
function namedWrite(error: Error, code: string, context: RefusalContext, read: DiskReader): Named | undefined {
  const path = namedPath(error)
  if (path !== undefined) return { path, folder: dirname(path), room: read(dirname(path))?.room }
  const homePath = resolvedHome(context)
  if (homePath === undefined) return undefined
  const home = read(homePath)
  // A used-up quota says nothing about either disk's room, so it never names the temporary folder.
  if (code === NO_ROOM && home?.room !== undefined) {
    const temporary = read(tmpdir())
    if (temporary?.room !== undefined && temporary.device !== home.device && blamesTemporary(home.room, temporary.room)) return { path: 'a file there', folder: tmpdir(), room: temporary.room }
  }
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
    const path = namedPath(error)
    const folder = path === undefined ? resolvedHome(context) : dirname(path)
    return {
      lead: folder === undefined ? 'Delorun stopped because a disk it writes to is read-only.' : `Delorun stopped because it cannot write to ${folder}.`,
      reason: codedReason('NOT_WRITABLE', `the file system is read-only (${error.message})`),
      remedies: [READ_ONLY_REMEDY],
    }
  }
  const write = namedWrite(error, code, context, read)
  if (write === undefined) {
    return { lead: 'Delorun stopped because there is no room left on a disk it writes to.', reason: codedReason('NO_SPACE', error.message), remedies: installRemedies('NO_SPACE') }
  }
  return {
    lead: `Delorun stopped because there is no room left to write to ${write.folder}.`,
    reason: codedReason('NO_SPACE', `${noRoomReason({ path: write.path, folder: write.folder, step: 'the write', source: write.folder }, code, write.room)} (${error.message})`),
    remedies: installRemedies('NO_SPACE'),
  }
}

/** How no room, a used-up quota, or a read-only file system reads: Node's own `Error` by its `errno` code, listed last. */
export const fileSystemDescriber: RefusalDescriber<Error> = refusalDescriber(Error, (error, context) => fileSystemRefusal(error, context), isFileSystemFailure)
