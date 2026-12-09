/**
 * A run's lock: a file that records the process holding it, which another run that finds it refuses while that
 * process runs. The nightly job's phases hold one in their work directories, and every nightly cut, `--reverify` and
 * the nightly publish's timestamp re-signing hold one beside the signer state.
 *
 * The record is created whole ({@link createRecord}: the id is written to a temporary file that is then linked into
 * place), so a lock never exists without the id of its holder. A lock whose process has ended is taken over by one run
 * at a time: the run first creates `<lock>.takeover` exclusively, reads the lock again under it, and removes the lock
 * only when it still names the ended process it found, then creates its own. Every other path refuses rather than
 * guesses: a lock that names no process, one that changed, a takeover another run holds, and a lock another run
 * created meanwhile. No run ever moves or removes a lock whose process runs.
 *
 * @module @delorun/release/local/run-lock
 */
import { rmSync } from 'node:fs'
import { createRecord, processRuns, readRecord, recordedProcess } from '../closure/build-root.ts'

/** What a refusal says about the other run. */
export interface RunLockWords {
  /** Who holds the lock, as the end of "names process N, which runs: …". */
  readonly holds: string
  /** Who took the lock while a stale one was removed, as the end of "…was taken while a stale lock was removed; …". */
  readonly started: string
}

/**
 * Hold a run's lock.
 * @param path - the lock file.
 * @param words - what a refusal says about the other run.
 * @param judged - for specs only: called after a lock is judged stale and before its takeover begins, so a spec can
 *   interleave another run there.
 * @returns the function that gives the lock up.
 * @throws Error when another process that runs holds the lock, when the lock is not a regular file or names no
 *   process, when another run takes a stale lock over at the same time, or when the lock changed during the takeover.
 */
export function holdRunLock(path: string, words: RunLockWords, judged?: () => void): () => void {
  try {
    return created(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  const found = readRecord(path)
  // Released between the create and the read: the lock is free, so try once more; a run that took it meanwhile refuses this one.
  if (found.state === 'absent') return createdOrRefused(path, words)
  if (found.state === 'irregular') throw new Error(`${path} is not a regular file; remove it by hand`)
  const holder = recordedProcess(found.text)
  if (holder === undefined) throw new Error(`${path} names no process, so no run of this tool wrote it whole; remove it by hand once no run holds it`)
  if (processRuns(holder)) throw new Error(`${path} names process ${String(holder)}, which runs: ${words.holds}`)
  judged?.()
  const takeover = `${path}.takeover`
  try {
    createRecord(takeover)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    const other = readRecord(takeover)
    const taker = other.state === 'file' ? recordedProcess(other.text) : undefined
    if (taker !== undefined && processRuns(taker)) throw new Error(`${path} names process ${String(holder)}, which has ended, and process ${String(taker)} is taking it over: ${words.started}`)
    throw new Error(`${takeover} is left from a takeover that did not finish; remove it and ${path} by hand once no run holds them`)
  }
  try {
    // Under the takeover only this run removes the lock, and only the lock it judged: a lock that changed is another run's.
    const again = readRecord(path)
    if (again.state === 'absent') return createdOrRefused(path, words)
    if (again.state !== 'file' || again.text !== found.text) throw new Error(`${path} changed while a stale lock was taken over: ${words.started}`)
    rmSync(path)
    return createdOrRefused(path, words)
  } finally {
    rmSync(takeover, { force: true })
  }
}

/**
 * Create the lock, refusing when another run created it first.
 * @param path - the lock file.
 * @param words - what a refusal says about the other run.
 * @returns the function that gives the lock up.
 * @throws Error when the lock exists.
 */
function createdOrRefused(path: string, words: RunLockWords): () => void {
  try {
    return created(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error(`${path} was taken while a stale lock was removed; ${words.started}`)
    throw error
  }
}

/**
 * Create the lock and return its release, which removes the lock only while it is still this process's record.
 * @param path - the lock file.
 * @returns the function that gives the lock up.
 * @throws Error with the code `EEXIST` when the lock exists.
 */
function created(path: string): () => void {
  createRecord(path)
  const own = `${String(process.pid)}\n`
  return () => {
    const now = readRecord(path)
    if (now.state === 'file' && now.text === own) rmSync(path, { force: true })
  }
}
