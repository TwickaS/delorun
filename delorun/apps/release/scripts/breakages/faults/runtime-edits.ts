/**
 * The two edits to Delorun itself made straight in the installed release, `runtimes/<version>/app/`, for when the
 * supported way (`delorun changes edit-harness`, the `core-edit` and `blank-page` faults) is refused (#260: the
 * installed `app/` is over the 512 MiB copy limit):
 *
 * - `core-edit-by-hand`: a person edits a host bundle every start loads, so it throws on import. The start check
 *   compares the installation with its signed file list, so this is what that check does with a hand edit.
 * - `blank-page-live`: the studio shell's main script throws before it renders anything. The start check would refuse
 *   the edit, so the fault's own start starts the home clean and then edits the script while the home runs, as an edit
 *   that reached the running studio would; the exercise opens the page and asks the health route. It shows what the
 *   page and the health route say about a shell that throws, not how the edit got there.
 *
 * `undo` writes the original bytes back with the installation's read-only modes; the next start check hashes the file
 * again, since its identity changed, and finds it as signed.
 *
 * @module breakages/faults/runtime-edits
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Fault } from '../fault.ts'
import { delorun, health, type BreakageHome, type Finished } from '../home.ts'
import { keep, kept, restore, writeThrough } from '../stash.ts'
import { viewPage } from '../studio.ts'

const PLANTED = '/* breakages: planted */'

function runtimeApp(home: BreakageHome): string {
  return join(home.paths.delorun, 'runtimes', home.version, 'app')
}

/** Put the planted line at the top of a file of the installation, keeping the original first. */
function plantLine(home: BreakageHome, id: string, path: string, line: string): void {
  keep(home, id, path)
  writeThrough(path, `${PLANTED} ${line}\n${readFileSync(path, 'utf8')}`)
}

function planted(path: string): boolean {
  return existsSync(path) && readFileSync(path, 'utf8').startsWith(PLANTED)
}

const BY_HAND = 'core-edit-by-hand'

function hostBundle(home: BreakageHome): string {
  return join(runtimeApp(home), 'node_modules', '@deepseek-ai', 'dsh-agent-loop', 'lib', 'index.js')
}

export const coreEditByHand: Fault = {
  id: BY_HAND,
  summary: 'a hand edit of the installed release makes a host bundle every start loads throw on import',
  plant(home) {
    plantLine(home, BY_HAND, hostBundle(home), 'throw new Error("planted breakage: a core edit throws on import");')
    return Promise.resolve()
  },
  check(home) {
    const present = planted(hostBundle(home))
    return Promise.resolve({ present, detail: present ? `${hostBundle(home)} starts with the planted line` : 'the host bundle is as signed' })
  },
  undo(home) {
    restore(home, BY_HAND)
    return Promise.resolve()
  },
}

const LIVE = 'blank-page-live'

function shellScript(home: BreakageHome): string {
  const assets = join(runtimeApp(home), 'node_modules', '@deepseek-ai', 'dsh-web-frontend', 'dist', 'assets')
  const main = readdirSync(assets).find(name => /^index-[\w-]+\.js$/u.test(name))
  if (main === undefined) throw new Error(`no index-<hash>.js in ${assets}`)
  return join(assets, main)
}

function liveMarker(home: BreakageHome): string {
  return join(home.stash, `${LIVE}.json`)
}

export const blankPageLive: Fault = {
  id: LIVE,
  summary: 'the studio shell\'s main script throws before it renders anything, edited while the home runs',
  plant(home) {
    mkdirSync(home.stash, { recursive: true, mode: 0o700 })
    writeFileSync(liveMarker(home), JSON.stringify({ script: shellScript(home) }))
    return Promise.resolve()
  },
  check(home) {
    const present = existsSync(liveMarker(home)) || kept(home, LIVE)
    return Promise.resolve({ present, detail: planted(shellScript(home)) ? `${shellScript(home)} starts with the planted line` : present ? 'the next start edits the shell script once the home runs' : 'the shell script is as signed' })
  },
  undo(home) {
    restore(home, LIVE)
    rmSync(liveMarker(home), { force: true })
    return Promise.resolve()
  },
  async start(home): Promise<Finished> {
    const started = await delorun(home, ['start'], { timeoutMs: 300_000 })
    const before = await health(home)
    if (started.status === 0) plantLine(home, LIVE, shellScript(home), 'throw new Error("planted breakage: the studio shell throws");')
    return { ...started, output: `${started.output}\nbreakages: health before the edit: ${before}; the shell script edited while the home runs\n` }
  },
  async exercise(home) {
    const view = await viewPage(home, 35_000, LIVE)
    const reading = await health(home)
    return `page text: ${JSON.stringify(view.text)}\nroot children: ${String(view.rootChildren)}\nerrors: ${view.errors.join(' | ')}\nhealth after the edit: ${reading}\nscreenshot: ${view.screenshot}`
  },
}
