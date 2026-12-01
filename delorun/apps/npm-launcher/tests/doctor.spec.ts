/** The launcher doctor's free-space rule: which disk it names, what it offers, and that it only reads. */
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Disk } from '@delorun/install'
import { folderSize, freeSpaceRefusal, type FreeSpaceIo } from '../src/doctor.ts'

const HOME = '/srv/person/.delorun'
const TEMP = '/var/tmp/person'

/**
 * A disk.
 * @param device - its device number.
 * @param bytes - the bytes free, or undefined when the file system does not say.
 * @param files - the file entries free, or undefined when it keeps no count.
 * @returns the disk.
 */
function disk(device: number, bytes: number | undefined, files: number | undefined = 1000): Disk {
  return { device, room: bytes === undefined ? undefined : { bytes, files } }
}

/**
 * Stand-in reads.
 * @param home - the home's disk.
 * @param temp - the temporary folder's disk.
 * @param sizes - the bytes each kept folder holds, by its name under the home.
 * @returns the reads, and the paths each read was asked about.
 */
function io(home: Disk | undefined, temp: Disk | undefined, sizes: Record<string, number> = {}): FreeSpaceIo & { readonly asked: string[] } {
  const asked: string[] = []
  return {
    asked,
    diskOf: (path) => { asked.push(path); return path === HOME ? home : temp },
    tmpdir: () => TEMP,
    sizeOf: path => Promise.resolve(sizes[path.slice(HOME.length + 1)]),
  }
}

describe('the free-space rule', () => {
  it('lets the doctor go on while both disks have room, or do not say', async () => {
    expect(await freeSpaceRefusal(HOME, io(disk(1, 5e9), disk(2, 5e9)))).toBeUndefined()
    expect(await freeSpaceRefusal(HOME, io(disk(1, undefined), undefined))).toBeUndefined()
    // A file system that keeps no count of file entries is never said to have none left.
    expect(await freeSpaceRefusal(HOME, io(disk(1, 5e9, undefined), disk(1, 5e9, undefined)))).toBeUndefined()
  })

  it('launcher-doctor-free-space: names a full home disk, what is free, what Delorun keeps there largest first, and what to do', async () => {
    const reads = io(disk(1, 40_000), disk(2, 5e9), { runtimes: 900_000_000, trash: 2_400_000_000, logs: 12_000_000, staging: 400, packs: 0 })
    const refusal = await freeSpaceRefusal(HOME, reads)
    expect(refusal?.lead).toBe('delorun doctor stopped before writing anything: there is no room left on the disk that holds the Delorun home.')
    expect(refusal?.reason).toContain('NO_SPACE')
    expect(refusal?.reason).toContain(`the disk that holds ${HOME} has 40 kB free, and Delorun writes its records there before any check runs`)
    expect(refusal?.remedies[0]).toBe(`Of what Delorun keeps on that disk, these folders hold the most: ${HOME}/trash, 2.4 GB (deleted chats and workspaces, until their retention ends); ${HOME}/runtimes, 900.0 MB (installed releases); ${HOME}/logs, 12.0 MB (the home process's logs). Deleting one by hand loses what it holds; most of the room may be other files on that disk.`)
    expect(refusal?.remedies.at(-1)).toContain('then run delorun doctor again')
    expect(reads.asked).toEqual([HOME, TEMP])
  })

  it('names a disk with bytes but no free file entries', async () => {
    const refusal = await freeSpaceRefusal(HOME, io(disk(1, 3e9, 0), disk(2, 5e9)))
    expect(refusal?.reason).toContain('has 3.0 GB free but no free file entries')
  })

  it('names a full temporary disk and how to point TMPDIR elsewhere, and both disks when both are full', async () => {
    const temp = await freeSpaceRefusal(HOME, io(disk(1, 5e9), disk(2, 0)))
    expect(temp?.lead).toContain('the disk that holds the temporary folder.')
    expect(temp?.reason).toContain(`the disk that holds the temporary folder ${TEMP} has less than 1 kB free`)
    expect(temp?.remedies).toEqual([`Free space on the disk that holds ${TEMP}, or set TMPDIR to a folder on a disk with room, then run delorun doctor again.`])
    const both = await freeSpaceRefusal(HOME, io(disk(1, 0), disk(2, 0)))
    expect(both?.lead).toContain('the disks that hold the Delorun home and the temporary folder.')
    expect(both?.remedies.at(-1)).toContain('set TMPDIR')
  })

  it('names one disk once when it holds both the home and the temporary folder', async () => {
    const refusal = await freeSpaceRefusal(HOME, io(disk(1, 0), disk(1, 0)))
    expect(refusal?.lead).toContain('the disk that holds the Delorun home.')
    expect(refusal?.reason).not.toContain('temporary folder')
  })

  it('names no folder when none Delorun keeps holds a megabyte', async () => {
    const refusal = await freeSpaceRefusal(HOME, io(disk(1, 0), disk(2, 5e9), { runtimes: 20_000 }))
    expect(refusal?.remedies).toHaveLength(1)
  })
})

describe('a folder\'s size', () => {
  let root = ''
  afterEach(async () => { await rm(root, { recursive: true, force: true }) })

  it('counts its files and its folders\' files without following a link, and is undefined for a missing folder', async () => {
    root = await mkdtemp(join(tmpdir(), 'delorun-doctor-size-'))
    await mkdir(join(root, 'kept', 'inner'), { recursive: true })
    await writeFile(join(root, 'kept', 'a'), Buffer.alloc(1000))
    await writeFile(join(root, 'kept', 'inner', 'b'), Buffer.alloc(234))
    await writeFile(join(root, 'outside'), Buffer.alloc(50_000))
    await symlink(join(root, 'outside'), join(root, 'kept', 'link'))
    await symlink(root, join(root, 'kept', 'loop'))
    expect(await folderSize(join(root, 'kept'))).toBe(1234)
    expect(await folderSize(join(root, 'missing'))).toBeUndefined()
    expect(await folderSize(join(root, 'outside'))).toBeUndefined()
  })
})
