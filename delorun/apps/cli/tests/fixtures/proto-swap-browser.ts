/**
 * Stage 1 `swap` prototype (proto/swap, never main): the browser half. Signs in to a running studio with a one-time
 * link, types a draft into the composer, then swaps `@deepseek-ai/dsh-client-ui-chat`'s client half into the open page
 * through client-hmr: each run adds a console marker to its client entry, rebuilds that one package's client bundle,
 * and waits for the page to run the new code. Records the build, the time until the page ran it, whether the page
 * reloaded and whether the draft survived. Then times full page reloads, which is how a shell change reaches the page.
 *
 * Usage: `node --import tsx/esm proto-swap-browser.ts <sign-in link> [--runs N]`; prints one JSON line per measurement.
 *
 * @module @delorun/cli/tests/fixtures/proto-swap-browser
 */
import { execFile } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { pathToFileURL } from 'node:url'

const REPO = join(import.meta.dirname, '..', '..', '..', '..', '..')
// PROTO_CLIENT picks the swapped client package: ui-chat by default; ui-conversation owns the composer, so swapping it
// shows whether a swapped plugin's own React state (the draft) survives.
const CHAT_DIR = process.env.PROTO_CLIENT ?? 'packages/client/ui-chat'
const CHAT_ENTRY = join(REPO, CHAT_DIR, 'src', 'client', 'index.ts')
const DRAFT = 'draft kept across the swap?'
const run = promisify(execFile)
const emit = (record: Record<string, unknown>): void => { process.stdout.write(`${JSON.stringify(record)}\n`) }
const now = (): number => performance.now()
const link = process.argv[2] ?? ''
const runsAt = process.argv.indexOf('--runs')
const RUNS = runsAt > 0 ? Number(process.argv[runsAt + 1]) : 6

/**
 * Rebuild one package's client half: its client TypeScript project, then tsdown's client face for that package.
 * @returns the milliseconds of each step.
 */
async function rebuildClient(dir: string): Promise<{ tscMs: number, bundleMs: number }> {
  const t0 = now()
  await run(join(REPO, 'node_modules/.bin/tsc'), ['-b', join(REPO, dir, 'tsconfig.client.json')], { cwd: REPO })
  const t1 = now()
  await run(join(REPO, 'node_modules/.bin/tsdown'), ['--config-loader', 'native', '--env.DSH_BUILD_FACE', 'client', '--filter', dir], { cwd: REPO })
  return { tscMs: t1 - t0, bundleMs: now() - t1 }
}

// Playwright is a dependency of the tools app, not of the CLI.
const { chromium } = await import(pathToFileURL(join(REPO, 'delorun/apps/tools/node_modules/playwright/index.mjs')).href) as typeof import('playwright')
const original = readFileSync(CHAT_ENTRY, 'utf8')
const browser = await chromium.launch()
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  const markers = new Map<string, number>()
  const pageErrors: string[] = []
  page.on('console', (message) => {
    const match = /^\[swap\] (\S+)/.exec(message.text())
    if (match?.[1] !== undefined) markers.set(match[1], now())
    if (message.type() === 'error') pageErrors.push(message.text().slice(0, 300))
  })
  page.on('pageerror', (error) => { pageErrors.push(`pageerror: ${error.message.slice(0, 300)}`) })
  const origin = new URL(link).origin
  await page.goto(origin)
  await page.evaluate((target) => { location.href = target }, link)
  await page.waitForLoadState('networkidle')
  await page.waitForTimeout(2000)
  // A first-run guide can cover the chat: record what is on screen, then close it through its own buttons, so the draft
  // reaches the composer and the swapped plugin renders.
  const dialogs = async (): Promise<string[]> => page.evaluate(() => [...document.querySelectorAll('[role="dialog"], [aria-modal="true"]')]
    .map(dialog => `${dialog.getAttribute('aria-label') ?? ''} | ${[...dialog.querySelectorAll('button')].map(button => button.textContent?.trim() ?? '').join(' / ')}`))
  const shot = process.env.PROTO_SHOT
  if (shot !== undefined) await page.screenshot({ path: `${shot}-before.png` })
  const before = await dialogs()
  const dismissed: string[] = []
  for (let attempt = 0; attempt < 4 && (await dialogs()).length > 0; attempt++) {
    const button = page.locator('[role="dialog"] button, [aria-modal="true"] button')
      .filter({ hasText: /skip|close|later|not now|dismiss|got it|done|跳过|关闭|稍后|知道了|完成/i }).first()
    if (await button.count() === 0) { await page.keyboard.press('Escape'); dismissed.push('Escape') } else { dismissed.push((await button.textContent())?.trim() ?? ''); await button.click({ timeout: 5000 }).catch(() => undefined) }
    await page.waitForTimeout(500)
  }
  if (shot !== undefined) await page.screenshot({ path: `${shot}-after.png` })
  emit({ part: 'guide', before, dismissed, after: await dialogs() })
  // The composer is a Lexical editor; the first-run guide may cover it, so it is focused rather than clicked.
  const composer = page.locator('[data-composer-input="true"]').first()
  const hasComposer = await composer.count() > 0
  if (hasComposer) {
    // Typed through the editor's input path; the first-run guide's overlay would take keyboard events.
    await composer.evaluate((element, text) => { (element as HTMLElement).focus(); document.execCommand('insertText', false, text) }, DRAFT)
    if ((await composer.textContent())?.includes(DRAFT) !== true) { await composer.focus(); await page.keyboard.insertText(DRAFT) }
    await page.waitForTimeout(300)
  }
  const draftOf = async (): Promise<string | undefined> => hasComposer ? await composer.textContent({ timeout: 5000 }).catch(() => undefined) ?? undefined : undefined
  emit({ part: 'browser', signedIn: page.url().startsWith(origin), hasComposer, draft: await draftOf() })
  // A page reload drops this value; a hot swap keeps it.
  await page.evaluate(() => { Reflect.set(window, 'swapProbe', 'page not reloaded') })
  // Tag DOM nodes; a node still in the document after a swap was not remounted, so its component kept its state.
  const tag = async (): Promise<number> => page.evaluate(() => {
    const nodes = [document.querySelector('[data-composer-input="true"]'), document.querySelector('main'), document.querySelector('#root > *, body > div > *')]
      .filter((node): node is Element => node !== null)
    Reflect.set(window, 'swapNodes', nodes)
    return nodes.length
  })
  const kept = async (): Promise<boolean[]> => page.evaluate(() => {
    const nodes = Reflect.get(window, 'swapNodes') as Element[] | undefined
    return (nodes ?? []).map(node => document.contains(node))
  })
  for (let index = 0; index < RUNS; index++) {
    const marker = `${String(Date.now())}-${String(index)}`
    const tagged = await tag()
    // Count the DOM nodes the swap removes and adds: how much of the page re-renders.
    await page.evaluate(() => {
      const counts = { removed: 0, added: 0 }
      Reflect.set(window, 'swapCounts', counts)
      const observer = new MutationObserver((records) => { for (const record of records) { counts.removed += record.removedNodes.length; counts.added += record.addedNodes.length } })
      observer.observe(document.body, { childList: true, subtree: true })
      Reflect.set(window, 'swapObserver', observer)
    })
    const t0 = now()
    writeFileSync(CHAT_ENTRY, `${original}\nconsole.info('[swap] ${marker}')\n`)
    const build = await rebuildClient(CHAT_DIR)
    const built = now()
    const deadline = built + 30_000
    while (!markers.has(marker) && now() < deadline) await page.waitForTimeout(10)
    const ran = markers.get(marker)
    await page.waitForTimeout(500)
    const mutations = await page.evaluate(() => { (Reflect.get(window, 'swapObserver') as MutationObserver).disconnect(); return Reflect.get(window, 'swapCounts') as { removed: number, added: number } })
    // Whether a composer is in the page again, and after how long: a swapped plugin remounts its components.
    const composerSince = now()
    const composerBack = await page.locator('[data-composer-input="true"]').first().waitFor({ state: 'attached', timeout: 10_000 }).then(() => now() - composerSince, () => undefined)
    if (shot !== undefined && index === 0) await page.screenshot({ path: `${shot}-swap.png` })
    const errors = pageErrors.splice(0)
    emit({
      part: 'ui-chat-swap', run: index, ...build,
      swapMs: ran === undefined ? undefined : Math.max(0, ran - built), editToLiveMs: ran === undefined ? undefined : ran - t0,
      pageReloaded: await page.evaluate(() => Reflect.get(window, 'swapProbe') !== 'page not reloaded'),
      draftKept: (await draftOf())?.includes(DRAFT), draftNow: await composer.textContent({ timeout: 1000 }).catch(() => 'no composer'), composerBackMs: composerBack, pageErrors: errors,
      tagged, nodesKept: await kept(), domRemoved: mutations.removed, domAdded: mutations.added,
    })
  }
  // The shell has no hot reload: a changed shell reaches an open page only by reloading it.
  for (let index = 0; index < RUNS; index++) {
    const t0 = now()
    // The page holds open event streams, so it never goes network-idle; the load event and the composer mark it ready.
    await page.reload({ waitUntil: 'load' })
    const loaded = now()
    await composer.waitFor({ state: 'attached', timeout: 30_000 }).catch(() => undefined)
    emit({ part: 'page-reload', run: index, loadMs: loaded - t0, composerMs: now() - t0, draftKept: (await draftOf())?.includes(DRAFT) })
  }
} catch (error) {
  emit({ part: 'browser', failed: error instanceof Error ? error.stack : String(error) })
} finally {
  writeFileSync(CHAT_ENTRY, original)
  await rebuildClient(CHAT_DIR).catch(() => undefined)
  await browser.close()
}
