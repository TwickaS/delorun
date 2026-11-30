/**
 * The end of a run: its container removed and its folder handed back, with any failure there logged and never thrown,
 * so it neither replaces the run's own error nor turns a finished run into a failed one.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { endRunBox } from '../../src/compat-bench/runner.ts'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

/** A run folder never handed over, so the hand-back has nothing to do. */
function folder(): { readonly outDir: string, readonly image: string, readonly runId: string, readonly group: number } {
  const root = mkdtempSync(join(tmpdir(), 'bench-runner-end-'))
  roots.push(root)
  return { outDir: root, image: 'delorun-bench:abc', runId: 'run-1', group: 1000 }
}

describe('endRunBox', () => {
  it('removes the container and hands nothing back for a folder never handed over', async () => {
    let removed = false
    const lines: string[] = []
    await endRunBox({ remove: async () => { removed = true } }, folder(), line => { lines.push(line) })
    expect(removed).toBe(true)
    expect(lines).toEqual([])
  })

  it('logs a clean-up failure and does not throw', async () => {
    const lines: string[] = []
    const run = folder()
    await endRunBox({ remove: async () => { throw new Error('docker rm: the engine stopped answering') } }, run, line => { lines.push(line) })
    expect(lines).toEqual([`the run folder ${run.outDir} was not handed back, so the next run hands it back: docker rm: the engine stopped answering`])
  })
})
