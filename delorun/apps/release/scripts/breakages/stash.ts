/**
 * The copies a fault keeps so `undo` restores exactly what `plant` changed: a file's bytes and mode, and the mode of its
 * directory, which a read-only installation sets to 0555.
 *
 * @module breakages/stash
 */
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { BreakageHome } from './home.ts'

/** A file as `plant` found it. */
interface Kept {
  readonly path: string
  /** The bytes, base64; absent when the file did not exist. */
  readonly bytes?: string
  readonly mode?: number
  readonly directoryMode: number
}

function keptFile(home: BreakageHome, fault: string): string {
  return join(home.stash, `${fault}.json`)
}

/**
 * Keep a file before a fault changes it. A second call for the same fault keeps the first copy.
 * @param home - the home.
 * @param fault - the fault's id.
 * @param path - the file.
 */
export function keep(home: BreakageHome, fault: string, path: string): void {
  mkdirSync(home.stash, { recursive: true, mode: 0o700 })
  const record = keptFile(home, fault)
  if (existsSync(record)) return
  const kept: Kept = existsSync(path)
    ? { path, bytes: readFileSync(path).toString('base64'), mode: statSync(path).mode & 0o7777, directoryMode: statSync(dirname(path)).mode & 0o7777 }
    : { path, directoryMode: statSync(dirname(path)).mode & 0o7777 }
  writeFileSync(record, JSON.stringify(kept))
}

/**
 * Write a file a fault changes, making it and its directory writable for the write and restoring their modes after.
 * @param path - the file.
 * @param bytes - the new contents.
 */
export function writeThrough(path: string, bytes: string | Buffer): void {
  const directoryMode = statSync(dirname(path)).mode & 0o7777
  const mode = existsSync(path) ? statSync(path).mode & 0o7777 : 0o644
  chmodSync(dirname(path), directoryMode | 0o200)
  try {
    if (existsSync(path)) chmodSync(path, mode | 0o200)
    writeFileSync(path, bytes)
    chmodSync(path, mode)
  } finally {
    chmodSync(dirname(path), directoryMode)
  }
}

/**
 * Restore the file a fault kept, and forget the copy.
 * @param home - the home.
 * @param fault - the fault's id.
 * @returns whether there was a copy to restore.
 */
export function restore(home: BreakageHome, fault: string): boolean {
  const record = keptFile(home, fault)
  if (!existsSync(record)) return false
  const kept = JSON.parse(readFileSync(record, 'utf8')) as Kept
  chmodSync(dirname(kept.path), kept.directoryMode | 0o200)
  try {
    if (kept.bytes === undefined) rmSync(kept.path, { force: true })
    else {
      if (existsSync(kept.path)) chmodSync(kept.path, 0o600)
      writeFileSync(kept.path, Buffer.from(kept.bytes, 'base64'))
      chmodSync(kept.path, kept.mode ?? 0o644)
    }
  } finally {
    chmodSync(dirname(kept.path), kept.directoryMode)
  }
  rmSync(record)
  return true
}

/**
 * Whether a fault holds a kept copy.
 * @param home - the home.
 * @param fault - the fault's id.
 * @returns true while `undo` has something to restore.
 */
export function kept(home: BreakageHome, fault: string): boolean {
  return existsSync(keptFile(home, fault))
}

/**
 * Keep whole folders of the home before a fault changes them, as `cp -a` copies them. A second call for the same fault
 * keeps the first copies.
 * @param home - the home.
 * @param fault - the fault's id.
 * @param folders - the folders, relative to the Delorun home; one that does not exist is recorded as absent.
 */
export function keepFolders(home: BreakageHome, fault: string, folders: readonly string[]): void {
  const into = join(home.stash, `${fault}.folders`)
  if (existsSync(into)) return
  mkdirSync(into, { recursive: true, mode: 0o700 })
  const absent: string[] = []
  for (const folder of folders) {
    const from = join(home.paths.delorun, folder)
    if (!existsSync(from)) { absent.push(folder); continue }
    mkdirSync(dirname(join(into, folder)), { recursive: true })
    execFileSync('cp', ['-a', from, join(into, folder)])
  }
  writeFileSync(join(into, '.folders.json'), JSON.stringify({ folders, absent }))
}

/**
 * Put back the folders a fault kept: each is removed and copied back, or removed when it was absent.
 * @param home - the home.
 * @param fault - the fault's id.
 * @returns whether there were folders to restore.
 */
export function restoreFolders(home: BreakageHome, fault: string): boolean {
  const from = join(home.stash, `${fault}.folders`)
  if (!existsSync(from)) return false
  const { folders, absent } = JSON.parse(readFileSync(join(from, '.folders.json'), 'utf8')) as { folders: string[], absent: string[] }
  for (const folder of folders) {
    const target = join(home.paths.delorun, folder)
    if (existsSync(target)) {
      // A read-only tree, such as a harness copy, is made writable so it can be removed.
      execFileSync('chmod', ['-R', 'u+w', target])
      rmSync(target, { recursive: true, force: true })
    }
    if (!absent.includes(folder)) execFileSync('cp', ['-a', join(from, folder), target])
  }
  execFileSync('chmod', ['-R', 'u+w', from])
  rmSync(from, { recursive: true, force: true })
  return true
}
