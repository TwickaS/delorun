/**
 * Two faults that need a model, played by stand-ins on {@link MODEL_PORT}:
 *
 * - `invalid-key`: the provider no longer accepts the home's key (an expired or revoked key). A stand-in of its own
 *   answers 401 with an authentication error to every key. `plant` keeps the chat stores and records the fault;
 *   `exercise` sends one message, waits for that chat's turn to end, and reads its log and page; `undo` puts the chat
 *   stores back.
 * - `damaged-chat`: a chat's log on disk is damaged in the middle. `plant` starts the home, holds one exchange with the
 *   stand-in, stops it, and cuts one committed event line in half; `exercise` lists the chats and reads the damaged one.
 *   `undo` puts the chats and their stores back as they were before the plant.
 *
 * @module breakages/faults/model
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { startMockLlmServer, type MockLlmServer } from '@deepseek-ai/dsh-llm-mock-server'
import type { Fault } from '../fault.ts'
import { delorun, MODEL_PORT, stopHome, tail, type BreakageHome } from '../home.ts'
import { keep, keepFolders, kept, restoreFolders, writeThrough } from '../stash.ts'
import { eventSummary, readLog, sendMessage, sessionLogs, studioClient } from '../studio.ts'

/** What the stand-in answers a chat with. */
export const STAND_IN_REPLY = 'The stand-in model answers.'

/**
 * Serve the stand-in model.
 * @param apiKey - the only key it accepts; any key when undefined.
 * @returns the server.
 */
export function serveStandInModel(apiKey?: string): Promise<MockLlmServer> {
  return startMockLlmServer({ host: '127.0.0.1', port: MODEL_PORT, sequence: ['success'], repeatLast: true, successText: STAND_IN_REPLY, ...apiKey === undefined ? {} : { apiKey } })
}

/** Wait until a session log's newest event looks like a turn's end, or the time runs out. */
async function settled(path: () => string | undefined, waitMs: number): Promise<void> {
  const until = Date.now() + waitMs
  while (Date.now() < until) {
    const file = path()
    if (file !== undefined && /"type":"turn\/end"/u.test(readLog(file))) return
    await new Promise(wait => setTimeout(wait, 500))
  }
}

/** A provider that refuses every key, and what reached it. */
interface RefusingModel {
  /** Connections, requests, requests read to their end and refused, requests aborted, and the first request's line. */
  readonly seen: () => string
  readonly close: () => Promise<void>
}

/**
 * Serve a provider that refuses every key with 401 and an authentication error, as DeepSeek's Messages API answers a
 * revoked key. It reads each request to its end first, as a provider does: upstream's mock answers 401 before it reads
 * the body, which breaks the upload of a turn's large request, so the adapter reports a transport failure instead.
 * @returns the server.
 */
async function serveRefusingModel(): Promise<RefusingModel> {
  const count = { connections: 0, requests: 0, refused: 0, aborted: 0, first: '' }
  const server = createServer((request, response) => {
    count.requests += 1
    if (count.first === '') count.first = `${request.method ?? '?'} ${request.url ?? '?'} ${request.headers['content-type'] ?? ''}`
    request.on('aborted', () => { count.aborted += 1 })
    request.resume()
    request.on('end', () => {
      count.refused += 1
      response.writeHead(401, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: { message: 'Authentication Fails, Your api key: ****0000 is invalid', type: 'authentication_error', param: null, code: 'invalid_request_error' } }))
    })
  })
  server.on('connection', () => { count.connections += 1 })
  await new Promise<void>((settle, fail) => {
    server.once('error', fail)
    server.listen(MODEL_PORT, '127.0.0.1', () => settle())
  })
  return {
    seen: () => `${String(count.connections)} connection(s), ${String(count.requests)} request(s), ${String(count.refused)} refused with 401, ${String(count.aborted)} aborted; first: ${count.first || 'none'}`,
    close: () => new Promise<void>((settle) => { server.closeAllConnections(); server.close(() => settle()) }),
  }
}

/**
 * The log of one chat: its folder is named after the chat's id. Waiting on the newest log instead would match an earlier
 * chat's finished turn before the new chat has written anything.
 */
function chatLog(home: BreakageHome, sessionId: string): string | undefined {
  return sessionLogs(home).find(path => path.split('/').at(-2) === sessionId)
}


function markerFault(id: string): { marker: (home: BreakageHome) => string } {
  return { marker: home => join(home.stash, `${id}.json`) }
}

const invalid = markerFault('invalid-key')

export const invalidKey: Fault = {
  id: 'invalid-key',
  summary: 'the model provider no longer accepts the home\'s key and answers 401',
  plant(home) {
    mkdirSync(home.stash, { recursive: true, mode: 0o700 })
    keepFolders(home, 'invalid-key', CHAT_FOLDERS)
    writeFileSync(invalid.marker(home), JSON.stringify({ provider: 'refuses the home\'s key' }))
    return Promise.resolve()
  },
  check(home) {
    const present = existsSync(invalid.marker(home))
    return Promise.resolve({ present, detail: present ? 'the stand-in provider refuses the home\'s key' : 'the stand-in provider accepts the home\'s key' })
  },
  undo(home) {
    restoreFolders(home, 'invalid-key')
    rmSync(invalid.marker(home), { force: true })
    return Promise.resolve()
  },
  async exercise(home) {
    const model = await serveRefusingModel()
    try {
      const client = await studioClient(home)
      const sent = await sendMessage(client, home.paths.home, 'Say hello.')
      await settled(() => chatLog(home, sent.sessionId), 60_000)
      const log = chatLog(home, sent.sessionId)
      let page: string
      try {
        page = JSON.stringify(await client.rpc('session/page', { request: { address: { kind: 'session', sessionId: sent.sessionId }, maxMessages: 20 } })).slice(0, 1500)
      } catch (error) {
        page = `threw: ${error instanceof Error ? error.message.slice(0, 400) : String(error)}`
      }
      return [
        `prompt answered: ${sent.answer.slice(0, 300)}`,
        `stand-in provider saw: ${model.seen()}`,
        `chat log: ${log === undefined ? 'none' : eventSummary(log).slice(-12).join(' | ')}`,
        `turn end: ${log === undefined ? 'none' : readLog(log).split('\n').filter(line => line.includes('"type":"turn/end"')).at(-1)?.slice(0, 400) ?? 'none'}`,
        `chat page: ${page}`,
      ].join('\n')
    } finally {
      await model.close()
    }
  },
}

/** Zstandard's frame magic number as it sits in a file. */
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

/**
 * Split a Zstandard session log into its frames (the store appends one per commit). A magic number can occur inside
 * compressed bytes, so a frame ends at the first later magic number, or the file's end, up to which it decompresses alone.
 * @param bytes - the log file's bytes.
 * @returns the frames, in order.
 */
export function zstdFrames(bytes: Buffer): Buffer[] {
  const starts: number[] = []
  for (let at = bytes.indexOf(ZSTD_MAGIC); at !== -1; at = bytes.indexOf(ZSTD_MAGIC, at + 1)) starts.push(at)
  if (starts[0] !== 0) throw new Error('the log does not start with a Zstandard frame')
  const frames: Buffer[] = []
  let start = 0
  while (start < bytes.length) {
    const ends = [...starts.filter(at => at > start), bytes.length]
    const end = ends.find((candidate) => {
      try {
        zstdDecompressSync(bytes.subarray(start, candidate))
        return true
      } catch {
        // Not a whole frame yet: the next magic number lies inside this frame's compressed bytes.
        return false
      }
    })
    if (end === undefined) throw new Error(`no whole Zstandard frame starts at byte ${String(start)}`)
    frames.push(bytes.subarray(start, end))
    start = end
  }
  return frames
}

/**
 * Cut one committed event line of a session log in half, as a torn or damaged write leaves it. In a Zstandard log, the
 * middle frame that holds a line is decompressed, its middle line cut, and the frame compressed again; the other frames
 * keep their bytes.
 * @param path - the log file.
 * @returns which line was cut.
 */
export function cutOneEvent(path: string): string {
  const cut = (text: string): { text: string, line: string } | undefined => {
    const lines = text.split('\n')
    const filled = lines.flatMap((line, index) => (line === '' ? [] : [index]))
    if (filled.length === 0) return undefined
    const target = filled[Math.floor(filled.length / 2)]!
    const line = lines[target]!
    lines[target] = line.slice(0, Math.floor(line.length / 2))
    return { text: lines.join('\n'), line: line.slice(0, 60) }
  }
  if (!path.endsWith('.zstd')) {
    const done = cut(readFileSync(path, 'utf8'))
    if (done === undefined) throw new Error(`${path} holds no event`)
    writeThrough(path, done.text)
    return done.line
  }
  const frames = zstdFrames(readFileSync(path))
  if (frames.length < 3) throw new Error(`${path} holds ${String(frames.length)} frame(s), too few to damage one in the middle`)
  const order = [...frames.keys()].slice(1).sort((a, b) => Math.abs(a - frames.length / 2) - Math.abs(b - frames.length / 2))
  for (const index of order) {
    const done = cut(zstdDecompressSync(frames[index]!).toString('utf8'))
    if (done === undefined) continue
    frames[index] = zstdCompressSync(Buffer.from(done.text, 'utf8'))
    writeThrough(path, Buffer.concat(frames))
    return `frame ${String(index + 1)} of ${String(frames.length)}: ${done.line}`
  }
  throw new Error(`${path} has no frame with an event to cut`)
}

const DAMAGED = 'damaged-chat'

/** The chat stores a damaged-chat plant changes, relative to the Delorun home. */
const CHAT_FOLDERS = ['sessions', 'storages', 'attachments', 'cache']

export const damagedChat: Fault = {
  id: DAMAGED,
  summary: 'a chat\'s log on disk has one committed event cut in half',
  async plant(home) {
    keepFolders(home, DAMAGED, CHAT_FOLDERS)
    const model = await serveStandInModel()
    let path: string | undefined
    try {
      const started = await delorun(home, ['start'], { timeoutMs: 300_000 })
      if (started.status !== 0) throw new Error(`${DAMAGED}: the home did not start for the plant:\n${tail(started.output)}`)
      const client = await studioClient(home)
      const sent = await sendMessage(client, home.paths.home, 'Say hello.')
      await settled(() => chatLog(home, sent.sessionId), 60_000)
      path = chatLog(home, sent.sessionId)
    } finally {
      await stopHome(home)
      await model.close()
    }
    if (path === undefined) throw new Error(`${DAMAGED}: the exchange left no chat log`)
    keep(home, `${DAMAGED}-log`, path)
    writeFileSync(join(home.stash, `${DAMAGED}.path`), path)
    writeFileSync(join(home.stash, `${DAMAGED}.cut`), cutOneEvent(path))
  },
  check(home) {
    const present = kept(home, `${DAMAGED}-log`)
    const path = existsSync(join(home.stash, `${DAMAGED}.path`)) ? readFileSync(join(home.stash, `${DAMAGED}.path`), 'utf8') : undefined
    return Promise.resolve({ present, detail: present ? `${String(path)} has a cut line` : 'no damaged chat log' })
  },
  undo(home) {
    restoreFolders(home, DAMAGED)
    rmSync(join(home.stash, `${DAMAGED}-log.json`), { force: true })
    rmSync(join(home.stash, `${DAMAGED}.path`), { force: true })
    rmSync(join(home.stash, `${DAMAGED}.cut`), { force: true })
    return Promise.resolve()
  },
  async exercise(home) {
    const path = readFileSync(join(home.stash, `${DAMAGED}.path`), 'utf8')
    const sessionId = path.split('/').at(-2)!
    const client = await studioClient(home)
    const lines: string[] = []
    for (const [method, args] of [
      ['session/list', { _request: {} }],
      ['session/page', { request: { address: { kind: 'session', sessionId }, maxMessages: 20 } }],
    ] as const) {
      try {
        lines.push(`${method}: ${JSON.stringify(await client.rpc(method, args)).slice(0, 400)}`)
      } catch (error) {
        lines.push(`${method} threw: ${error instanceof Error ? error.message.slice(0, 400) : String(error)}`)
      }
    }
    lines.push(`chat log now: ${eventSummary(path).join(' | ').slice(0, 600)}`)
    return lines.join('\n')
  },
}
