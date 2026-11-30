/**
 * The studio of a breakages home, as a person reaches it: the sign-in link `delorun open --print` prints, the page in
 * Chromium (Playwright, resolved from the tools package that depends on it), and the studio's own RPCs for a chat.
 *
 * @module breakages/studio
 */
import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'
import { signIn, type StudioClient } from '../../src/installed-smoke/studio.ts'
import { delorun, type BreakageHome } from './home.ts'

/**
 * The studio's sign-in link.
 * @param home - the home, running.
 * @returns the link.
 */
export async function studioLink(home: BreakageHome): Promise<string> {
  const printed = await delorun(home, ['open', '--print'], { timeoutMs: 60_000 })
  const link = /(https?:\/\/\S+)/u.exec(printed.stdout)?.[1]
  if (link === undefined) throw new Error(`delorun open --print printed no link (exit ${String(printed.status)}): ${printed.output.slice(-400)}`)
  return link
}

/**
 * Sign in to the studio's API.
 * @param home - the home, running.
 * @returns the client.
 */
export async function studioClient(home: BreakageHome): Promise<StudioClient> {
  return signIn(await studioLink(home))
}

/** What the page showed. */
export interface PageView {
  /** The page's visible text, cut. */
  readonly text: string
  /** Errors the page threw and console errors it logged. */
  readonly errors: readonly string[]
  /** Elements in the studio's root. */
  readonly rootChildren: number
  readonly screenshot: string
}

/**
 * Open the studio in Chromium and look at it after a wait.
 * @param home - the home, running.
 * @param waitMs - how long to wait after the load; the boot page's own recovery timer is 30 s.
 * @param name - the screenshot's name under the results folder.
 * @param link - the sign-in link, when it was read before a fault that stops `delorun open --print`.
 * @returns what the page showed.
 */
export async function viewPage(home: BreakageHome, waitMs: number, name: string, link?: string): Promise<PageView> {
  const require = createRequire(join(import.meta.dirname, '../../../tools/package.json'))
  const { chromium } = require('playwright') as typeof import('playwright')
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage()
    const errors: string[] = []
    page.on('pageerror', error => errors.push(`pageerror: ${error.message}`))
    page.on('console', (message) => { if (message.type() === 'error') errors.push(`console: ${message.text().slice(0, 300)}`) })
    await page.goto(link ?? await studioLink(home), { waitUntil: 'load', timeout: 60_000 })
    await page.waitForTimeout(waitMs)
    const screenshot = join(home.work, 'results', `${name}.png`)
    await page.screenshot({ path: screenshot })
    const text = (await page.evaluate(() => document.body.innerText)).replace(/\s+/gu, ' ').trim().slice(0, 600)
    const rootChildren = await page.evaluate(() => document.querySelector('#root, #app, body > div')?.childElementCount ?? 0)
    return { text, errors: errors.slice(0, 10), rootChildren, screenshot }
  } finally {
    await browser.close()
  }
}

/**
 * Create a chat and send it one message, as the studio does.
 * @param client - the signed-in client.
 * @param cwd - the chat's folder.
 * @param text - the message.
 * @returns the chat's id and what the prompt call answered, or the error it threw.
 */
export async function sendMessage(client: StudioClient, cwd: string, text: string): Promise<{ readonly sessionId: string, readonly answer: string }> {
  const created = await client.rpc('session/create', { request: { cwd } }) as { sessionId?: string }
  if (typeof created.sessionId !== 'string') throw new Error(`session/create answered ${JSON.stringify(created)}`)
  let answer: string
  try {
    answer = JSON.stringify(await client.rpc('session/prompt', { request: { requestId: randomUUID(), sessionId: created.sessionId, mode: 'queue', content: [{ type: 'text', text }] } }))
  } catch (error) {
    answer = `threw: ${error instanceof Error ? error.message : String(error)}`
  }
  return { sessionId: created.sessionId, answer }
}

/** A session log's file: the store writes `session.v4.jsonl.zstd` (one Zstandard frame per append), or plain `.jsonl`. */
const SESSION_LOG = /\.jsonl(\.zstd)?$/u

/**
 * The session log files under the home, oldest first by modification time.
 * @param home - the home.
 * @returns the log files' paths.
 */
export function sessionLogs(home: BreakageHome): string[] {
  const found: string[] = []
  const walk = (directory: string, depth: number): void => {
    if (depth > 6 || !existsSync(directory)) return
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name)
      if (entry.isDirectory()) walk(path, depth + 1)
      else if (SESSION_LOG.test(entry.name)) found.push(path)
    }
  }
  walk(join(home.paths.delorun, 'sessions'), 0)
  return found.sort((a, b) => statSync(a).mtimeMs - statSync(b).mtimeMs)
}

/**
 * A session log's text, decompressed when it is a Zstandard log.
 * @param path - the log file.
 * @returns its JSONL text.
 */
export function readLog(path: string): string {
  const bytes = readFileSync(path)
  return path.endsWith('.zstd') ? zstdDecompressSync(bytes).toString('utf8') : bytes.toString('utf8')
}

/**
 * The event types of a session log, in order, with an error event's message.
 * @param path - the log file.
 * @returns one short line per event.
 */
export function eventSummary(path: string): string[] {
  return readLog(path).split('\n').filter(line => line !== '').map((line) => {
    try {
      const event = JSON.parse(line) as { type?: string, payload?: { message?: string, error?: { message?: string, code?: string } } }
      const error = event.payload?.error?.message ?? event.payload?.message
      return `${event.type ?? '?'}${error === undefined ? '' : `: ${String(error).slice(0, 160)}`}`
    } catch {
      // A line that does not parse is itself what a damaged log shows.
      return `unparseable: ${line.slice(0, 80)}`
    }
  })
}
