/**
 * The build root's lock and markers: one build holds the fixed root, a build from existing artifacts takes a directory
 * of its own whose marker names it, the lock and markers appear whole, and a lock or marker that is not a regular file
 * is refused or kept without being followed or read.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { clearStaleStages } from '../../scripts/cut-rc.ts'
import { BUILD_ROOT_MARKER, BuildRootBusyError, claimBuildRoot, createRecord, readRecord } from '../../src/closure/build-root.ts'
import { scratch } from '../support.ts'

describe('the build root', () => {
  it('lets one build hold the fixed root and refuses a second one, naming the running holder', async (test) => {
    const root = join(scratch(test, 'delorun-build-root-'), 'build')
    const first = await claimBuildRoot(root, 'fixed')
    expect(first.path).toBe(root)
    expect(existsSync(join(root, BUILD_ROOT_MARKER))).toBe(true)
    expect(readFileSync(`${root}.lock`, 'utf8')).toBe(`${String(process.pid)}\n`)
    const second = claimBuildRoot(root, 'fixed')
    await expect(second).rejects.toBeInstanceOf(BuildRootBusyError)
    await expect(second).rejects.toMatchObject({ holder: process.pid, running: true })
    expect(existsSync(join(root, BUILD_ROOT_MARKER))).toBe(true)
    await first.release()
    expect(existsSync(`${root}.lock`)).toBe(false)
    const third = await claimBuildRoot(root, 'fixed')
    await third.release()
  })

  it('refuses a lock its build left behind and says the holder has ended', async (test) => {
    const root = join(scratch(test, 'delorun-build-root-'), 'build')
    writeFileSync(`${root}.lock`, '2147483646\n')
    await expect(claimBuildRoot(root, 'fixed')).rejects.toThrow('names process 2147483646, which has ended; if no build-closure runs on this computer, remove the lock and run again')
  })

  it('refuses a lock that is a link without following it, and leaves both alone', async (test) => {
    const root = join(scratch(test, 'delorun-build-root-'), 'build')
    const target = join(dirname(root), 'elsewhere.txt')
    writeFileSync(target, `${String(process.pid)}\n`)
    symlinkSync(target, `${root}.lock`)
    await expect(claimBuildRoot(root, 'fixed')).rejects.toThrow(`${root}.lock is not a regular file, so no build wrote it; remove it by hand`)
    expect(readFileSync(target, 'utf8')).toBe(`${String(process.pid)}\n`)
    expect(existsSync(root)).toBe(false)
  })

  it('refuses a lock that is a FIFO at once, in the claim and in the clearing of stale stages, without reading it', async (test) => {
    const root = join(scratch(test, 'delorun-build-root-'), 'build')
    mkdirSync(root)
    writeFileSync(join(root, BUILD_ROOT_MARKER), '')
    execFileSync('mkfifo', [`${root}.lock`], { timeout: 10_000 })
    expect(readRecord(`${root}.lock`)).toEqual({ state: 'irregular' })
    await expect(claimBuildRoot(root, 'fixed')).rejects.toThrow('is not a regular file')
    expect(() => clearStaleStages(root)).toThrow('is not a regular file')
    expect(existsSync(join(root, BUILD_ROOT_MARKER))).toBe(true)
  })

  it('creates a record whole or not at all, refuses one that exists, and leaves no temporary file', (test) => {
    const directory = scratch(test, 'delorun-build-root-')
    const path = join(directory, 'build.lock')
    expect(readRecord(path)).toEqual({ state: 'absent' })
    createRecord(path)
    expect(readRecord(path)).toEqual({ state: 'file', text: `${String(process.pid)}\n` })
    writeFileSync(path, 'held by another build\n')
    expect(() => createRecord(path)).toThrow(expect.objectContaining({ code: 'EEXIST' }))
    expect(readFileSync(path, 'utf8')).toBe('held by another build\n')
    expect(readdirSync(directory)).toEqual(['build.lock'])
    mkdirSync(join(directory, 'a directory'))
    expect(readRecord(join(directory, 'a directory'))).toEqual({ state: 'irregular' })
  })

  it('refuses a fixed root it did not create and gives the lock up', async (test) => {
    const root = scratch(test, 'delorun-build-root-')
    await expect(claimBuildRoot(root, 'fixed')).rejects.toThrow('was not created by build-closure')
    expect(existsSync(`${root}.lock`)).toBe(false)
  })

  it('gives each build from existing artifacts a directory of its own and removes it after', async (test) => {
    const root = join(scratch(test, 'delorun-build-root-'), 'build')
    const held = await claimBuildRoot(root, 'fixed')
    const [a, b] = await Promise.all([claimBuildRoot(root, 'unique'), claimBuildRoot(root, 'unique')])
    expect(a.path).not.toBe(b.path)
    for (const claimed of [a, b]) {
      expect(claimed.path.startsWith(`${root}-`)).toBe(true)
      expect(readFileSync(join(claimed.path, BUILD_ROOT_MARKER), 'utf8')).toBe(`${String(process.pid)}\n`)
      await claimed.release()
      expect(existsSync(claimed.path)).toBe(false)
    }
    await held.release()
  })
})
