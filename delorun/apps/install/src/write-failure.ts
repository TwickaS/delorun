/**
 * The refusal for a file the install path could not write, by what the file system answered: no room left
 * (`ENOSPC`) or this user's quota used up (`EDQUOT`) is `NO_SPACE`, naming the folder, the space the step needs and
 * the space that was free; a folder this user may not write (`EACCES`, `EPERM`, `EROFS`) is `NOT_WRITABLE`; any other
 * failure stays `DOWNLOAD_FAILED`. Neither of the first two is the network's, so neither names the connection. A
 * cleanup that fails after a refusal never replaces it: the refusal keeps its code and says what was left.
 *
 * @module @delorun/install/write-failure
 */
import { statfs } from 'node:fs/promises'
import { InstallError, messageOf } from './errors.ts'
import { formatSize } from './transfer.ts'

/** The `errno` code of a file system with no room left. */
export const NO_ROOM = 'ENOSPC'

/** The `errno` code of a user whose disk quota is used up. */
export const QUOTA_USED = 'EDQUOT'

/** The `errno` codes of a folder this user may not write, or a file system mounted read-only. */
const NOT_WRITABLE_ERRORS: ReadonlySet<string> = new Set(['EACCES', 'EPERM', 'EROFS'])

/** The write that failed. */
export interface FailedWrite {
  /** The file or folder being written. */
  readonly path: string
  /** The folder the step writes into, which the refusal names and where free space is measured. */
  readonly folder: string
  /** What the step writes there, for the refusal: `the download` or `unpacking the runtime`. */
  readonly step: string
  /** The bytes the step needs free in that folder, when they are known before the step writes. */
  readonly needs?: number
  /** The URL or path a failure other than the disk's concerns, as `DOWNLOAD_FAILED` names it. */
  readonly source: string
}

/** What the file system says about the room left on a folder's disk. */
export interface Room {
  /** The bytes free to this user. */
  readonly bytes: number
  /** The file entries (inodes) free. */
  readonly files: number
}

/**
 * The room left on the file system that holds a folder.
 * @param folder - the folder.
 * @returns the room, or undefined when the file system does not say.
 */
async function roomOn(folder: string): Promise<Room | undefined> {
  try {
    const stats = await statfs(folder)
    return { bytes: stats.bavail * stats.bsize, files: stats.ffree }
  } catch {
    return undefined
  }
}

/**
 * A size for the refusal; `formatSize` rounds up to 1 kB, which would misstate a disk with nothing left.
 * @param bytes - the bytes.
 * @returns the size.
 */
function sizeText(bytes: number): string {
  return bytes < 1000 ? 'less than 1 kB' : formatSize(bytes)
}

/**
 * Below this many free bytes a disk counts as out of room for a write whose size is unknown. The writes no step
 * measures are records and logs of a few kilobytes, so a disk with this much free that refused one as full did so for
 * another limit.
 */
export const OUT_OF_ROOM_BYTES = 100_000_000

/**
 * @param room - the room left on a disk.
 * @returns whether it is out of room for a write whose size is unknown: no free file entries, or fewer free bytes than
 *   {@link OUT_OF_ROOM_BYTES}.
 */
export function outOfRoom(room: Room): boolean {
  return room.files === 0 || room.bytes < OUT_OF_ROOM_BYTES
}

/**
 * Why a write found no room, from the `errno` code and the room left.
 * @param write - the write.
 * @param code - `ENOSPC` or `EDQUOT`.
 * @param room - the room left, when the file system says.
 * @returns the sentence that opens the detail.
 */
export function noRoomReason(write: FailedWrite, code: string, room: Room | undefined): string {
  const needs = write.needs === undefined ? '' : `${write.step} needs ${sizeText(write.needs)} there, and `
  if (code === QUOTA_USED) return `this user's disk quota for ${write.folder} is used up: ${needs}the quota refused ${write.path}`
  if (room === undefined) return `the disk that holds ${write.folder} is full: ${needs}the file system did not say how much was free when ${write.path} could not be written`
  if (room.files === 0) return `the disk that holds ${write.folder} has no free file entries left, though ${sizeText(room.bytes)} is free: ${write.path} could not be created`
  // A disk that reports more free bytes than the step needs, or room left when the step's size is unknown, refused for
  // another limit, such as a quota the file system enforces as ENOSPC, so the figure is not offered as the cause.
  if (write.needs !== undefined && room.bytes >= write.needs) return `the disk that holds ${write.folder} refused ${write.path} as full, though ${sizeText(room.bytes)} is free and ${write.step} needs ${sizeText(write.needs)}: a quota or another limit of the file system is used up`
  if (write.needs === undefined && !outOfRoom(room)) return `the disk that holds ${write.folder} refused ${write.path} as full, though ${sizeText(room.bytes)} is free: a quota or another limit of the file system is used up`
  return `the disk that holds ${write.folder} is full: ${needs}${sizeText(room.bytes)} was free when ${write.path} could not be written`
}

/**
 * The typed refusal for a write that failed.
 * @param write - the file, its folder, the step, what the step needs and the source a network failure names.
 * @param error - what the write raised.
 * @returns `NO_SPACE`, `NOT_WRITABLE` or `DOWNLOAD_FAILED`; the error itself when it is already an {@link InstallError}.
 */
export async function writeFailure(write: FailedWrite, error: unknown): Promise<InstallError> {
  if (error instanceof InstallError) return error
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  if (code === NO_ROOM || code === QUOTA_USED) {
    const room = code === NO_ROOM ? await roomOn(write.folder) : undefined
    return new InstallError('NO_SPACE', write.folder, `${noRoomReason(write, code, room)} (${messageOf(error)})`, { cause: error })
  }
  if (code !== undefined && NOT_WRITABLE_ERRORS.has(code)) {
    return new InstallError('NOT_WRITABLE', write.folder, `${write.path} cannot be written: this user may not write to ${write.folder}, or its file system is read-only (${messageOf(error)})`, { cause: error })
  }
  return new InstallError('DOWNLOAD_FAILED', write.source, `${write.path} cannot be written: ${messageOf(error)}`, { cause: error })
}

/**
 * The failure to report when a cleanup after it failed too: the first failure always, with what was left behind added
 * to an {@link InstallError}'s detail, so a cleanup's own error never replaces a typed refusal.
 * @param error - the failure that started the cleanup.
 * @param path - what the cleanup removes.
 * @param cleanup - what the cleanup raised.
 * @returns the failure to throw.
 */
export function afterFailedCleanup(error: unknown, path: string, cleanup: unknown): unknown {
  if (!(error instanceof InstallError)) return error
  return new InstallError(error.code, error.source, `${error.detail}; ${path} could not be removed either: ${messageOf(cleanup)}`, {
    cause: error.cause,
    ...error.status === undefined ? {} : { status: error.status },
    oversize: error.oversize,
  })
}

/**
 * Remove what a failed step wrote, keeping the failure that started it.
 * @param error - the failure.
 * @param path - what to remove.
 * @param remove - the removal.
 * @returns the failure to throw: the same one, or with what was left added (see {@link afterFailedCleanup}).
 */
export async function removeAfterFailure(error: unknown, path: string, remove: () => Promise<void>): Promise<unknown> {
  try {
    await remove()
    return error
  } catch (cleanup) {
    return afterFailedCleanup(error, path, cleanup)
  }
}
