/**
 * Stage 1 demo (proto/carry only): render captured terminal text, or the carry chain's grid, as a PNG an owner can read
 * on a phone. The text is shown exactly as captured; nothing is edited. Uses the tools app's Playwright Chromium.
 *
 * Usage:
 * - `render.ts text <captured.txt> <out.png> <title>`
 * - `render.ts grid <git-chain.json> <out.png>`
 *
 * @module @delorun/tools/carry/demo/render
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const TOOLS = join(import.meta.dirname, '..', '..', '..')
const WIDTH = 760

/**
 * Escape text for HTML.
 * @param text - raw text.
 * @returns the escaped text.
 */
function escape(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

const STYLE = `
  :root { --bg: #ffffff; --ink: #1f1f1f; --muted: #6b6b6b; --line: #e4e4e4; --term: #16181d; --term-ink: #e8e8e8;
    --good: #0aac23; --critical: #dc3c3d; --conflict-bg: #fbe7e7; }
  body { margin: 0; background: var(--bg); color: var(--ink); font: 15px/1.45 system-ui, sans-serif; }
  .card { padding: 20px 18px; }
  h1 { font-size: 18px; margin: 0 0 12px; }
  pre { margin: 0; background: var(--term); color: var(--term-ink); border-radius: 8px; padding: 14px 14px;
    font: 12.5px/1.5 ui-monospace, 'DejaVu Sans Mono', monospace; white-space: pre-wrap; word-break: break-all; }
  pre .cmd { color: #8fd3ff; } pre .add { color: #7fdc8f; } pre .del { color: #ff8e8e; } pre .mark { color: #ffcf5c; }
  table { border-collapse: separate; border-spacing: 2px; font-size: 12.5px; width: 100%; }
  th { font-weight: 600; color: var(--muted); text-align: center; padding: 2px 0; }
  th.row { text-align: left; padding-right: 6px; white-space: nowrap; color: var(--ink); font-weight: 500; }
  td { height: 22px; border-radius: 4px; text-align: center; background: #f3f5f3; color: var(--good); font-size: 12px; }
  td.conflict { background: var(--conflict-bg); color: var(--critical); font-weight: 700; outline: 2px solid var(--critical); outline-offset: -2px; }
  .note { color: var(--muted); font-size: 13px; margin-top: 10px; }
  .legend { display: flex; gap: 16px; margin-top: 10px; font-size: 13px; }
  .legend span::before { display: inline-block; width: 14px; height: 14px; border-radius: 3px; margin-right: 5px; vertical-align: -2px; content: ''; }
  .legend .l-clean::before { background: #f3f5f3; } .legend .l-conflict::before { background: var(--conflict-bg); outline: 2px solid var(--critical); outline-offset: -2px; }
`

/**
 * Colour a captured terminal transcript line by line: commands, added and removed lines, conflict markers.
 * @param text - the captured transcript.
 * @returns HTML for a `pre` block.
 */
function terminal(text: string): string {
  return text.replace(/\n+$/u, '').split('\n').map((line) => {
    const html = escape(line)
    if (line.startsWith('$ ')) return `<span class="cmd">${html}</span>`
    if (/^[ +-]?[+-]?(<{7}|={7}|>{7})/u.test(line) || line.startsWith('CONFLICT')) return `<span class="mark">${html}</span>`
    if (/^(\+|\s\+|\+\s)(?!\+\+)/u.test(line)) return `<span class="add">${html}</span>`
    if (/^(-|\s-)(?!--)/u.test(line)) return `<span class="del">${html}</span>`
    return html
  }).join('\n')
}

interface ChainRow { change: string, point: string, from: string, outcome: string, redo?: boolean }

/**
 * The chain grid: one row per change, one column per weekly step, each conflict marked.
 * @param rows - the records of `results/git-chain.json`.
 * @returns HTML for the grid card.
 */
function grid(rows: ChainRow[]): string {
  const steps = [...new Set(rows.map(row => row.point))]
  const changes = [...new Set(rows.map(row => row.change))]
  const label = (point: string): string => point === 'main-end' ? 'end' : point.replace(/^w\d+-2026-/u, '')
  const head = `<tr><th></th>${steps.map(step => `<th>${label(step)}</th>`).join('')}</tr>`
  const body = changes.map((change) => {
    const cells = steps.map((step) => {
      const row = rows.find(candidate => candidate.change === change && candidate.point === step)
      return row?.outcome === 'conflict' ? '<td class="conflict" title="conflict">✕</td>' : '<td title="clean">✓</td>'
    }).join('')
    return `<tr><th class="row">${change}</th>${cells}</tr>`
  }).join('')
  const clean = rows.filter(row => row.outcome === 'clean').length
  return `<div class="card"><h1>Carry over history: 20 changes × 9 weekly steps</h1>
    <table>${head}${body}</table>
    <div class="legend"><span class="l-clean">clean (${String(clean)})</span><span class="l-conflict">conflict, redone (${String(rows.length - clean)})</span></div>
    <div class="note">Columns: main's head on each date, 2026-10-08 to 2026-11-26, then the end. Rows c01–c12 edit official source; p, s and i are the person's own plugin, settings and instruction files. 6 of 9 steps had no conflict.</div></div>`
}

const [mode, input, output, title] = process.argv.slice(2)
if (mode === undefined || input === undefined || output === undefined) throw new Error('usage: render.ts text <in> <out.png> <title> | grid <git-chain.json> <out.png>')
const body = mode === 'grid'
  ? grid(JSON.parse(readFileSync(input, 'utf8')) as ChainRow[])
  : `<div class="card"><h1>${escape(title ?? '')}</h1><pre>${terminal(readFileSync(input, 'utf8'))}</pre></div>`
const { chromium } = await import(pathToFileURL(join(TOOLS, 'node_modules/playwright/index.mjs')).href) as typeof import('playwright')
const browser = await chromium.launch()
try {
  const page = await browser.newPage({ viewport: { width: WIDTH, height: 400 }, deviceScaleFactor: 2 })
  await page.setContent(`<!doctype html><meta charset="utf-8"><style>${STYLE}</style>${body}`)
  await page.screenshot({ path: output, fullPage: true })
} finally {
  await browser.close()
}
