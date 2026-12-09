import { closeSync, fstatSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/** Swaps that run just before the next append opens of the log, one per open: a writer renaming a new file over it. */
const beforeOpen: Array<() => void> = []

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    openSync: (...args: Parameters<typeof actual.openSync>) => {
      if (args[0] === path) beforeOpen.shift()?.()
      return actual.openSync(...args)
    },
  }
})

const { openForAppend } = await import('../src/files.ts')

let dir: string
let path: string

/**
 * A rename of a new log file over the path: a new inode in one step.
 * @param text - the new file's contents.
 * @returns the swap.
 */
function renamedOver(text: string): () => void {
  return () => {
    const temporary = join(dir, `.next-${String(Math.random()).slice(2)}`)
    writeFileSync(temporary, text, { mode: 0o600 })
    renameSync(temporary, path)
  }
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'delorun-log-replaced-'))
  path = join(dir, 'home.log')
  writeFileSync(path, 'first\n', { mode: 0o600 })
  beforeOpen.length = 0
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe.skipIf(process.platform === 'win32')('a log file replaced between its check and its open', () => {
  it('opens the file that replaced it when it settles within three attempts', () => {
    beforeOpen.push(renamedOver('second\n'), renamedOver('third\n'))
    const fd = openForAppend(path)
    try {
      expect(fstatSync(fd).size).toBe('third\n'.length)
    } finally {
      closeSync(fd)
    }
  })

  it('refuses a path replaced on every attempt as replaced, not as a mode problem', () => {
    for (let swap = 0; swap < 4; swap += 1) beforeOpen.push(renamedOver(`version ${String(swap)}\n`))
    expect(() => openForAppend(path)).toThrow(expect.objectContaining({ code: 'FILE_REPLACED' }))
    expect(beforeOpen).toHaveLength(1)
  })
})
