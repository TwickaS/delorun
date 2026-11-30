/**
 * A damaged build cache. Today the built output a start runs is the signed installation, `runtimes/<version>/`, so the
 * fault truncates one host bundle the Host loads at every start to half its length, as a disk error or an interrupted
 * copy would. `undo` writes the original bytes back with the installation's read-only modes.
 *
 * @module breakages/faults/damaged-build-cache
 */
import { readFileSync, statSync } from 'node:fs'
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
    return Promise.resolve({ present: kept(home, ID), detail: `${path} is ${String(statSync(path).size)} bytes` })
  },
  undo(home) {
    restore(home, ID)
    return Promise.resolve()
  },
}
