/**
 * An update or rollback with `pause` (contract C19, the update's `waiting` phase; lead decision L385) against the
 * fixture runtime store and Host, with a real successor process: running chats pause at safe points and their record
 * names this process on the version it runs and the successor on the target, so the successor continues them once it
 * has taken over and an automatic rollback's Host continues them here; an update that ends before the Host stops
 * continues them in place and leaves no record.
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { HomeStatus } from '@delorun/contract-home-process'
import { readHomeLock, runDirectory } from '@delorun/home'
import { afterEach, describe, expect, it } from 'vitest'
import { parseSuspendedChatsRecord, queryHomeStatus, sendHomeRequest, suspendedChatsPath, type ResponseLine } from '../src/index.ts'
import { FixtureStore, installFixture, killLockHolder, PROFILE, readPointer, startHome, tempHome, TOOK_OVER_MARKER, until, V1, V2, type InProcessHome, type TempHome } from './support.ts'

let temp: TempHome | undefined
const homes: InProcessHome[] = []
afterEach(async () => {
  for (const home of homes.splice(0)) {
    await home.process.shutdown(0)
    home.exit()
  }
  if (temp !== undefined) await killLockHolder(temp.home)
  temp?.remove()
  temp = undefined
})

const TIMEOUT = { timeout: 90_000 }

/** One suspended chat, as the Host's suspender reports it. */
const CHAT = { id: 'chat-1', turn: 1, step: 1, lastSeq: 4 }

/**
 * A home with both fixture versions installed and `current` naming V1.
 * @param behaviour - how V2's Host behaves.
 * @returns the home.
 */
async function setUp(behaviour: Parameters<typeof installFixture>[2] = {}): Promise<string> {
  temp = await tempHome()
  installFixture(temp.home, V1)
  installFixture(temp.home, V2, behaviour)
  await FixtureStore.seed(temp.home, V1)
  return temp.home
}

async function start(home: string): Promise<InProcessHome> {
  const started = await startHome(home)
  homes.push(started)
  return started
}

async function status(home: string): Promise<HomeStatus> {
  const answer = await queryHomeStatus(home, PROFILE, 5_000)
  if (!('state' in answer)) throw new Error(`status refused: ${JSON.stringify(answer)}`)
  return answer as HomeStatus
}

function final(lines: readonly ResponseLine[]): ResponseLine {
  const line = lines.at(-1)
  if (line === undefined) throw new Error('no response line')
  return line
}

async function prepare(home: string): Promise<string> {
  const line = final(await sendHomeRequest(home, PROFILE, { op: 'update.prepare', args: { target: V2 } }))
  expect(line).toMatchObject({ ok: true, report: { to: V2 } })
  return line.reportId as string
}

/**
 * A running chat whose Host pauses it when asked, recording each continuation in place.
 * @param running - the home process.
 * @param home - the home.
 * @returns the continuations in place, and whether the record existed when the chat was paused.
 */
function pausingChat(running: InProcessHome, home: string): { readonly resumed: (readonly string[])[], readonly recordAtPause: () => boolean | undefined } {
  const end = running.hosts.latest.chats.begin(() => {})
  const resumed: (readonly string[])[] = []
  let recordAtPause: boolean | undefined
  running.hosts.latest.chats.attachSuspender({
    suspend: () => { end(); recordAtPause = existsSync(suspendedChatsPath(home, PROFILE)); return Promise.resolve([CHAT]) },
    resume: (ids) => { resumed.push(ids); return Promise.resolve() },
  })
  return { resumed, recordAtPause: () => recordAtPause }
}

describe('update with pause (L385)', TIMEOUT, () => {
  it('pauses the running chat, records it for this process on V1 and the successor on V2, and the successor continues it once it has taken over', async () => {
    const home = await setUp()
    const running = await start(home)
    const writer = readHomeLock(runDirectory(home, PROFILE))?.startId
    const chat = pausingChat(running, home)

    expect(final(await sendHomeRequest(home, PROFILE, { op: 'update.apply', args: { reportId: await prepare(home), wait: 'pause', dataCopy: false } }))).toEqual({ ok: true, outcome: 'committed' })

    expect(chat.recordAtPause()).toBe(false)
    expect(chat.resumed).toEqual([])
    await until(async () => (await status(home).catch(() => undefined))?.runtime.running === V2, 30_000, 'the successor on V2')
    const record = parseSuspendedChatsRecord(readFileSync(suspendedChatsPath(home, PROFILE), 'utf8'))
    expect(record).toMatchObject({ v: 1, writer, writerVersion: V1, successor: readHomeLock(runDirectory(home, PROFILE))?.startId, version: V2, chats: [CHAT] })
    expect(record.successor).not.toBe(writer)
    // The successor's Host heard that it took over, from which a real Host removes the record and continues the chat.
    await until(() => Promise.resolve(existsSync(join(home, TOOK_OVER_MARKER))), 10_000, 'the successor\'s Host to hear it took over')
  })

  it('leaves the record to this process\'s Host on V1, which boots again, when the update rolls back automatically', async () => {
    const home = await setUp({ disabled: ['@scope/plugin'] })
    const running = await start(home)
    const writer = readHomeLock(runDirectory(home, PROFILE))?.startId
    const chat = pausingChat(running, home)

    expect(final(await sendHomeRequest(home, PROFILE, { op: 'update.apply', args: { reportId: await prepare(home), wait: 'pause', dataCopy: false } }))).toEqual({ ok: true, outcome: 'rolled-back', reason: 'HEALTH_CHECK_FAILED', criterion: 'H3-only-named-disabled' })

    // The Host booted again runs V1 under the writer's start id, which the record names with V1: it continues the chat.
    expect(running.hosts.booted).toHaveLength(2)
    expect(readPointer(home, 'current')).toBe(V1)
    expect(readHomeLock(runDirectory(home, PROFILE))?.startId).toBe(writer)
    expect(parseSuspendedChatsRecord(readFileSync(suspendedChatsPath(home, PROFILE), 'utf8'))).toMatchObject({ writer, writerVersion: V1, version: V2, chats: [CHAT] })
    // The failed successor never heard that it took over, so it continued nothing.
    expect(existsSync(join(home, TOOK_OVER_MARKER))).toBe(false)
    expect(chat.resumed).toEqual([])
  })

  it('continues the paused chat here and writes no record when the update is cancelled while it waits', async () => {
    const home = await setUp()
    const running = await start(home)
    const chat = pausingChat(running, home)
    // A helper's turn is not paused, so the update still waits for it.
    const helper = running.hosts.latest.chats.begin(() => {})

    const applying = sendHomeRequest(home, PROFILE, { op: 'update.apply', args: { reportId: await prepare(home), wait: 'pause', dataCopy: false } })
    await until(async () => (await status(home)).update?.phase === 'waiting', 10_000, 'waiting')
    await until(() => Promise.resolve(chat.recordAtPause() !== undefined), 10_000, 'the chat to pause')
    expect(final(await sendHomeRequest(home, PROFILE, { op: 'update.cancel' }))).toMatchObject({ ok: true })
    expect(final(await applying)).toEqual({ ok: true, outcome: 'aborted' })

    expect(chat.resumed).toEqual([[CHAT.id]])
    expect(existsSync(suspendedChatsPath(home, PROFILE))).toBe(false)
    expect(readPointer(home, 'current')).toBe(V1)
    expect(running.hosts.booted).toHaveLength(1)
    helper()
  })

  it('waits for running chats as drain does when the Host attached no suspender', async () => {
    const home = await setUp()
    const running = await start(home)
    const end = running.hosts.latest.chats.begin(() => {})
    const applying = sendHomeRequest(home, PROFILE, { op: 'update.apply', args: { reportId: await prepare(home), wait: 'pause', drainTimeoutS: 60, dataCopy: false } })
    await until(async () => (await status(home)).update?.phase === 'waiting', 10_000, 'waiting')
    expect(readPointer(home, 'current')).toBe(V1)
    end()
    expect(final(await applying)).toEqual({ ok: true, outcome: 'committed' })
    expect(existsSync(suspendedChatsPath(home, PROFILE))).toBe(false)
  })
})

describe('rollback with pause (L385)', TIMEOUT, () => {
  it('takes pause for a person\'s rollback, and with no chat running writes no record', async () => {
    const home = await setUp()
    const first = await start(home)
    expect(final(await sendHomeRequest(home, PROFILE, { op: 'update.apply', args: { reportId: await prepare(home), wait: 'pause', dataCopy: false } }))).toEqual({ ok: true, outcome: 'committed' })
    await until(async () => (await status(home).catch(() => undefined))?.runtime.running === V2, 30_000, 'the successor on V2')
    expect(first.exits).toEqual([0])
    const writer = readHomeLock(runDirectory(home, PROFILE))?.startId
    // A profile-only rollback runs the successor's Host again under its own start id.
    expect(final(await sendHomeRequest(home, PROFILE, { op: 'rollback', args: { wait: 'pause', profileOnly: true } }))).toMatchObject({ ok: true, outcome: 'rolled-back' })
    expect(readHomeLock(runDirectory(home, PROFILE))?.startId).toBe(writer)
    expect(existsSync(suspendedChatsPath(home, PROFILE))).toBe(false)
  })
})
