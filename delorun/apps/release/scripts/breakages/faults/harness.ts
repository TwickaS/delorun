/**
 * Two edits to Delorun itself through `delorun changes edit-harness` (contract C21), which makes the person's writable
 * copy of the installed release's `app/` and runs it from the next start through the composed tree:
 *
 * - `core-edit`: a host bundle every start loads throws when it is imported.
 * - `blank-page`: the studio shell's main script throws before it does anything, so the page stays blank.
 *
 * `edit-harness` needs the person at a terminal, so it runs under `script`, which gives it one. It asks nothing, so
 * `script`'s standard input is closed: util-linux 2.39's `script` keeps reading its input after the child exits and
 * queues what the terminal does not take in memory, so an endless input such as `yes y` grows it without bound (it
 * reached 12 to 14 GiB and the kernel's out-of-memory killer twice on 2026-11-30). `plant` keeps the Changes records,
 * the profile and its run folder first; `undo` puts them back, which removes the copy.
 *
 * @module breakages/faults/harness
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { Fault } from '../fault.ts'
import { runIn, tail, type BreakageHome } from '../home.ts'
import { keepFolders, restoreFolders } from '../stash.ts'
import { viewPage } from '../studio.ts'

const PLANTED = '/* breakages: planted */'

/** Quote one word for `sh`. */
function quoted(word: string): string {
  return `'${word.replaceAll("'", "'\\''")}'`
}

/**
 * Make the writable copy as a person at a terminal does.
 * @param home - the home, stopped.
 * @returns the copy's `app/` directory.
 */
async function harnessCopy(home: BreakageHome): Promise<string> {
  const npx = join(dirname(process.execPath), 'npx')
  const command = `${quoted(npx)} --yes --package=${quoted(home.launcher)} -- delorun changes edit-harness`
  const made = await runIn(home, 'sh', ['-c', `script -qec ${quoted(command)} /dev/null </dev/null`], { timeoutMs: 900_000 })
  const copy = findCopy(join(home.paths.delorun, 'changes'), 0)
  if (copy === undefined) throw new Error(`edit-harness made no copy (exit ${String(made.status)}):\n${tail(made.output, 30)}`)
  return copy
}

/** The copy's `app/` folder: the one under `changes/` that holds `node_modules/@delorun/cli`. */
function findCopy(directory: string, depth: number): string | undefined {
  if (depth > 6 || !existsSync(directory)) return undefined
  if (directory.endsWith('/app') && existsSync(join(directory, 'node_modules', '@delorun', 'cli'))) return directory
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === 'node_modules') continue
    const found = findCopy(join(directory, entry.name), depth + 1)
    if (found !== undefined) return found
  }
  return undefined
}

function harnessFault(id: string, summary: string, file: (copy: string) => string, plantedLine: string, exercise?: Fault['exercise']): Fault {
  return {
    id,
    summary,
    async plant(home) {
      keepFolders(home, id, ['changes', `profiles/${home.profile}`, `run/${home.profile}`])
      const target = file(await harnessCopy(home))
      writeFileSync(join(home.stash, `${id}.path`), target)
      writeFileSync(target, `${PLANTED} ${plantedLine}\n${readFileSync(target, 'utf8')}`)
    },
    check(home) {
      const record = join(home.stash, `${id}.path`)
      const target = existsSync(record) ? readFileSync(record, 'utf8') : undefined
      const present = target !== undefined && existsSync(target) && readFileSync(target, 'utf8').startsWith(PLANTED)
      return Promise.resolve({ present, detail: present ? `${String(target)} starts with the planted line` : 'no planted line in a harness copy' })
    },
    undo(home) {
      restoreFolders(home, id)
      return Promise.resolve()
    },
    ...exercise === undefined ? {} : { exercise },
  }
}

export const coreEdit = harnessFault('core-edit', 'an edit to Delorun\'s own code makes a host bundle every start loads throw on import',
  copy => join(copy, 'node_modules', '@deepseek-ai', 'dsh-agent-loop', 'lib', 'index.js'),
  'throw new Error("planted breakage: a core edit throws on import");')

export const blankPage = harnessFault('blank-page', 'an edit to the studio shell makes its main script throw before it renders anything',
  (copy) => {
    const assets = join(copy, 'node_modules', '@deepseek-ai', 'dsh-web-frontend', 'dist', 'assets')
    const main = readdirSync(assets).find(name => /^index-[\w-]+\.js$/u.test(name))
    if (main === undefined) throw new Error(`no index-<hash>.js in ${assets}`)
    return join(assets, main)
  },
  'throw new Error("planted breakage: the studio shell throws");',
  async (home) => {
    const view = await viewPage(home, 35_000, 'blank-page')
    return `page text: ${JSON.stringify(view.text)}\nroot children: ${String(view.rootChildren)}\nerrors: ${view.errors.join(' | ')}\nscreenshot: ${view.screenshot}`
  })
