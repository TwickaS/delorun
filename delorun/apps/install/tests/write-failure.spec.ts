/**
 * The refusal for a write the install path could not make (`src/write-failure.ts`): each `errno` code reads as the
 * disk's or the folder's failure it is, never as the network's, and a cleanup that fails afterwards never replaces it.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { InstallError } from '../src/errors.ts'
import { afterFailedCleanup, removeAfterFailure, writeFailure, type FailedWrite } from '../src/write-failure.ts'

let folders: string[] = []

afterEach(async () => {
  await Promise.all(folders.map(folder => rm(folder, { recursive: true, force: true })))
  folders = []
})

/**
 * A write into a new folder of this machine's temporary disk.
 * @param needs - the bytes the step needs.
 * @returns the write.
 */
async function writeInto(needs?: number): Promise<FailedWrite> {
  const folder = await mkdtemp(join(tmpdir(), 'delorun-install-write-failure-'))
  folders.push(folder)
  return { path: join(folder, 'file'), folder, step: 'the download', ...needs === undefined ? {} : { needs }, source: 'https://releases.example/archive.tar.gz' }
}

/**
 * A file-system error with an `errno` code.
 * @param code - the code.
 * @returns the error.
 */
function failure(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: what the file system said`), { code })
}

describe('a write that failed', () => {
  it('reads a disk with no room as NO_SPACE, naming the folder, the need and the room left', async () => {
    const write = await writeInto(Number.MAX_SAFE_INTEGER)
    const error = await writeFailure(write, failure('ENOSPC'))
    expect(error.code).toBe('NO_SPACE')
    expect(error.source).toBe(write.folder)
    expect(error.detail).toMatch(new RegExp(`^the disk that holds ${write.folder} is full: the download needs .+ there, and .+ was free when ${write.path} could not be written \\(ENOSPC: what the file system said\\)$`, 'u'))
  })

  it('does not offer the free space as the cause when the disk reports more than the step needs', async () => {
    const write = await writeInto(1)
    const error = await writeFailure(write, failure('ENOSPC'))
    expect(error.code).toBe('NO_SPACE')
    expect(error.detail).toContain('a quota or another limit of the file system is used up')
  })

  it('reads a used-up quota as NO_SPACE in the words of a quota, not of a full disk', async () => {
    const write = await writeInto(4_096)
    const error = await writeFailure(write, failure('EDQUOT'))
    expect(error.code).toBe('NO_SPACE')
    expect(error.detail).toMatch(/^this user's disk quota for .+ is used up: the download needs 4 kB there, and the quota refused .+ \(EDQUOT: what the file system said\)$/u)
    expect(error.detail).not.toContain('is full')
  })

  it('names no need when the step does not know it', async () => {
    const write = await writeInto()
    const error = await writeFailure(write, failure('ENOSPC'))
    expect(error.code).toBe('NO_SPACE')
    expect(error.detail).not.toContain('needs')
  })

  it.each(['EACCES', 'EPERM', 'EROFS'])('reads %s as NOT_WRITABLE, naming the folder', async (code) => {
    const write = await writeInto(1)
    const error = await writeFailure(write, failure(code))
    expect(error.code).toBe('NOT_WRITABLE')
    expect(error.source).toBe(write.folder)
    expect(error.detail).toBe(`${write.path} cannot be written: this user may not write to ${write.folder}, or its file system is read-only (${code}: what the file system said)`)
  })

  it.each(['EIO', 'EFBIG', 'EBUSY', undefined])('keeps any other failure (%s) as DOWNLOAD_FAILED, naming the source', async (code) => {
    const write = await writeInto(1)
    const error = await writeFailure(write, code === undefined ? new Error('no code') : failure(code))
    expect(error.code).toBe('DOWNLOAD_FAILED')
    expect(error.source).toBe(write.source)
  })

  it('passes a refusal it is handed through unchanged', async () => {
    const refused = new InstallError('DOWNLOAD_FAILED', 'https://releases.example/archive.tar.gz', 'the file passed its limit of 10 bytes', { oversize: true })
    expect(await writeFailure(await writeInto(1), refused)).toBe(refused)
  })
})

describe('a cleanup after a refusal', () => {
  it('keeps the refusal\'s code and source when the cleanup fails too, and says what was left', () => {
    const refused = new InstallError('NOT_WRITABLE', '/home/.delorun/staging/0123456789abcdef', 'the folder is read-only')
    const kept = afterFailedCleanup(refused, '/home/.delorun/staging/.download-x', failure('EROFS'))
    expect(kept).toBeInstanceOf(InstallError)
    expect(kept).toMatchObject({ code: 'NOT_WRITABLE', source: refused.source, detail: 'the folder is read-only; /home/.delorun/staging/.download-x could not be removed either: EROFS: what the file system said' })
  })

  it('returns any other failure unchanged', () => {
    const raw = failure('EIO')
    expect(afterFailedCleanup(raw, '/somewhere', failure('EROFS'))).toBe(raw)
  })

  it('returns the same refusal when the cleanup succeeds', async () => {
    const refused = new InstallError('NO_SPACE', '/folder', 'full')
    expect(await removeAfterFailure(refused, '/folder', () => Promise.resolve())).toBe(refused)
  })
})
