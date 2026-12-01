/**
 * The record that a start's Host is loading, `run/<profile>/changes-booting.json` (contracts C1 and C21, "When a start
 * fails"). A process that ends while its Host loads, as one a plugin ends by calling `process.exit` when it is imported,
 * runs none of its own failure paths, so its start is judged from outside it, from this record ([retry](./retry.ts)).
 *
 * - A fresh first start writes it, with its process id, its parent's and the time, just before its Host loads, and
 *   removes it once the start has judged its boot itself: the Host booted and its rows were checked, or the start's own
 *   failure path ran.
 * - The process's `exit` listener adds the exit code, synchronously, while the record still names the process, unless
 *   Delorun ended the process itself: its own stop, a termination signal it answers, or a hand-over. A process ended by
 *   a signal its handlers do not catch, or by a lost machine, runs no listener and adds none.
 * - A record with a code is a start that ended while its Host loaded. One without a code names a process that may still
 *   be loading, or one that was killed; neither is judged, and the next boot writes over it.
 *
 * The record is a protected file: written at mode 0600 by an atomic rename, and refused on read when another user could
 * read it or when it is not this record. Any process of this user can still write it, a plugin's included, so a start
 * judges it only when it is bound to the start it names ([retry](./retry.ts)).
 *
 * @module @delorun/cli/changes/boot-marker
 */
import { randomBytes } from 'node:crypto'
import { closeSync, constants, fstatSync, mkdirSync, openSync, readSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { PRIVATE_DIR_MODE, PROTECTED_FILE_MODE } from '@delorun/contract-home-layout'
import { readProtectedFile, runDirectory, writeProtectedFile } from '@delorun/home'

/** The record's file name under `run/<profile>/`. */
export const BOOT_MARKER_FILE = 'changes-booting.json'

/** Schema tag of {@link BootMarker}. */
export const BOOT_MARKER_SCHEMA = 'delorun.changes-booting/1'

/** The file `run/<profile>/changes-booting.json`. */
export interface BootMarker {
  readonly schema: typeof BOOT_MARKER_SCHEMA
  /** The process whose Host loads. */
  readonly pid: number
  /** Its parent process: `delorun start` in the background, or the signed installation that handed off to it. */
  readonly parent: number
  /** When it began to load, ISO 8601. */
  readonly at: string
  /** The code the process exited with while its Host loaded; absent while it loads, or when nothing recorded its end. */
  readonly exit?: number
}

/** The largest record a read accepts. */
const MAX_BYTES = 4096

/**
 * Where the record of a profile's loading Host lives: `run/<profile>/changes-booting.json`.
 * @param home - the Delorun home.
 * @param profile - the profile's name.
 * @returns the record's path.
 */
export function bootMarkerPath(home: string, profile: string): string {
  return join(runDirectory(home, profile), BOOT_MARKER_FILE)
}

/**
 * @param marker - the record.
 * @returns its text.
 */
function text(marker: BootMarker): string {
  return `${JSON.stringify(marker, null, 2)}\n`
}

/**
 * Write the record that this process's Host is loading. Creates `run/<profile>/` at mode 0700 when it is missing.
 * @param home - the Delorun home.
 * @param profile - the profile's name.
 * @param process - this process's id and its parent's.
 * @param at - when the Host begins to load.
 */
export async function writeBootMarker(home: string, profile: string, process: Pick<BootMarker, 'pid' | 'parent'>, at: Date): Promise<void> {
  await mkdir(runDirectory(home, profile), { recursive: true, mode: PRIVATE_DIR_MODE })
  await writeProtectedFile(bootMarkerPath(home, profile), text({ schema: BOOT_MARKER_SCHEMA, pid: process.pid, parent: process.parent, at: at.toISOString() }))
}

/**
 * Read the record synchronously, as the exit listener must: without following a link, without waiting on a FIFO, and
 * only a regular file of at most {@link MAX_BYTES}.
 * @param path - the record's path.
 * @returns its text, or undefined when the path holds anything else.
 */
function readRecordSync(path: string): string | undefined {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const stats = fstatSync(fd)
    if (!stats.isFile() || stats.size > MAX_BYTES) return undefined
    const buffer = Buffer.alloc(stats.size)
    return buffer.subarray(0, readSync(fd, buffer, 0, stats.size, 0)).toString('utf8')
  } finally {
    closeSync(fd)
  }
}

/**
 * Add a process's exit code to the record while it names that process and holds no code. Synchronous, for the process's
 * `exit` listener, and it never throws: a record it cannot read or write is left as it is, and its start is not judged.
 * @param home - the Delorun home.
 * @param profile - the profile's name.
 * @param pid - the exiting process's id.
 * @param code - its exit code.
 */
export function recordBootExit(home: string, profile: string, pid: number, code: number): void {
  const path = bootMarkerPath(home, profile)
  const temporary = `${path}.${randomBytes(6).toString('hex')}.tmp`
  try {
    const raw = readRecordSync(path)
    const marker = raw === undefined ? undefined : parseMarker(raw)
    if (marker === undefined || marker.pid !== pid || marker.exit !== undefined) return
    mkdirSync(runDirectory(home, profile), { recursive: true, mode: PRIVATE_DIR_MODE })
    writeFileSync(temporary, text({ ...marker, exit: code }), { flag: 'wx', mode: PROTECTED_FILE_MODE })
    renameSync(temporary, path)
  } catch (_unrecorded) {
    // The process is ending: a record it cannot read or write stays without a code, so no start blames a change for it.
    rmSync(temporary, { force: true })
  }
}

/**
 * Remove the record, when there is one.
 * @param home - the Delorun home.
 * @param profile - the profile's name.
 */
export async function removeBootMarker(home: string, profile: string): Promise<void> {
  await rm(bootMarkerPath(home, profile), { force: true })
}

/**
 * @param value - a parsed field.
 * @returns whether it is a process id.
 */
function isProcessId(value: unknown): boolean {
  return Number.isSafeInteger(value) && (value as number) > 0
}

/**
 * @param value - the record's text.
 * @returns the record, or undefined when the text is not one: exactly its fields, each of its type.
 */
function parseMarker(value: string): BootMarker | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(value)
  } catch (_notJson) {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
  const fields = parsed as Readonly<Record<string, unknown>>
  const keys = Object.keys(fields).sort().join(',')
  if (keys !== 'at,parent,pid,schema' && keys !== 'at,exit,parent,pid,schema') return undefined
  if (fields.schema !== BOOT_MARKER_SCHEMA || !isProcessId(fields.pid) || !isProcessId(fields.parent)) return undefined
  if (typeof fields.at !== 'string' || Number.isNaN(Date.parse(fields.at))) return undefined
  if (fields.exit !== undefined && !Number.isSafeInteger(fields.exit)) return undefined
  return parsed as BootMarker
}

/**
 * Read the record.
 * @param home - the Delorun home.
 * @param profile - the profile's name.
 * @returns the record, or undefined when there is none.
 * @throws {Error} when the file cannot be read, has a mode others can read, or is not this record.
 */
export async function readBootMarker(home: string, profile: string): Promise<BootMarker | undefined> {
  const path = bootMarkerPath(home, profile)
  let raw: string
  try {
    raw = (await readProtectedFile(path, MAX_BYTES)).toString('utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw new Error(`${path} cannot be read: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
  }
  const marker = parseMarker(raw)
  if (marker === undefined) throw new Error(`${path} is not a ${BOOT_MARKER_SCHEMA} record Delorun wrote`)
  return marker
}
