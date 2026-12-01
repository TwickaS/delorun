/**
 * A turn Delorun's restart paused and the new Host continued (issue #282, L385), in a profile that mounts
 * `@delorun/bundle-local`: the chat shows it as one turn, with each step's reply once and one line between the steps
 * before and after the restart, and the same turn that never paused shows no line. Zero model calls: both chats are
 * written into the scaffold's session store before the page opens, as the session log holds them after a restart, so
 * this checks the studio's drawing of that log; a real restart that pauses chats joins once the restart's pause lands.
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, type Page } from 'playwright'
import { expect, it, onTestFailed, onTestFinished } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { createAssistantMessage, createSystemMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { startMockLlmServer } from '@deepseek-ai/dsh-llm-mock-server'
import { SESSION_FORMAT_VERSION, Session, SessionId, type SessionEvent, type SessionHeader } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
// Carries the session/title event declaration into the fixture builder.
import type {} from '@deepseek-ai/dsh-session-title'
import { launchWebScaffold, webSnapshotMode, type WebScaffold } from './scaffold.ts'
import { acknowledgeDelorunNotice, expandTurnProcesses, newEnglishPage, saveFailureShot } from './support.ts'

const REPO = fileURLToPath(new URL('../../../', import.meta.url))
const BUNDLE_LOCAL = join(REPO, 'delorun/packages/bundle-local')
const ASK = 'Fix the failing test in the parser.'
const BEFORE = 'The parser drops the last token; reading the tokenizer next.'
const AFTER = 'Fixed the tokenizer; the parser test passes now.'
const LINE = 'Paused while Delorun restarted, then continued.'

const text = (value: string): { type: 'text'; text: string }[] => [{ type: 'text', text: value }]

/**
 * One turn of two steps. Continued, the restart paused it after its first step, which leaves the turn open with no
 * `turn/end`, and the new Host's first request of step 2 logs its header with the reason `resume`. Uninterrupted, the
 * same step's request header is unchanged and not logged again.
 * @param session - the Session being built.
 * @param continued - whether the turn went on after a restart.
 */
function appendTurn(session: Session, continued: boolean): void {
  const source = { provider: 'deepseek-official', model: 'deepseek-v4-flash' }
  session.append('turn/start', { turn: 1 })
  session.append('step/start', { turn: 1, step: 1 })
  session.append('system/message', { turn: 1, step: 1, message: createSystemMessage('Synthetic system prompt.') }, { surfaceOp: 'append' })
  const user = session.append('user/message', createUserMessage({ content: text(ASK), source: { kind: 'user' } }), { surfaceOp: 'append' })
  session.append('session/title', { title: ASK, messageSeqs: [user.seq], source: { kind: 'fallback' } })
  session.append('request/header', { header: { config: source }, reason: 'initial' })
  session.append('assistant/message', {
    stream: [], turn: 1, step: 1, message: createAssistantMessage({ content: text(BEFORE), source }),
    usage: { inputTokens: 100, outputTokens: 20 },
  }, { surfaceOp: 'append' })
  session.append('step/end', { turn: 1, step: 1 })
  session.append('step/start', { turn: 1, step: 2 })
  if (continued) session.append('request/header', { header: { config: source }, reason: 'resume' })
  session.append('assistant/message', {
    stream: [], turn: 1, step: 2, message: createAssistantMessage({ content: text(AFTER), source }),
    usage: { inputTokens: 140, outputTokens: 20 },
  }, { surfaceOp: 'append' })
  session.append('step/end', { turn: 1, step: 2 })
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
}

/**
 * Write one detached Session through the shipped JSONL provider into the scaffold's store.
 * @param scaffold - the booted scaffold whose persistence receives the chat.
 * @param meta - the chat's header.
 * @param events - the chat's events.
 */
async function persist(scaffold: WebScaffold, meta: SessionHeader, events: readonly SessionEvent[]): Promise<void> {
  const seeder = new Context()
  try {
    await seeder.plugin(JsonlSessionPersistence, { root: scaffold.persistenceRoot })
    const handle = await seeder.sessionPersistence.create(meta)
    await handle.append(events)
    await handle.close()
  } finally {
    await seeder.fiber.dispose()
  }
}

/**
 * Seed the continued chat and the same turn uninterrupted.
 * @param scaffold - the booted scaffold.
 * @returns the chats' ids.
 */
async function seedChats(scaffold: WebScaffold): Promise<{ readonly continued: SessionId; readonly uninterrupted: SessionId }> {
  const now = Date.now()
  const chats = { continued: SessionId('restart-continued'), uninterrupted: SessionId('restart-uninterrupted') }
  for (const [index, [name, id]] of Object.entries(chats).entries()) {
    const session = Session.create(id)
    appendTurn(session, name === 'continued')
    const meta: SessionHeader = {
      version: SESSION_FORMAT_VERSION, id, createdAt: now - 120_000 + index, cwd: scaffold.workspaceCwd,
      isSeeded: false, delegationDepth: 0,
    }
    await persist(scaffold, meta, session.snapshotEvents())
  }
  return chats
}

/**
 * Open a chat from the sidebar.
 * @param page - the page under test.
 * @param id - the chat's id.
 */
async function openChat(page: Page, id: SessionId): Promise<void> {
  const row = page.locator(`[data-row-key="session:${id}"]`)
  const folder = page.locator('[data-row-key="workspace:"]')
  await folder.waitFor({ timeout: 30_000 })
  await expect.poll(async () => {
    if (await row.isVisible()) return true
    if (await folder.getAttribute('aria-expanded') === 'false') await folder.click({ timeout: 2_000 }).catch(() => undefined)
    return false
  }, { timeout: 30_000 }).toBe(true)
  await row.click({ timeout: 15_000 })
  await expect.poll(() => row.getAttribute('aria-selected'), { timeout: 15_000 }).toBe('true')
}

it.skipIf(webSnapshotMode() === 'record')('shows a continued turn as one turn with each reply once and a line where the restart was', async () => {
  const root = await mkdtemp(join(tmpdir(), 'delorun-restart-continued-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const originalHome = process.env.DELORUN_HOME
  process.env.DELORUN_HOME = join(root, 'delorun-home')
  onTestFinished(() => {
    if (originalHome === undefined) Reflect.deleteProperty(process.env, 'DELORUN_HOME')
    else process.env.DELORUN_HOME = originalHome
  })
  await mkdir(process.env.DELORUN_HOME, { recursive: true })
  const server = await startMockLlmServer({ sequence: ['success'], repeatLast: true, successText: 'UNUSED' })
  onTestFinished(() => server.close())
  const key = credentialRef('DELORUN_RESTART_CONTINUED_BROWSER_KEY')
  const overlay = join(root, 'restart-continued.yml')
  await writeFile(overlay, JSON.stringify([
    { id: 'llm-deepseek', config: { baseURL: server.baseURL, apiKeyEnv: key } },
    { id: 'agent-default-model', config: { provider: 'deepseek-official', model: 'deepseek-v4-flash' } },
    { id: 'delorun-update-gate', config: { holdUntilChecked: false } },
  ]))
  const scaffold = await launchWebScaffold({
    deepSeekMissingCredential: true, extraOverlayPath: overlay,
    profile: { packages: [{ dir: BUNDLE_LOCAL, enabled: true }] },
  })
  onTestFinished(() => scaffold.close())
  await scaffold.ctx.credentials.set(key, 'restart-continued-browser-test-key')
  const chats = await seedChats(scaffold)
  const browser = await chromium.launch()
  onTestFinished(() => browser.close())
  const page = await newEnglishPage(browser)
  await page.setViewportSize({ width: 1440, height: 900 })
  onTestFailed(() => saveFailureShot(page, 'web-e2e-delorun-restart-continued'))
  await page.goto(scaffold.authenticatedUrl)
  await acknowledgeDelorunNotice(page)

  await openChat(page, chats.continued)
  const line = page.locator('[data-restart-continued]')
  await line.first().waitFor({ timeout: 15_000 })
  await expandTurnProcesses(page)
  await expect.poll(() => line.count(), { timeout: 10_000 }).toBe(1)
  expect(await line.getAttribute('data-restart-continued')).toBe('1.2')
  expect(await line.textContent()).toBe(LINE)
  // One turn, each reply once: the restart adds no turn and repeats no text.
  expect(await page.locator('[data-turn-tail]').count()).toBe(1)
  expect(await page.getByText(BEFORE, { exact: true }).count()).toBe(1)
  expect(await page.getByText(AFTER, { exact: true }).count()).toBe(1)
  // The line sits between the reply before the restart and the reply after it.
  const order = await page.evaluate(([before, after]) => {
    const all = [...document.querySelectorAll('body *')]
    const at = (match: (node: Element) => boolean): number => all.findIndex(match)
    return [
      at(node => node.children.length === 0 && node.textContent === before),
      at(node => node.hasAttribute('data-restart-continued')),
      at(node => node.children.length === 0 && node.textContent === after),
    ]
  }, [BEFORE, AFTER])
  expect(order[0]).toBeGreaterThanOrEqual(0)
  expect(order).toEqual([...order].sort((left, right) => left - right))

  await openChat(page, chats.uninterrupted)
  await page.getByText(AFTER, { exact: true }).first().waitFor({ timeout: 15_000 })
  expect(await page.locator('[data-restart-continued]').count()).toBe(0)
  expect(await page.locator('[data-turn-tail]').count()).toBe(1)
})
