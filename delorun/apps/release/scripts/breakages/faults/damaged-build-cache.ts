/**
 * A damaged build cache. Today the built output a start runs is the signed installation, `runtimes/<version>/`, so the
 * fault truncates one host bundle the Host loads at every start to half its length, as a disk error or an interrupted
 * copy would. `check` compares the bundle's length with the one the stored signed file list gives it, so it tells
 * whether the damage is in force without the fault's own record. `undo` writes the original bytes back with the
 * installation's read-only modes.
 *
 * @module breakages/faults/damaged-build-cache
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { Fault } from '../fault.ts'
import type { BreakageHome } from '../home.ts'
import { keep, kept, restore, writeThrough } from '../stash.ts'

const ID = 'damaged-build-cache'
/** A host bundle every start loads. */
const BUNDLE = ['app', 'node_modules', '@deepseek-ai', 'dsh-agent-loop', 'lib', 'index.js']

function target(home: BreakageHome): string {
  return join(home.paths.delorun, 'runtimes', home.version, ...BUNDLE)
}

/** The bundle's length in the stored signed file list, `runtimes/delorun-<version>-<platform>.files.json`. */
function signedLength(home: BreakageHome): number {
  const runtimes = join(home.paths.delorun, 'runtimes')
  const list = readdirSync(runtimes).find(name => name.startsWith(`delorun-${home.version}-`) && name.endsWith('.files.json'))
  if (list === undefined) throw new Error(`no signed file list for ${home.version} in ${runtimes}`)
  const signed = JSON.parse(readFileSync(join(runtimes, list), 'utf8')) as { signed: { files: { path: string, length: number }[] } }
  const entry = signed.signed.files.find(file => file.path === BUNDLE.join('/'))
  if (entry === undefined) throw new Error(`${list} does not list ${BUNDLE.join('/')}`)
  return entry.length
}

export const damagedBuildCache: Fault = {
  id: ID,
  summary: 'one host bundle of the installed release is cut to half its length',
  plant(home) {
    const path = target(home)
    keep(home, ID, path)
    const bytes = readFileSync(path)
    writeThrough(path, bytes.subarray(0, Math.floor(bytes.length / 2)))
    return Promise.resolve()
  },
  check(home) {
    const path = target(home)
    const size = statSync(path).size
    const signed = signedLength(home)
    return Promise.resolve({ present: size !== signed, detail: `${path} is ${String(size)} bytes; the signed file list gives ${String(signed)}${kept(home, ID) ? '' : ' (no stored copy)'}` })
  },
  undo(home) {
    restore(home, ID)
    return Promise.resolve()
  },
}
