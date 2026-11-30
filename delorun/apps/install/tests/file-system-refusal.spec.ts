/**
 * A failure the file system raised, as the launcher and `delorun` print it: a write that found no room or a used-up
 * quota is `NO_SPACE`, with the install refusal's reasons and remedies, and a read-only file system `NOT_WRITABLE`, with
 * a remedy of its own. The folder named is the destination's or the path's that the error names, or for a write that
 * names no path the home, or the temporary folder when that disk is out of room and the home's is not.
 */
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { describeFailure } from '@delorun/home'
import { diskOf, fileSystemDescriber, fileSystemRefusal, isFileSystemFailure, READ_ONLY_REMEDY, type Disk } from '../src/file-system-refusal.ts'
import { installRemedies } from '../src/refusal.ts'

/**
 * An error shaped as Node's file-system errors are.
 * @param code - the `errno` code.
 * @param message - the message, which Node starts with the code.
 * @param path - the path, when the call named one.
 * @returns the error.
 */
function systemError(code: string, message: string, path?: string): Error {
  return Object.assign(new Error(message), path === undefined ? { code, syscall: 'write' } : { code, syscall: 'open', path })
}

const FULL = systemError('ENOSPC', 'ENOSPC: no space left on device, write')
const HOME = '/h/.delorun'

/**
 * A reader that answers from a table instead of the file system.
 * @param disks - the disk of each path.
 * @returns the reader.
 */
function reader(disks: Readonly<Record<string, Disk>>): (path: string) => Disk | undefined {
  return path => disks[path]
}

/**
 * A disk with this much room.
 * @param device - its device number.
 * @param bytes - the bytes free.
 * @param files - the file entries free.
 * @returns the disk.
 */
function disk(device: number, bytes: number, files = 1000): Disk {
  return { device, room: { bytes, files } }
}

describe('a failure the file system raised', () => {
  it('is described for no room, a used-up quota and a read-only file system, and for nothing else', () => {
    for (const code of ['ENOSPC', 'EDQUOT', 'EROFS']) expect(isFileSystemFailure(systemError(code, code))).toBe(true)
    for (const code of ['EACCES', 'EPERM', 'ENOENT', '']) expect(isFileSystemFailure(systemError(code, code))).toBe(false)
    expect(isFileSystemFailure(new Error('ENOSPC'))).toBe(false)
    expect(isFileSystemFailure(Object.assign(new Error('x'), { code: 28 }))).toBe(false)
    // A failure that rethrew the code without its system call is still a write's.
    expect(isFileSystemFailure(Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }))).toBe(true)
    for (const syscall of ['copyfile', 'rename', 'mkdir', 'mkdtemp', 'ftruncate', 'close']) expect(isFileSystemFailure(Object.assign(new Error('x'), { code: 'ENOSPC', syscall })), syscall).toBe(true)
  })

  it('passes over the limit of watched folders, which fs.watch reports as ENOSPC, and other calls that do not write', () => {
    const watchers = Object.assign(new Error('ENOSPC: System limit for number of file watchers reached, watch \'/h/plugin\''), { errno: -28, code: 'ENOSPC', syscall: 'watch', path: '/h/plugin', filename: '/h/plugin' })
    expect(isFileSystemFailure(watchers)).toBe(false)
    expect(describeFailure(watchers, [fileSystemDescriber], { home: HOME })).toEqual({ lead: `Delorun stopped: ${watchers.message}`, remedies: [] })
    for (const syscall of ['watch', 'inotify_add_watch', 'spawn', 'read']) expect(isFileSystemFailure(Object.assign(new Error('x'), { code: 'ENOSPC', syscall })), syscall).toBe(false)
  })

  it('names the destination\'s folder for a copy, a link or a rename, whose path is the source', () => {
    const copy = Object.assign(new Error('ENOSPC: no space left on device, copyfile \'/src/a\' -> \'/h/.delorun/b\''), { code: 'ENOSPC', syscall: 'copyfile', path: '/src/a', dest: '/h/.delorun/b' })
    expect(fileSystemRefusal(copy, { home: HOME }, reader({ '/h/.delorun': disk(1, 0), '/src': disk(2, 9_000_000_000) })).reason).toBe(`NO_SPACE: the disk that holds /h/.delorun is full: less than 1 kB was free when /h/.delorun/b could not be written (${copy.message})`)
  })

  it('names the folder of the path the error names, the install refusal\'s reason and its remedy', () => {
    const error = systemError('ENOSPC', 'ENOSPC: no space left on device, open \'/h/.delorun/trust/x.json\'', '/h/.delorun/trust/x.json')
    expect(fileSystemRefusal(error, { home: HOME }, reader({ '/h/.delorun/trust': disk(1, 512) }))).toEqual({
      lead: 'Delorun stopped because there is no room left to write to /h/.delorun/trust.',
      reason: 'NO_SPACE: the disk that holds /h/.delorun/trust is full: less than 1 kB was free when /h/.delorun/trust/x.json could not be written (ENOSPC: no space left on device, open \'/h/.delorun/trust/x.json\')',
      remedies: installRemedies('NO_SPACE'),
    })
  })

  it('reads a used-up quota and a disk with no file entries left as the install refusal does', () => {
    expect(fileSystemRefusal(systemError('EDQUOT', 'EDQUOT: disk quota exceeded, write'), { home: HOME }, reader({ [HOME]: disk(1, 0) })).reason).toBe('NO_SPACE: this user\'s disk quota for /h/.delorun is used up: the quota refused a file there (EDQUOT: disk quota exceeded, write)')
    expect(fileSystemRefusal(FULL, { home: HOME }, reader({ [HOME]: disk(1, 4_200_000, 0) })).reason).toBe('NO_SPACE: the disk that holds /h/.delorun has no free file entries left, though 4.2 MB is free: a file there could not be created (ENOSPC: no space left on device, write)')
  })

  it('names the home for a write that names no path, unless the temporary folder is another disk out of room and the home\'s is not', () => {
    const home = disk(1, 0)
    expect(fileSystemRefusal(FULL, { home: HOME }, reader({ [HOME]: home, [tmpdir()]: disk(1, 0) })).lead).toBe(`Delorun stopped because there is no room left to write to ${HOME}.`)
    expect(fileSystemRefusal(FULL, { home: HOME }, reader({ [HOME]: home, [tmpdir()]: disk(2, 9_000_000_000) })).lead).toBe(`Delorun stopped because there is no room left to write to ${HOME}.`)
    const temporary = fileSystemRefusal(FULL, { home: HOME }, reader({ [HOME]: disk(1, 9_000_000_000), [tmpdir()]: disk(2, 0) }))
    expect(temporary.lead).toBe(`Delorun stopped because there is no room left to write to ${tmpdir()}.`)
    expect(temporary.reason).toBe(`NO_SPACE: the disk that holds ${tmpdir()} is full: less than 1 kB was free when a file there could not be written (ENOSPC: no space left on device, write)`)
    expect(fileSystemRefusal(FULL, { home: HOME }, reader({})).reason).toBe('NO_SPACE: the disk that holds /h/.delorun is full: the file system did not say how much was free when a file there could not be written (ENOSPC: no space left on device, write)')
  })

  it('never blames the temporary folder for a used-up quota, nor for having less room than a home that is out of file entries', () => {
    // A quota says nothing about either disk's room: the home is named, however the two disks compare.
    const quota = systemError('EDQUOT', 'EDQUOT: disk quota exceeded, write')
    for (const temporary of [disk(2, 2_000_000_000), disk(2, 0)]) {
      const refusal = fileSystemRefusal(quota, { home: HOME }, reader({ [HOME]: disk(1, 100_000_000_000), [tmpdir()]: temporary }))
      expect(refusal.lead).toBe(`Delorun stopped because there is no room left to write to ${HOME}.`)
      expect(refusal.reason).toBe('NO_SPACE: this user\'s disk quota for /h/.delorun is used up: the quota refused a file there (EDQUOT: disk quota exceeded, write)')
    }
    // The home's disk has bytes but no file entries; the temporary folder's has fewer bytes and is not full.
    const inodes = fileSystemRefusal(FULL, { home: HOME }, reader({ [HOME]: disk(1, 50_000_000_000, 0), [tmpdir()]: disk(2, 2_000_000_000) }))
    expect(inodes.lead).toBe(`Delorun stopped because there is no room left to write to ${HOME}.`)
    expect(inodes.reason).toBe('NO_SPACE: the disk that holds /h/.delorun has no free file entries left, though 50.0 GB is free: a file there could not be created (ENOSPC: no space left on device, write)')
  })

  it('says a disk with room left refused the write as full, for a quota or another limit, not that it is full', () => {
    const refusal = fileSystemRefusal(FULL, { home: HOME }, reader({ [HOME]: disk(1, 48_000_000_000), [tmpdir()]: disk(2, 2_000_000_000) }))
    expect(refusal.lead).toBe(`Delorun stopped because there is no room left to write to ${HOME}.`)
    expect(refusal.reason).toBe('NO_SPACE: the disk that holds /h/.delorun refused a file there as full, though 48.0 GB is free: a quota or another limit of the file system is used up (ENOSPC: no space left on device, write)')
    const named = systemError('ENOSPC', 'ENOSPC: no space left on device, open \'/h/.delorun/x\'', '/h/.delorun/x')
    expect(fileSystemRefusal(named, { home: HOME }, reader({ [HOME]: disk(1, 48_000_000_000) })).reason).toContain('refused /h/.delorun/x as full, though 48.0 GB is free')
  })

  it('names no folder when the error names no path and the program resolved no home', () => {
    expect(fileSystemRefusal(FULL, {}, reader({}))).toEqual({ lead: 'Delorun stopped because there is no room left on a disk it writes to.', reason: 'NO_SPACE: ENOSPC: no space left on device, write', remedies: installRemedies('NO_SPACE') })
    // A placeholder names no folder to measure; reading it would measure the working directory's disk.
    expect(fileSystemRefusal(FULL, { home: '~/.delorun' }, reader({ '.': disk(1, 0) })).lead).toBe('Delorun stopped because there is no room left on a disk it writes to.')
  })

  it('reads a read-only file system as NOT_WRITABLE, naming the folder, the home or neither', () => {
    const error = systemError('EROFS', 'EROFS: read-only file system, open \'/h/.delorun/run/x\'', '/h/.delorun/run/x')
    expect(fileSystemRefusal(error, { home: HOME }, reader({}))).toEqual({ lead: 'Delorun stopped because it cannot write to /h/.delorun/run.', reason: 'NOT_WRITABLE: the file system is read-only (EROFS: read-only file system, open \'/h/.delorun/run/x\')', remedies: [READ_ONLY_REMEDY] })
    // A folder's permissions cannot make a read-only file system writable, so its remedy is not the install refusal's.
    expect(READ_ONLY_REMEDY).not.toBe(installRemedies('NOT_WRITABLE')[0])
    expect(fileSystemRefusal(systemError('EROFS', 'EROFS: read-only file system, write'), { home: HOME }, reader({})).lead).toBe(`Delorun stopped because it cannot write to ${HOME}.`)
    expect(fileSystemRefusal(systemError('EROFS', 'EROFS: read-only file system, write'), { home: '~/.delorun' }, reader({})).lead).toBe('Delorun stopped because a disk it writes to is read-only.')
  })

  it('is described by its describer through the shared format, and passes over any other error', () => {
    const error = systemError('ENOSPC', 'ENOSPC: no space left on device, open \'/h/x\'', '/h/x')
    expect(describeFailure(error, [fileSystemDescriber], { home: HOME }).lead).toBe('Delorun stopped because there is no room left to write to /h.')
    expect(describeFailure(new Error('boom'), [fileSystemDescriber], { home: HOME })).toEqual({ lead: 'Delorun stopped: boom', remedies: [] })
  })
})

describe('the disk that holds a path', () => {
  let folder: string | undefined
  afterEach(async () => {
    if (folder !== undefined) await rm(folder, { recursive: true, force: true })
    folder = undefined
  })

  it('is read at the nearest folder that exists', async () => {
    folder = await mkdtemp(join(tmpdir(), 'delorun-disk-'))
    const found = diskOf(join(folder, 'missing', 'deeper'))
    expect(found?.device).toBe((await stat(folder)).dev)
    expect(typeof found?.room?.bytes).toBe('number')
  })
})
