import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createRecord } from '../../src/closure/build-root.ts'
import { holdRunLock, type RunLockWords } from '../../src/local/run-lock.ts'

const WORDS: RunLockWords = { holds: 'another run holds it', started: 'another run started' }
const OWN = `${String(process.pid)}\n`

let dir: string
let lock: string

/**
 * A process id that no process has any more: a child that already exited.
 * @returns the id.
 */
function ended(): number {
  return spawnSync(process.execPath, ['-e', ''], { timeout: 10_000 }).pid
}

/**
 * The error a call throws.
 * @param call - the call.
 * @returns its error's message.
 */
function refusal(call: () => unknown): string {
  try {
    call()
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
  throw new Error('the call did not refuse')
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'delorun-run-lock-'))
  lock = join(dir, 'state.json.lock')
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe.skipIf(process.platform === 'win32')('a run\'s lock', () => {
  it('takes a free lock whole, naming this process, and gives it up', () => {
    const release = holdRunLock(lock, WORDS)
    expect(readFileSync(lock, 'utf8')).toBe(OWN)
    release()
    expect(readdirSync(dir)).toEqual([])
  })

  it('refuses while the process the lock names runs, and leaves the lock as it was', () => {
    createRecord(lock)
    expect(refusal(() => holdRunLock(lock, WORDS))).toBe(`${lock} names process ${String(process.pid)}, which runs: another run holds it`)
    expect(readdirSync(dir)).toEqual(['state.json.lock'])
  })

  it('takes over a lock whose process has ended, and leaves no takeover behind', () => {
    writeFileSync(lock, `${String(ended())}\n`)
    const release = holdRunLock(lock, WORDS)
    expect(readFileSync(lock, 'utf8')).toBe(OWN)
    expect(readdirSync(dir)).toEqual(['state.json.lock'])
    release()
  })

  it.for(['', '\n', 'not a process\n', '0\n'])('refuses a lock that names no process (%j) rather than call it stale, and leaves it', (text) => {
    writeFileSync(lock, text)
    expect(refusal(() => holdRunLock(lock, WORDS))).toContain(`${lock} names no process`)
    expect(readFileSync(lock, 'utf8')).toBe(text)
    expect(readdirSync(dir)).toEqual(['state.json.lock'])
  })

  it('two takeovers of one stale lock: the one that finishes first holds it, and the other refuses without touching it', () => {
    writeFileSync(lock, `${String(ended())}\n`)
    let second: (() => void) | undefined
    // The first run judges the lock stale; before its takeover begins, a second run judges it stale too and takes it.
    const message = refusal(() => holdRunLock(lock, WORDS, () => { second = holdRunLock(lock, WORDS) }))
    expect(message).toBe(`${lock} changed while a stale lock was taken over: another run started`)
    expect(second).toBeDefined()
    expect(readFileSync(lock, 'utf8')).toBe(OWN)
    expect(readdirSync(dir)).toEqual(['state.json.lock'])
    second?.()
    expect(readdirSync(dir)).toEqual([])
  })

  it('refuses while another run that runs is taking the same stale lock over, and touches neither file', () => {
    const dead = `${String(ended())}\n`
    writeFileSync(lock, dead)
    const message = refusal(() => holdRunLock(lock, WORDS, () => createRecord(`${lock}.takeover`)))
    expect(message).toContain(`is taking it over: another run started`)
    expect(readFileSync(lock, 'utf8')).toBe(dead)
    expect(readFileSync(`${lock}.takeover`, 'utf8')).toBe(OWN)
  })

  it('refuses a takeover left by a run that ended, naming both files to remove by hand', () => {
    writeFileSync(lock, `${String(ended())}\n`)
    writeFileSync(`${lock}.takeover`, `${String(ended())}\n`)
    expect(refusal(() => holdRunLock(lock, WORDS))).toBe(`${lock}.takeover is left from a takeover that did not finish; remove it and ${lock} by hand once no run holds them`)
    expect(existsSync(lock)).toBe(true)
  })

  it('refuses when another run creates the lock between the stale one\'s removal and this run\'s create', () => {
    writeFileSync(lock, `${String(ended())}\n`)
    const message = refusal(() => holdRunLock(lock, WORDS, () => {
      // Another run finds the lock free, as if the stale one were already gone, and creates its own in place.
      rmSync(lock)
      createRecord(lock)
    }))
    expect(message).toBe(`${lock} changed while a stale lock was taken over: another run started`)
    expect(readFileSync(lock, 'utf8')).toBe(OWN)
  })

  it('gives up only its own record: a release after the lock changed hands leaves the other run\'s lock', () => {
    const release = holdRunLock(lock, WORDS)
    const other = `${String(ended())}\n`
    writeFileSync(lock, other)
    release()
    expect(readFileSync(lock, 'utf8')).toBe(other)
  })
})
