import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/** Swaps that run just before the next `open` calls, one per call: a writer renaming a new file over the path. */
const beforeOpen: Array<() => void> = []

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      beforeOpen.shift()?.()
      return await actual.open(...args)
    },
  }
})

const { HomeLayoutError } = await import('../src/errors.ts')
const { PROTECTED_READ_ATTEMPTS, readProtectedFile } = await import('../src/protected-file.ts')

const posix = process.platform !== 'win32'
let dir: string
let path: string

/**
 * A writer's rename of a new file over the path, as `writeProtectedFile` does: a new inode in one step.
 * @param text - the new file's contents.
 * @param mode - its mode.
 * @returns the swap.
 */
function renamedOver(text: string, mode: number): () => void {
  return () => {
    const temporary = join(dir, `.next-${String(Math.random()).slice(2)}`)
    writeFileSync(temporary, text, { mode })
    renameSync(temporary, path)
  }
}

/**
 * The refusal a read ends with.
 * @param read - the read.
 * @returns its error.
 */
async function refusal(read: Promise<unknown>): Promise<InstanceType<typeof HomeLayoutError>> {
  const error: unknown = await read.then(() => undefined, (failure: unknown) => failure)
  expect(error).toBeInstanceOf(HomeLayoutError)
  return error as InstanceType<typeof HomeLayoutError>
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'delorun-protected-replaced-'))
  path = join(dir, 'log.json')
  writeFileSync(path, 'first', { mode: 0o600 })
  beforeOpen.length = 0
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe.skipIf(!posix)('a protected file replaced between its check and its open', () => {
  it('reads the file a writer renamed over it, checking that file again', async () => {
    beforeOpen.push(renamedOver('second', 0o600))
    expect((await readProtectedFile(path)).toString()).toBe('second')
    expect(beforeOpen).toHaveLength(0)
  })

  it('reads it when it was replaced on every attempt but the last', async () => {
    for (let swap = 1; swap < PROTECTED_READ_ATTEMPTS; swap += 1) beforeOpen.push(renamedOver(`version ${String(swap)}`, 0o600))
    expect((await readProtectedFile(path)).toString()).toBe(`version ${String(PROTECTED_READ_ATTEMPTS - 1)}`)
  })

  it('still refuses a replacement other users can read, as a mode problem', async () => {
    beforeOpen.push(renamedOver('lax', 0o640))
    const error = await refusal(readProtectedFile(path))
    expect(error.code).toBe('SECRET_FILE_MODE')
    expect(error.message).toContain('which other users can read')
  })

  it('refuses a path replaced during every attempt as replaced, not as a mode problem, and stops trying', async () => {
    for (let swap = 0; swap < PROTECTED_READ_ATTEMPTS + 1; swap += 1) beforeOpen.push(renamedOver(`version ${String(swap)}`, 0o600))
    const error = await refusal(readProtectedFile(path))
    expect(error.code).toBe('FILE_REPLACED')
    expect(error.message).toContain('another program keeps rewriting it')
    // One swap per attempt: the read opened the path exactly PROTECTED_READ_ATTEMPTS times.
    expect(beforeOpen).toHaveLength(1)
  })
})
