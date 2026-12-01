/**
 * Stage 1 demo (proto/carry only): the `swap` prototype made visible. Against a studio started from a `proto/swap`
 * checkout in a throwaway home, it signs in, closes the first-run guide, types a draft into the composer, then changes
 * the sidebar's "No chats yet" text in `@delorun/plugin-sidebar`, rebuilds only that package's browser half and waits for
 * the open page to show the new text through client-hmr, with no reload. It records a video and three screenshots and
 * prints one JSON line of timings. A small label in the page's corner names each step; it is the demo's, not the product's.
 *
 * Usage: `node --import tsx/esm swap-browser.ts <checkout> <sign-in link> <out dir>`
 *
 * @module @delorun/tools/carry/demo/swap-browser
 */
import { execFile } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

const [checkout, link, out] = process.argv.slice(2)
if (checkout === undefined || link === undefined || out === undefined) throw new Error('usage: swap-browser.ts <checkout> <sign-in link> <out dir>')
const PACKAGE = join(checkout, 'delorun/packages/plugin-sidebar')
const LOCALES = join(PACKAGE, 'src/client/locales.ts')
const BEFORE = '\'empty.none\': \'No chats yet\','
const NEW_TEXT = 'No chats yet (swapped in live)'
const DRAFT = 'This draft is typed before the swap.'
const run = promisify(execFile)
const now = (): number => performance.now()

/**
 * Rebuild the sidebar's browser half only: its client TypeScript project, then tsdown's client face.
 * @returns the milliseconds of each step.
 */
async function rebuild(): Promise<{ tscMs: number, bundleMs: number }> {
  const t0 = now()
  await run(join(checkout, 'node_modules/.bin/tsc'), ['-b', 'tsconfig.client.json'], { cwd: PACKAGE })
  const t1 = now()
  await run(join(checkout, 'node_modules/.bin/tsdown'), ['--config-loader', 'native', '--env.DSH_BUILD_FACE', 'client'], { cwd: PACKAGE })
  return { tscMs: t1 - t0, bundleMs: now() - t1 }
}

const { chromium } = await import(pathToFileURL(join(checkout, 'delorun/apps/tools/node_modules/playwright/index.mjs')).href) as typeof import('playwright')
const original = readFileSync(LOCALES, 'utf8')
if (!original.includes(BEFORE)) throw new Error(`${LOCALES} has no ${BEFORE}`)
const browser = await chromium.launch()
const size = { width: 1280, height: 800 }
const context = await browser.newContext({ viewport: size, recordVideo: { dir: out, size } })
try {
  const page = await context.newPage()
  const label = async (text: string): Promise<void> => page.evaluate((value) => {
    let node = document.getElementById('demo-label')
    if (node === null) {
      node = document.createElement('div')
      node.id = 'demo-label'
      node.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:99999;background:#16181d;color:#fff;font:600 18px system-ui;padding:10px 14px;border-radius:8px;opacity:.92'
      document.body.append(node)
    }
    node.textContent = `demo: ${value}`
  }, text)
  await page.goto(new URL(link).origin)
  await page.evaluate((target) => { location.href = target }, link)
  await page.waitForLoadState('networkidle')
  await page.waitForTimeout(1500)
  for (let attempt = 0; attempt < 4; attempt++) {
    const button = page.locator('[role="dialog"] button, [aria-modal="true"] button').filter({ hasText: /later|skip|close|not now|done/i }).first()
    if (await button.count() === 0) break
    await button.click({ timeout: 5000 }).catch(() => undefined)
    await page.waitForTimeout(500)
  }
  const composer = page.locator('[data-composer-input="true"]').first()
  await composer.evaluate((element, text) => { (element as HTMLElement).focus(); document.execCommand('insertText', false, text) }, DRAFT)
  await page.evaluate(() => { Reflect.set(window, 'demoProbe', 'page not reloaded') })
  await label('studio open, draft typed')
  await page.waitForTimeout(2000)
  await page.screenshot({ path: join(out, '1-before.png') })
  await label('editing plugin-sidebar and rebuilding its browser half…')
  await page.waitForTimeout(800)
  const t0 = now()
  writeFileSync(LOCALES, original.replace(BEFORE, `'empty.none': '${NEW_TEXT}',`))
  const build = await rebuild()
  const built = now()
  await page.getByText(NEW_TEXT).first().waitFor({ timeout: 30_000 })
  const shown = now()
  await page.screenshot({ path: join(out, '2-swapped.png') })
  const reloaded = await page.evaluate(() => Reflect.get(window, 'demoProbe') !== 'page not reloaded')
  const draft = await composer.textContent()
  await label(`swapped in ${((shown - t0) / 1000).toFixed(1)} s · no reload · draft kept: ${draft?.includes(DRAFT) === true ? 'yes' : 'no'}`)
  await page.waitForTimeout(3500)
  await page.screenshot({ path: join(out, '3-result.png') })
  process.stdout.write(`${JSON.stringify({ ...build, swapAfterBuildMs: shown - built, editToVisibleMs: shown - t0, pageReloaded: reloaded, draftKept: draft?.includes(DRAFT) === true })}\n`)
} finally {
  writeFileSync(LOCALES, original)
  await context.close()
  await browser.close()
  await rebuild().catch(() => undefined)
}
