/**
 * A run's lock: a file that records the process holding it, created whole, which another run that finds it refuses
 * while that process runs. A lock whose process has ended is removed and taken again once. The nightly job's phases
 * hold one in their work directories, and every nightly cut, `--reverify` and the nightly publish's timestamp
 * re-signing hold one beside the signer state.
 *
 * @module @delorun/release/local/run-lock
 */
import { rmSync } from 'node:fs'
import { createRecord, processRuns, readRecord, recordedProcess } from '../closure/build-root.ts'

/** What a refusal says about the other run. */
export interface RunLockWords {
  /** Who holds the lock, as the end of "names process N, which runs: …". */
  readonly holds: string
  /** Who took the lock while a stale one was removed, as the end of "…was taken again while a stale lock was removed; …". */
  readonly started: string
}

/**
 * Hold a run's lock.
 * @param path - the lock file.
 * @param words - what a refusal says about the other run.
 * @returns the function that gives the lock up.
 * @throws Error when another process that runs holds the lock, or the lock is not a regular file.
 */
export function holdRunLock(path: string, words: RunLockWords): () => void {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      createRecord(path)
      return () => { rmSync(path, { force: true }) }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
    const found = readRecord(path)
    if (found.state === 'irregular') throw new Error(`${path} is not a regular file; remove it by hand`)
    const holder = found.state === 'file' ? recordedProcess(found.text) : undefined
    if (holder !== undefined && processRuns(holder)) throw new Error(`${path} names process ${String(holder)}, which runs: ${words.holds}`)
    rmSync(path, { force: true })
  }
  throw new Error(`${path} was taken again while a stale lock was removed; ${words.started}`)
}
