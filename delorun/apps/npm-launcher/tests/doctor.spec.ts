/** The launcher doctor's free-space rule: when it passes, warns or stops, what it names, and that it only reads. */
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Disk } from '@delorun/install'
import { folderSize, freeSpaceRule, SIZE_DEADLINE_MS, type FolderSize, type FreeSpaceIo, type SizeBudget } from '../src/doctor.ts'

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
 * @param sizes - each kept folder's size, by its name under the home.
 * @param temporary - the temporary folder.
 * @returns the reads, and the paths each disk read was asked about.
 */
function io(home: Disk | undefined, temp: Disk | undefined, sizes: Record<string, FolderSize> = {}, temporary = TEMP): FreeSpaceIo & { readonly asked: string[] } {
  const asked: string[] = []
  return {
    asked,
    diskOf: (path) => { asked.push(path); return path === HOME ? home : temp },
    tmpdir: () => temporary,
    sizeOf: path => Promise.resolve(sizes[path.slice(HOME.length + 1)]),
    now: () => 0,
  }
}

const done = (bytes: number): FolderSize => ({ bytes, complete: true })

describe('the free-space rule', () => {
  it('passes with an ok line naming the room on both disks', async () => {
    expect(await freeSpaceRule(HOME, io(disk(1, 5e9), disk(2, 4e9)))).toEqual({
      status: 'pass',
      text: `✓ free-space: the disk that holds ${HOME} has 5.0 GB free, and the one that holds the temporary folder has 4.0 GB free\n`,
    })
    expect((await freeSpaceRule(HOME, io(disk(1, 5e9), disk(1, 5e9)))).text).toBe(`✓ free-space: the disk that holds ${HOME} has 5.0 GB free\n`)
  })

  it('launcher-doctor-free-space-low: warns and goes on for a home disk with 60 MB free', async () => {
    const result = await freeSpaceRule(HOME, io(disk(1, 60_000_000), disk(2, 5e9)))
    expect(result.status).toBe('warn')
    expect(result.text).toBe(`! free-space: the disk that holds ${HOME} has 60.0 MB free; chats, logs and updates need room there, and the one that holds the temporary folder has 5.0 GB free\n`)
  })

  it('launcher-doctor-free-space: stops for a home disk with nothing free, naming what Delorun keeps there largest first and what to do', async () => {
    const reads = io(disk(1, 0), disk(2, 5e9), { runtimes: done(900_000_000), trash: { bytes: 2_400_000_000, complete: false }, logs: done(12_000_000), staging: done(400) })
    const result = await freeSpaceRule(HOME, reads)
    expect(result.status).toBe('fail')
    expect(result.text.split('\n')).toEqual([
      `✗ free-space: the disk that holds ${HOME} has less than 1 kB free, too little for Delorun to write its records, so the doctor stopped before writing anything, and the one that holds the temporary folder has 5.0 GB free`,
      'What you can do:',
      `  Of what Delorun keeps on that disk, these folders hold the most: ${HOME}/trash, at least 2.4 GB (deleted chats and workspaces, until their retention ends); ${HOME}/runtimes, 900.0 MB (installed releases); ${HOME}/logs, 12.0 MB (the home process's logs). Deleting one by hand loses what it holds; most of the room may be other files on that disk.`,
      '  Free space on the disk that holds the Delorun home, or have this user\'s disk quota raised, then run delorun doctor again.',
      '0 passed · 0 warnings · 1 failed',
      '',
    ])
    expect(reads.asked).toEqual([HOME, TEMP])
  })

  it('stops under 16 MB and for a disk with bytes but no free file entries, and goes on at 16 MB', async () => {
    expect((await freeSpaceRule(HOME, io(disk(1, 15_999_999), disk(2, 5e9)))).status).toBe('fail')
    const entries = await freeSpaceRule(HOME, io(disk(1, 3e9, 0), disk(2, 5e9)))
    expect(entries.status).toBe('fail')
    expect(entries.text).toContain('has 3.0 GB free but no free file entries')
    expect((await freeSpaceRule(HOME, io(disk(1, 16_000_000), disk(2, 5e9)))).status).toBe('warn')
  })

  it('reports a full temporary disk and TMPDIR as a warning, never a stop, even beside a full home', async () => {
    const temp = await freeSpaceRule(HOME, io(disk(1, 5e9), disk(2, 0)))
    expect(temp).toEqual({
      status: 'warn',
      text: `! free-space: the disk that holds ${HOME} has 5.0 GB free; the disk that holds the temporary folder ${TEMP} has less than 1 kB free: free space there, or set TMPDIR to a folder on a disk with room\n`,
    })
    const both = await freeSpaceRule(HOME, io(disk(1, 0), disk(2, 0)))
    expect(both.status).toBe('fail')
    expect(both.text.split('\n')[0]).toContain('set TMPDIR')
  })

  it('warns and goes on when the file system does not say, and never says a count it does not keep is used up', async () => {
    expect((await freeSpaceRule(HOME, io(disk(1, undefined), undefined))).text).toBe(`! free-space: the file system that holds ${HOME} did not say how much room is left\n`)
    expect((await freeSpaceRule(HOME, io(disk(1, 5e9, undefined), disk(1, 5e9, undefined)))).status).toBe('pass')
  })

  it('names no folder when none Delorun keeps holds a megabyte', async () => {
    const result = await freeSpaceRule(HOME, io(disk(1, 0), disk(2, 5e9), { runtimes: done(20_000) }))
    expect(result.text).not.toContain('hold the most')
  })

  it('prints a temporary folder from the environment with the characters a terminal acts on escaped', async () => {
    const result = await freeSpaceRule(HOME, io(disk(1, 5e9), disk(2, 0), {}, '/tmp/\u001b[2Jx\u202e'))
    expect(result.text).toContain('/tmp/\\u001b[2Jx\\u202e')
    expect(result.text).not.toContain('\u001b')
  })
})

describe('a folder\'s size', () => {
  let root = ''
  afterEach(async () => { await rm(root, { recursive: true, force: true }) })

  const budget = (entries = 1000, deadline = Number.POSITIVE_INFINITY): SizeBudget => ({ deadline, entries })

  it('counts its files and its folders\' files without following a link, and is undefined for a missing folder', async () => {
    root = await mkdtemp(join(tmpdir(), 'delorun-doctor-size-'))
    await mkdir(join(root, 'kept', 'inner'), { recursive: true })
    await writeFile(join(root, 'kept', 'a'), Buffer.alloc(1000))
    await writeFile(join(root, 'kept', 'inner', 'b'), Buffer.alloc(234))
    await writeFile(join(root, 'outside'), Buffer.alloc(50_000))
    await symlink(join(root, 'outside'), join(root, 'kept', 'link'))
    await symlink(root, join(root, 'kept', 'loop'))
    expect(await folderSize(join(root, 'kept'), budget())).toEqual({ bytes: 1234, complete: true })
    expect(await folderSize(join(root, 'missing'), budget())).toBeUndefined()
    expect(await folderSize(join(root, 'outside'), budget())).toBeUndefined()
  })

  it('stops at the shared entry cap and at the deadline, and says the count is incomplete', async () => {
    root = await mkdtemp(join(tmpdir(), 'delorun-doctor-size-'))
    await mkdir(join(root, 'kept'))
    for (let at = 0; at < 10; at++) await writeFile(join(root, 'kept', `f${String(at)}`), Buffer.alloc(100))
    const shared = budget(4)
    const capped = await folderSize(join(root, 'kept'), shared)
    expect(capped).toEqual({ bytes: 400, complete: false })
    expect(await folderSize(join(root, 'kept'), shared)).toEqual({ bytes: 0, complete: false })
    let clock = 0
    const late = await folderSize(join(root, 'kept'), budget(1000, SIZE_DEADLINE_MS), () => (clock += 1000))
    expect(late?.complete).toBe(false)
    expect(late!.bytes).toBeLessThan(1000)
  })
})
