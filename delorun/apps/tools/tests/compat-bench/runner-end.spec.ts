/**
 * The end of a run: its container removed and its folder handed back, with any failure there logged and never thrown,
 * so it neither replaces the run's own error nor turns a finished run into a failed one.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { markerPath } from '../../src/compat-bench/out-folder.ts'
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
    expect(lines).toEqual(['the container of run run-1 was not removed: docker rm: the engine stopped answering'])
  })

  it('still tries the hand-back when the removal fails, so a container left releases the marker of this live process', async () => {
    const root = mkdtempSync(join(tmpdir(), 'bench-runner-end-'))
    roots.push(root)
    const run = { outDir: join(root, 'run'), image: 'delorun-bench:abc', runId: 'run-1', group: 1000 }
    mkdirSync(run.outDir)
    writeFileSync(markerPath(run.outDir), JSON.stringify({ ...run, pid: process.pid }))
    const lines: string[] = []
    const docker = async (args: readonly string[]): Promise<{ stdout: string, stderr: string, code: number }> =>
      ({ stdout: args[0] === 'ps' ? 'f00d\n' : '', stderr: '', code: 0 })
    await endRunBox({ remove: async () => { throw new Error('docker rm: the engine stopped answering') } }, run, line => { lines.push(line) }, { docker })
    expect(lines).toEqual([
      'the container of run run-1 was not removed: docker rm: the engine stopped answering',
      `the run folder ${run.outDir} was not handed back, so the next run hands it back: a container of run run-1 still exists, so ${run.outDir} stays with the plugin's group`,
    ])
    expect(JSON.parse(readFileSync(markerPath(run.outDir), 'utf8'))).toEqual({ ...run, pid: 0 })
  })
})
