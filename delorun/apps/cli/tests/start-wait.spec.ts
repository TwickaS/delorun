/**
 * Which home process a detached `delorun start` takes for the one it launched: the child itself, or the composed tree's
 * home process a hand-off starts, including a hand-off the child decides only after applying the writable copy's edits.
 */
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { RuntimeVersion } from '@delorun/contract-home-layout'
import { ensureHomeTree, newStartId } from '@delorun/home'
import { CountingChatGate, HomeProcess, updateChannelProbe } from '@delorun/home-process'
import { Redactor, type DelorunLogger } from '@delorun/logs'
import { launchedRunning, startedHere, type AnsweringStatus, type StartHandsOff } from '../src/start.ts'

const RUNTIME = '1.0.0'
const CHILD = 4_000
const SILENT: DelorunLogger = { error: () => {}, warn: () => {}, info: () => {}, debug: () => {} }

/** A hand-off as known at launch, and a `now` that records whether it was asked. */
function handing(atLaunch: boolean, now: boolean): StartHandsOff & { readonly asked: () => number } {
  const ask = vi.fn(() => Promise.resolve(now))
  return { atLaunch, now: ask, asked: () => ask.mock.calls.length }
}

const running = (pid: number, overrides: Partial<AnsweringStatus> = {}): AnsweringStatus => ({ pid, state: 'running', running: RUNTIME, ...overrides })
const alive = { pid: CHILD, exited: false, runtime: RUNTIME }

describe('startedHere', () => {
  it('takes the child\'s own home process once it runs, without asking about a hand-off', async () => {
    const handsOff = handing(false, false)
    expect(await startedHere(running(CHILD), alive, handsOff)).toBe(true)
    expect(await startedHere(running(CHILD, { state: 'starting' }), alive, handsOff)).toBe(false)
    expect(handsOff.asked()).toBe(0)
  })

  it('takes the composed tree\'s home process when the start was known to hand off at launch', async () => {
    expect(await startedHere(running(CHILD + 1), alive, handing(true, false))).toBe(true)
  })

  it('takes the composed tree\'s home process when the child decided to hand off after it applied the copy\'s edits', async () => {
    const handsOff = handing(false, true)
    expect(await startedHere(running(CHILD + 1), alive, handsOff)).toBe(true)
    expect(handsOff.asked()).toBe(1)
  })

  it('takes no other process while the start does not hand off', async () => {
    expect(await startedHere(running(CHILD + 1), alive, handing(false, false))).toBe(false)
  })

  it('takes no other process once the child exited, or one that runs another runtime or says none', async () => {
    expect(await startedHere(running(CHILD + 1), { ...alive, exited: true }, handing(true, true))).toBe(false)
    expect(await startedHere(running(CHILD + 1, { running: '0.9.0' }), alive, handing(true, true))).toBe(false)
    expect(await startedHere({ pid: CHILD + 1, state: 'running' }, alive, handing(true, true))).toBe(false)
  })
})

describe('launchedRunning', { timeout: 60_000 }, () => {
  let base: string
  const cleanups: (() => Promise<void>)[] = []

  beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'dsw-')))
  })

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
    rmSync(base, { recursive: true, force: true })
  })

  /** A home process of a profile in a home, in this process, running {@link RUNTIME}. */
  async function homeProcess(home: string, profile: string): Promise<void> {
    await ensureHomeTree(home, profile)
    const listeners: (() => void)[] = []
    const started = await HomeProcess.start({
      home, profile, running: brandString<RuntimeVersion>(RUNTIME), startId: newStartId(),
      host: { boot: async () => Promise.resolve({
        chats: new CountingChatGate(), failedRows: () => [], rows: () => [], protection: () => undefined, studio: () => undefined,
        studioLink: () => ({ kind: 'unavailable', reason: 'the Host serves no studio' }),
        check: async () => Promise.resolve({ passed: true }), reload: async () => Promise.resolve({ ok: true }), close: async () => Promise.resolve(), suspend: async () => Promise.resolve(),
      }) },
      preStart: () => Promise.resolve(),
      probe: updateChannelProbe(home, profile), logger: SILENT, redactor: new Redactor(), updates: undefined, supervisor: undefined,
      onExit: (listener) => { listeners.push(listener) }, onSignal: () => () => undefined, exit: () => {},
    })
    cleanups.push(async () => {
      await started.shutdown(0)
      for (const listener of listeners.splice(0)) listener()
    })
  }

  it('reads only this home\'s profile: a running home process of another profile or another home is never taken', async () => {
    const home = join(base, 'h')
    await ensureHomeTree(home, 'work')
    await homeProcess(home, 'other')
    await homeProcess(join(base, 'elsewhere'), 'work')
    expect(await launchedRunning(home, 'work', alive, handing(true, true))).toBeUndefined()
    await homeProcess(home, 'work')
    expect(await launchedRunning(home, 'work', alive, handing(true, true))).toMatchObject({ pid: process.pid, state: 'running', running: RUNTIME })
  })
})
