/**
 * The launcher's doctor: the rules `delorun doctor` runs in the launcher, offline and before the launcher writes
 * anything, ahead of the runtime's own checks. Its one rule so far is free space. It reads the room left on the disk
 * that holds the Delorun home and on the disk that holds the temporary folder, and prints one line in the doctor's
 * format: `ok free-space:` when there is room, `warn free-space:` when the home's disk is low or the temporary folder's
 * is out of room, and `fail free-space:` with what to do when the home's disk cannot take the launcher's first write.
 * Only a `fail` stops the doctor; the temporary folder is reported, never a gate, because the launcher writes nothing
 * there.
 *
 * Every read here is a `stat`, `statfs`, `readdir` or `lstat`: the rule writes no file, so it runs on a disk with
 * nothing left. Measuring folders stops at a shared deadline and entry count, and a size cut short reads "at least".
 *
 * @module @delorun/npm-launcher/doctor
 */
import { lstat, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DELORUN_HOME_ENTRIES } from '@delorun/contract-home-layout'
import { diskOf, formatSize, outOfRoom, type Disk, type DiskReader } from '@delorun/install'

/** The command the launcher doctor runs ahead of. */
export const DOCTOR_COMMAND = 'doctor'

/**
 * Below this many free bytes on the home's disk, the doctor stops: the launcher's records, the runtime's checks and its
 * log need a few megabytes, and a disk this full cannot be relied on for them. Between this and
 * {@link OUT_OF_ROOM_BYTES} of `@delorun/install`, the doctor warns and goes on.
 */
export const DOCTOR_STOP_BYTES = 16_000_000

/** How long measuring the kept folders may take in all, in milliseconds. */
export const SIZE_DEADLINE_MS = 2_000

/** How many folder entries measuring the kept folders may read in all. */
export const SIZE_ENTRY_CAP = 200_000

/** What the free-space rule reads; this process's by default. */
export interface FreeSpaceIo {
  /** Reads the disk that holds a path, at the path or its nearest existing folder. */
  readonly diskOf: DiskReader
  /** The temporary folder, as Node resolves it from `TMPDIR`, `TMP` or `TEMP`. */
  readonly tmpdir: () => string
  /** The bytes a folder holds within a budget shared by every folder measured; undefined when it cannot be read. */
  readonly sizeOf: (path: string, budget: SizeBudget) => Promise<FolderSize | undefined>
  /** The clock the budget's deadline reads, in milliseconds. */
  readonly now: () => number
}

/** What measuring folders may spend, shared by every folder one rule measures. */
export interface SizeBudget {
  /** The clock time after which no more entries are read. */
  readonly deadline: number
  /** The entries that may still be read. */
  entries: number
}

/** A folder's size. */
export interface FolderSize {
  /** The bytes counted. */
  readonly bytes: number
  /** Whether every entry was counted; false when the budget ran out first, so the folder holds at least `bytes`. */
  readonly complete: boolean
}

/** The free-space rule's answer. */
export interface FreeSpaceResult {
  /** `pass` when there is room, `warn` when the doctor goes on with a warning, `fail` when it stops. */
  readonly status: 'pass' | 'warn' | 'fail'
  /** The lines to print, each ending with a newline: the rule's line, then for a `fail` what to do and the count. */
  readonly text: string
}

/** One folder of the home that Delorun keeps and can grow large, with what it holds. */
interface KeptFolder {
  /** The entry's name under the home. */
  readonly name: string
  /** What it holds, for the line. */
  readonly holds: string
}

/**
 * The home's folders that can grow large, in the words the rule uses. The others (the trust records, secrets, status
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

/** How many kept folders the rule names at most. */
const NAMED_FOLDERS = 5

/**
 * The characters a terminal or a bidirectional layout acts on, and the ones that show nothing: the set
 * `@delorun/cli`'s `terminal-text` escapes, which the launcher does not depend on.
 */
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060\u2066-\u2069\ufeff]/gu

/**
 * Escape every character a terminal acts on, so a path from the environment cannot move the cursor or start a line.
 * @param text - the text.
 * @returns it with each such character written as `\uXXXX`.
 */
export function printable(text: string): string {
  return text.replace(UNSAFE, character => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`)
}

/**
 * The bytes a folder holds: the sizes of its files, counted with `lstat` so a link is never followed, until the budget's
 * deadline passes or its entries run out.
 * @param path - the folder.
 * @param budget - the deadline and entries left, shared with the other folders measured; spent as entries are read.
 * @param now - the clock the deadline reads.
 * @returns the bytes and whether every entry was counted, or undefined when the folder does not exist or cannot be read.
 */
export async function folderSize(path: string, budget: SizeBudget, now: () => number = Date.now): Promise<FolderSize | undefined> {
  try {
    if (!(await lstat(path)).isDirectory()) return undefined
  } catch {
    return undefined
  }
  let bytes = 0
  const pending = [path]
  const spent = (): boolean => budget.entries <= 0 || now() >= budget.deadline
  while (pending.length > 0) {
    if (spent()) return { bytes, complete: false }
    const folder = pending.pop()!
    let entries
    try {
      entries = await readdir(folder, { withFileTypes: true })
    } catch {
      // A folder this user may not read counts as empty, so the figure is a floor.
      continue
    }
    for (const entry of entries) {
      if (spent()) return { bytes, complete: false }
      budget.entries--
      const child = join(folder, entry.name)
      if (entry.isDirectory()) pending.push(child)
      else if (entry.isFile()) {
        try {
          bytes += (await lstat(child)).size
        } catch {
          // Removed while it was counted.
        }
      }
    }
  }
  return { bytes, complete: true }
}

/** The process's own disks, temporary folder, folder sizes and clock. */
export const FREE_SPACE_IO: FreeSpaceIo = { diskOf, tmpdir, sizeOf: (path, budget) => folderSize(path, budget), now: Date.now }

/**
 * A size for a line; `formatSize` rounds up to 1 kB, which would misstate a disk with nothing left.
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
 * The kept folders of the home worth naming, largest first, measured within one shared budget.
 * @param home - the Delorun home.
 * @param io - how a folder is measured and the clock.
 * @returns the folders' descriptions, such as `/home/a/.delorun/runtimes, 1.2 GB (installed releases)`.
 */
async function keptFolders(home: string, io: FreeSpaceIo): Promise<string[]> {
  const budget: SizeBudget = { deadline: io.now() + SIZE_DEADLINE_MS, entries: SIZE_ENTRY_CAP }
  const measured = await Promise.all(KEPT_FOLDERS.map(async folder => ({ folder, size: await io.sizeOf(join(home, folder.name), budget) })))
  return measured
    .filter((entry): entry is { folder: KeptFolder, size: FolderSize } => entry.size !== undefined && entry.size.bytes >= NAMED_FOLDER_BYTES)
    .sort((a, b) => b.size.bytes - a.size.bytes)
    .slice(0, NAMED_FOLDERS)
    .map(({ folder, size }) => `${printable(join(home, folder.name))}, ${size.complete ? '' : 'at least '}${sizeText(size.bytes)} (${folder.holds})`)
}

/**
 * Whether a disk cannot take the launcher's first write: no free bytes, no free file entries where the file system
 * counts them, or fewer than {@link DOCTOR_STOP_BYTES}.
 * @param disk - the disk; its room is known.
 * @returns true when the doctor stops.
 */
function cannotWrite(disk: Disk): boolean {
  const room = disk.room!
  return room.bytes < DOCTOR_STOP_BYTES || room.files === 0
}

/**
 * The free-space rule: the room left on the disk that holds the Delorun home and on the one that holds the temporary
 * folder, read before anything is written.
 * @param home - the resolved Delorun home; it need not exist yet.
 * @param io - how disks, the temporary folder, folders and the clock are read; this process's by default.
 * @returns the rule's status and the lines to print.
 */
export async function freeSpaceRule(home: string, io: FreeSpaceIo = FREE_SPACE_IO): Promise<FreeSpaceResult> {
  const shownHome = printable(home)
  const homeDisk = io.diskOf(home)
  const temporary = printable(io.tmpdir())
  const tempDisk = io.diskOf(io.tmpdir())
  // One disk that holds both is named once, as the home's.
  const separateTemp = tempDisk?.room !== undefined && tempDisk.device !== homeDisk?.device ? tempDisk : undefined
  const tempLow = separateTemp !== undefined && outOfRoom(separateTemp.room!)
  const tempNote = tempLow
    ? `; the disk that holds the temporary folder ${temporary} has ${roomText(separateTemp)}: free space there, or set TMPDIR to a folder on a disk with room`
    : separateTemp === undefined ? '' : `, and the one that holds the temporary folder has ${roomText(separateTemp)}`
  if (homeDisk?.room === undefined) {
    return { status: 'warn', text: `! free-space: the file system that holds ${shownHome} did not say how much room is left${tempNote}\n` }
  }
  if (cannotWrite(homeDisk)) {
    const kept = await keptFolders(home, io)
    const lines = [
      `✗ free-space: the disk that holds ${shownHome} has ${roomText(homeDisk)}, too little for Delorun to write its records, so the doctor stopped before writing anything${tempNote}`,
      'What you can do:',
      ...kept.length === 0 ? [] : [`  Of what Delorun keeps on that disk, these folders hold the most: ${kept.join('; ')}. Deleting one by hand loses what it holds; most of the room may be other files on that disk.`],
      '  Free space on the disk that holds the Delorun home, or have this user\'s disk quota raised, then run delorun doctor again.',
      '0 passed · 0 warnings · 1 failed',
    ]
    return { status: 'fail', text: `${lines.join('\n')}\n` }
  }
  if (outOfRoom(homeDisk.room)) {
    return { status: 'warn', text: `! free-space: the disk that holds ${shownHome} has ${roomText(homeDisk)}; chats, logs and updates need room there${tempNote}\n` }
  }
  return { status: tempLow ? 'warn' : 'pass', text: `${tempLow ? '!' : '✓'} free-space: the disk that holds ${shownHome} has ${roomText(homeDisk)}${tempNote}\n` }
}
