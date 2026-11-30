/**
 * The run folder's hand-over on a rootless engine, against a docker stand-in: the helper containers' exact settings,
 * nothing on a rootful engine, no hand-back while a container of the run exists, and the stale sweep's checks of a
 * marker. `out-folder.docker.spec.ts` runs the same steps on the engine.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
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
function standIn(answers: { readonly containers?: string, readonly code?: number } = {}): { readonly calls: string[][], readonly docker: (args: readonly string[]) => Promise<DockerResult> } {
  const calls: string[][] = []
  return {
    calls,
    docker: async (args) => {
      calls.push([...args])
      if (args[0] === 'ps') return { stdout: answers.containers ?? '', stderr: '', code: 0 }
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
    expect(JSON.parse(readFileSync(markerPath(folder.outDir), 'utf8'))).toEqual(folder)
    expect(statSync(markerPath(folder.outDir)).mode & 0o777).toBe(0o600)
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

describe('handBackStale', () => {
  it('hands back a folder whose run left no container, in the root and one level below it', async () => {
    const folder = folderIn()
    const root = join(folder.outDir, '..')
    const nested = { ...folder, outDir: join(root, 'pkg', 'run-2'), runId: 'run-2' }
    mkdirSync(nested.outDir, { recursive: true })
    for (const each of [folder, nested]) writeFileSync(markerPath(each.outDir), JSON.stringify(each))
    expect((await handBackStale(root, { docker: standIn().docker })).sort()).toEqual([folder.outDir, nested.outDir].sort())
  })

  it('leaves a folder whose run still has a container', async () => {
    const folder = folderIn()
    writeFileSync(markerPath(folder.outDir), JSON.stringify(folder))
    expect(await handBackStale(join(folder.outDir, '..'), { docker: standIn({ containers: 'f00d\n' }).docker })).toEqual([])
    expect(existsSync(markerPath(folder.outDir))).toBe(true)
  })

  it('refuses a marker that names another folder than the one beside it', async () => {
    const folder = folderIn()
    writeFileSync(markerPath(folder.outDir), JSON.stringify({ ...folder, outDir: '/home' }))
    const engine = standIn()
    await expect(handBackStale(join(folder.outDir, '..'), { docker: engine.docker })).rejects.toThrow('does not describe the folder beside it')
    expect(engine.calls).toEqual([])
  })
})
