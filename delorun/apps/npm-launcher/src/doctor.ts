/**
 * The launcher's doctor: the rules `delorun doctor` runs in the launcher, offline and before the launcher writes
 * anything, ahead of the runtime's own checks. Its one rule so far is free space: it reads the room left on the disk
 * that holds the Delorun home and on the disk that holds the temporary folder, and when either is out of room it stops
 * the doctor with a refusal that names the full disk, what is free there, what Delorun keeps there and what to do. A
 * disk with room, or one whose file system does not say, lets the doctor go on to the runtime as before.
 *
 * Every read here is a `stat`, `statfs` or `readdir`: the rule writes no file, so it runs on a disk with nothing left.
 *
 * @module @delorun/npm-launcher/doctor
 */
import { lstat, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DELORUN_HOME_ENTRIES } from '@delorun/contract-home-layout'
import { codedReason, type Refusal } from '@delorun/home'
import { diskOf, formatSize, outOfRoom, type Disk, type DiskReader } from '@delorun/install'

/** The command the launcher doctor runs ahead of. */
export const DOCTOR_COMMAND = 'doctor'

/** What the free-space rule reads; this process's by default. */
export interface FreeSpaceIo {
  /** Reads the disk that holds a path, at the path or its nearest existing folder. */
  readonly diskOf: DiskReader
  /** The temporary folder, as Node resolves it from `TMPDIR`, `TMP` or `TEMP`. */
  readonly tmpdir: () => string
  /** The bytes a folder holds, counted without following links; undefined when it cannot be read. */
  readonly sizeOf: (path: string) => Promise<number | undefined>
}

/** One folder of the home that Delorun keeps and can grow large, with what it holds. */
interface KeptFolder {
  /** The entry's name under the home. */
  readonly name: string
  /** What it holds, for the refusal. */
  readonly holds: string
}

/**
 * The home's folders that can grow large, in the words the refusal uses. The others (the trust records, secrets, status
 * and run records) hold a few kilobytes each.
 */
const KEPT_FOLDERS: readonly KeptFolder[] = [
  { name: DELORUN_HOME_ENTRIES.runtimes, holds: 'installed releases' },
  { name: DELORUN_HOME_ENTRIES.staging, holds: 'release installs that did not finish' },
  { name: DELORUN_HOME_ENTRIES.packs, holds: 'plugin packs of each release' },
  { name: DELORUN_HOME_ENTRIES.dataCopies, holds: 'the copy of chat data an update took' },
  { name: DELORUN_HOME_ENTRIES.dataSetAside, holds: 'chat data a rollback set aside' },
  { name: DELORUN_HOME_ENTRIES.trash, holds: 'deleted chats and workspaces, until their retention ends' },
  { name: DELORUN_HOME_ENTRIES.archive, holds: 'workspace archive imports' },
  { name: 'logs', holds: 'the home process\'s logs' },
]

/** Below this, a kept folder is not worth naming. */
const NAMED_FOLDER_BYTES = 1_000_000

/** How many kept folders the refusal names at most. */
const NAMED_FOLDERS = 5

/**
 * The bytes a folder holds: the sizes of its files, counted with `lstat` so a link is never followed.
 * @param path - the folder.
 * @returns the bytes, or undefined when the folder does not exist or cannot be read.
 */
export async function folderSize(path: string): Promise<number | undefined> {
  let total = 0
  const pending = [path]
  try {
    if (!(await lstat(path)).isDirectory()) return undefined
  } catch {
    return undefined
  }
  while (pending.length > 0) {
    const folder = pending.pop()!
    let entries
    try {
      entries = await readdir(folder, { withFileTypes: true })
    } catch {
      // A folder this user may not read is counted as empty: the figure is a floor, and the refusal says "at least".
      continue
    }
    for (const entry of entries) {
      const child = join(folder, entry.name)
      if (entry.isDirectory()) pending.push(child)
      else if (entry.isFile()) {
        try {
          total += (await lstat(child)).size
        } catch {
          // Removed while it was counted.
        }
      }
    }
  }
  return total
}

/** The process's own disks, temporary folder and folder sizes. */
export const FREE_SPACE_IO: FreeSpaceIo = { diskOf, tmpdir, sizeOf: folderSize }

/**
 * A size for the refusal; `formatSize` rounds up to 1 kB, which would misstate a disk with nothing left.
 * @param bytes - the bytes.
 * @returns the size.
 */
function sizeText(bytes: number): string {
  return bytes < 1000 ? 'less than 1 kB' : formatSize(bytes)
}

/**
 * What is left on a disk, in words.
 * @param disk - the disk; its room is known.
 * @returns `120 kB free` or `2.1 GB free but no free file entries`.
 */
function roomText(disk: Disk): string {
  const room = disk.room!
  return room.files === 0 ? `${sizeText(room.bytes)} free but no free file entries` : `${sizeText(room.bytes)} free`
}

/**
 * The kept folders of the home worth naming, largest first.
 * @param home - the Delorun home.
 * @param io - how a folder is measured.
 * @returns the folders' lines, such as `runtimes, 1.2 GB (installed releases)`.
 */
async function keptLines(home: string, io: FreeSpaceIo): Promise<string[]> {
  const measured = await Promise.all(KEPT_FOLDERS.map(async folder => ({ folder, bytes: await io.sizeOf(join(home, folder.name)) })))
  return measured
    .filter((entry): entry is { folder: KeptFolder, bytes: number } => entry.bytes !== undefined && entry.bytes >= NAMED_FOLDER_BYTES)
    .sort((a, b) => b.bytes - a.bytes)
    .slice(0, NAMED_FOLDERS)
    .map(({ folder, bytes }) => `${join(home, folder.name)}, ${sizeText(bytes)} (${folder.holds})`)
}

/**
 * The free-space rule: the room left on the disk that holds the Delorun home and on the one that holds the temporary
 * folder, read before anything is written.
 * @param home - the resolved Delorun home; it need not exist yet.
 * @param io - how disks, the temporary folder and folders are read; this process's by default.
 * @returns undefined while both disks have room or do not say; otherwise the refusal that stops the doctor.
 */
export async function freeSpaceRefusal(home: string, io: FreeSpaceIo = FREE_SPACE_IO): Promise<Refusal | undefined> {
  const homeDisk = io.diskOf(home)
  const temporary = io.tmpdir()
  const tempDisk = io.diskOf(temporary)
  const homeFull = homeDisk?.room !== undefined && outOfRoom(homeDisk.room)
  // One disk that holds both is named once, as the home's.
  const tempFull = tempDisk?.room !== undefined && outOfRoom(tempDisk.room) && tempDisk.device !== homeDisk?.device
  if (!homeFull && !tempFull) return undefined
  const reasons: string[] = []
  const remedies: string[] = []
  if (homeFull) {
    reasons.push(`the disk that holds ${home} has ${roomText(homeDisk)}, and Delorun writes its records there before any check runs`)
    const kept = await keptLines(home, io)
    if (kept.length > 0) remedies.push(`Of what Delorun keeps on that disk, these folders hold the most: ${kept.join('; ')}. Deleting one by hand loses what it holds; most of the room may be other files on that disk.`)
    remedies.push('Free space on the disk that holds the Delorun home, or have this user\'s disk quota raised, then run delorun doctor again.')
  }
  if (tempFull) {
    reasons.push(`the disk that holds the temporary folder ${temporary} has ${roomText(tempDisk)}`)
    remedies.push(`Free space on the disk that holds ${temporary}, or set TMPDIR to a folder on a disk with room, then run delorun doctor again.`)
  }
  const where = homeFull && tempFull ? 'the disks that hold the Delorun home and the temporary folder' : homeFull ? 'the disk that holds the Delorun home' : 'the disk that holds the temporary folder'
  return {
    lead: `delorun doctor stopped before writing anything: there is no room left on ${where}.`,
    reason: codedReason('NO_SPACE', `${reasons.join('; ')}.`),
    remedies,
  }
}
