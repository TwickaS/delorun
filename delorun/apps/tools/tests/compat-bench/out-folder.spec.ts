/**
 * The run folder's hand-over on a rootless engine, against a docker stand-in: the helper containers' exact settings,
 * nothing on a rootful engine, no hand-back while a container of the run exists, and the stale sweep's checks of a
 * marker. `out-folder.docker.spec.ts` runs the same steps on the engine.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { DockerResult } from '../../src/compat-bench/docker.ts'
import { handBackOut, handBackStale, handOverOut, markerPath, type OutFolder } from '../../src/compat-bench/out-folder.ts'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

/** A run folder in a fresh parent. */
function folderIn(): OutFolder {
  const root = mkdtempSync(join(tmpdir(), 'bench-out-folder-'))
  roots.push(root)
  const outDir = join(root, 'run')
  mkdirSync(outDir)
  return { outDir, image: 'delorun-bench:abc', runId: 'run-1', group: 1000 }
}

/** A docker stand-in that records each call; `containers` answers `docker ps` for the run label. */
function standIn(answers: { readonly containers?: string, readonly code?: number, readonly imageGone?: boolean } = {}): { readonly calls: string[][], readonly docker: (args: readonly string[]) => Promise<DockerResult> } {
  const calls: string[][] = []
  return {
    calls,
    docker: async (args) => {
      calls.push([...args])
      if (args[0] === 'ps') return { stdout: answers.containers ?? '', stderr: '', code: 0 }
      if (args[0] === 'image') return { stdout: '', stderr: answers.imageGone === true ? 'No such image\n' : '', code: answers.imageGone === true ? 1 : 0 }
      return { stdout: '', stderr: answers.code === undefined || answers.code === 0 ? '' : 'chgrp: failed\n', code: answers.code ?? 0 }
    },
  }
}

/** The helper container's first arguments, the same for both steps. */
const HELPER = [
  'run', '--rm', '--pull', 'never', '--network', 'none',
  '--label', 'delorun.bench=1', '--label', 'delorun.bench.role=out-folder',
]

describe('handOverOut', () => {
  it('does nothing on a rootful engine', async () => {
    const folder = folderIn()
    const engine = standIn()
    expect(await handOverOut(folder, { docker: engine.docker, rootless: () => false })).toBe(false)
    expect(engine.calls).toEqual([])
    expect(existsSync(markerPath(folder.outDir))).toBe(false)
  })

  it('hands the folder to the plugin\'s group in a locked-down helper that adds only CHOWN, and leaves a host-only marker beside it', async () => {
    const folder = folderIn()
    const engine = standIn()
    expect(await handOverOut(folder, { docker: engine.docker, rootless: () => true })).toBe(true)
    expect(engine.calls).toEqual([[
      ...HELPER, '--cap-drop', 'ALL', '--cap-add', 'CHOWN', '--security-opt', 'no-new-privileges', '--user', '0:0',
      '--volume', `${folder.outDir}:/out`, '--entrypoint', 'sh', 'delorun-bench:abc', '-c', 'chgrp -R -h 1000 /out && chmod -R g+rwX,o-rwx /out',
    ]])
    expect(JSON.parse(readFileSync(markerPath(folder.outDir), 'utf8'))).toEqual({ ...folder, pid: process.pid })
    expect(statSync(markerPath(folder.outDir)).mode & 0o777).toBe(0o600)
    expect(readdirSync(join(folder.outDir, '..')).sort()).toEqual(['run', 'run.handed-over.json'])
  })

  it('refuses a group that is not a number, before any container runs', async () => {
    const engine = standIn()
    await expect(handOverOut({ ...folderIn(), group: -1 }, { docker: engine.docker, rootless: () => true })).rejects.toThrow('is not a numeric group')
    expect(engine.calls).toEqual([])
  })

  it('throws when the helper fails, keeping the marker for the hand-back', async () => {
    const folder = folderIn()
    await expect(handOverOut(folder, { docker: standIn({ code: 1 }).docker, rootless: () => true })).rejects.toThrow(`handing ${folder.outDir} to the plugin's group failed: chgrp: failed`)
    expect(existsSync(markerPath(folder.outDir))).toBe(true)
  })
})

describe('handBackOut', () => {
  it('returns everything to the caller with CHOWN and DAC_READ_SEARCH only, after checking no container of the run is left', async () => {
    const folder = folderIn()
    writeFileSync(markerPath(folder.outDir), JSON.stringify(folder))
    const engine = standIn()
    expect(await handBackOut(folder, { docker: engine.docker })).toBe(true)
    expect(engine.calls).toEqual([
      ['ps', '--all', '--quiet', '--filter', 'label=delorun.bench.run=run-1'],
      [...HELPER, '--cap-drop', 'ALL', '--cap-add', 'CHOWN', '--cap-add', 'DAC_READ_SEARCH', '--security-opt', 'no-new-privileges', '--user', '0:0',
        '--volume', `${folder.outDir}:/out`, '--entrypoint', 'chown', 'delorun-bench:abc', '-R', '-h', '0:0', '/out'],
    ])
    expect(existsSync(markerPath(folder.outDir))).toBe(false)
  })

  it('does not hand back while a container of the run exists', async () => {
    const folder = folderIn()
    writeFileSync(markerPath(folder.outDir), JSON.stringify(folder))
    const engine = standIn({ containers: 'f00d\n' })
    await expect(handBackOut(folder, { docker: engine.docker })).rejects.toThrow('a container of run run-1 still exists')
    expect(engine.calls.filter(call => call[0] === 'run')).toEqual([])
    expect(existsSync(markerPath(folder.outDir))).toBe(true)
  })

  it('does nothing for a folder never handed over, and only drops the marker of a folder already removed', async () => {
    const folder = folderIn()
    const engine = standIn()
    expect(await handBackOut(folder, { docker: engine.docker })).toBe(false)
    writeFileSync(markerPath(folder.outDir), JSON.stringify(folder))
    rmSync(folder.outDir, { recursive: true })
    expect(await handBackOut(folder, { docker: engine.docker })).toBe(false)
    expect(engine.calls).toEqual([])
    expect(existsSync(folder.outDir)).toBe(false)
    expect(existsSync(markerPath(folder.outDir))).toBe(false)
  })
})

/** The id of a process that has ended, as a killed run leaves in its marker: above 2^22, Linux's largest `pid_max`, so no process has it. */
const ENDED = 2 ** 22 + 1

/** Write a folder's marker as a run of process `pid` would. */
function mark(folder: OutFolder, pid: number): void {
  writeFileSync(markerPath(folder.outDir), JSON.stringify({ ...folder, pid }))
}

describe('handBackStale', () => {
  const sweep = async (root: string, engine: ReturnType<typeof standIn>, lines: string[] = []): Promise<string[]> =>
    await handBackStale({ root, image: 'delorun-bench:now', log: line => { lines.push(line) } }, { docker: engine.docker })

  it('hands back a folder whose process ended and whose run left no container, in the root and one level below it', async () => {
    const folder = folderIn()
    const root = join(folder.outDir, '..')
    const nested = { ...folder, outDir: join(root, 'pkg', 'run-2'), runId: 'run-2' }
    mkdirSync(nested.outDir, { recursive: true })
    for (const each of [folder, nested]) mark(each, ENDED)
    expect((await sweep(root, standIn())).sort()).toEqual([folder.outDir, nested.outDir].sort())
  })

  it('leaves a folder whose process still runs, as another run on the same root would be between its hand-over and its container', async () => {
    const folder = folderIn()
    mark(folder, process.pid)
    const engine = standIn()
    expect(await sweep(join(folder.outDir, '..'), engine)).toEqual([])
    expect(engine.calls).toEqual([])
    expect(existsSync(markerPath(folder.outDir))).toBe(true)
  })

  it('leaves a folder whose run still has a container', async () => {
    const folder = folderIn()
    mark(folder, ENDED)
    expect(await sweep(join(folder.outDir, '..'), standIn({ containers: 'f00d\n' }))).toEqual([])
    expect(existsSync(markerPath(folder.outDir))).toBe(true)
  })

  it('hands back with the sweeping run\'s image when the marker\'s image is gone', async () => {
    const folder = folderIn()
    mark(folder, ENDED)
    const engine = standIn({ imageGone: true })
    const lines: string[] = []
    expect(await sweep(join(folder.outDir, '..'), engine, lines)).toEqual([folder.outDir])
    expect(lines).toEqual([`the image delorun-bench:abc that handed ${folder.outDir} over is gone; delorun-bench:now hands it back`])
    expect(engine.calls.find(call => call[0] === 'run')).toContain('delorun-bench:now')
  })

  it('logs and skips a marker that cannot be read, naming it and saying to delete it, and goes on to the next', async () => {
    const folder = folderIn()
    const root = join(folder.outDir, '..')
    writeFileSync(markerPath(folder.outDir), '{"outDir": "/tm')
    const next = { ...folder, outDir: join(root, 'run-2'), runId: 'run-2' }
    mkdirSync(next.outDir)
    mark(next, ENDED)
    const lines: string[] = []
    expect(await sweep(root, standIn(), lines)).toEqual([next.outDir])
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain(`${markerPath(folder.outDir)} cannot be read`)
    expect(lines[0]).toContain('no hand-over followed this one: delete it.')
  })

  it('logs and skips a marker that names another folder than the one beside it', async () => {
    const folder = folderIn()
    writeFileSync(markerPath(folder.outDir), JSON.stringify({ ...folder, outDir: '/home', pid: ENDED }))
    const engine = standIn()
    const lines: string[] = []
    expect(await sweep(join(folder.outDir, '..'), engine, lines)).toEqual([])
    expect(lines).toEqual([`${markerPath(folder.outDir)} does not describe the folder beside it, so it is left alone: check ${folder.outDir}, then delete the marker.`])
    expect(engine.calls).toEqual([])
  })

  it('releases the marker of a failed hand-back to no process, so a later sweep by the same process hands it back', async () => {
    const folder = folderIn()
    mark(folder, process.pid)
    await expect(handBackOut(folder, { docker: standIn({ code: 1 }).docker })).rejects.toThrow(`handing ${folder.outDir} back failed`)
    expect(JSON.parse(readFileSync(markerPath(folder.outDir), 'utf8'))).toEqual({ ...folder, pid: 0 })
    expect(await sweep(join(folder.outDir, '..'), standIn())).toEqual([folder.outDir])
    expect(existsSync(markerPath(folder.outDir))).toBe(false)
  })

  it('releases the marker when a container of the run still exists, and the sweep still waits for that container', async () => {
    const folder = folderIn()
    mark(folder, process.pid)
    await expect(handBackOut(folder, { docker: standIn({ containers: 'f00d\n' }).docker })).rejects.toThrow('a container of run run-1 still exists')
    expect(JSON.parse(readFileSync(markerPath(folder.outDir), 'utf8'))).toEqual({ ...folder, pid: 0 })
    const engine = standIn({ containers: 'f00d\n' })
    expect(await sweep(join(folder.outDir, '..'), engine)).toEqual([])
    expect(engine.calls.filter(call => call[0] === 'run')).toEqual([])
  })

  it('reads a marker naming no process, or a negative id, as ended, though process.kill would signal a group for either', async () => {
    const folder = folderIn()
    const root = join(folder.outDir, '..')
    const other = { ...folder, outDir: join(root, 'run-2'), runId: 'run-2' }
    mkdirSync(other.outDir)
    mark(folder, 0)
    mark(other, -1)
    expect((await sweep(root, standIn())).sort()).toEqual([folder.outDir, other.outDir].sort())
  })

  it('logs a hand-back that fails and keeps its marker for a later run', async () => {
    const folder = folderIn()
    mark(folder, ENDED)
    const lines: string[] = []
    expect(await sweep(join(folder.outDir, '..'), standIn({ code: 1 }), lines)).toEqual([])
    expect(lines).toEqual([`${folder.outDir} was not handed back, so a later run tries again: handing ${folder.outDir} back failed: chgrp: failed`])
    expect(existsSync(markerPath(folder.outDir))).toBe(true)
  })
})
