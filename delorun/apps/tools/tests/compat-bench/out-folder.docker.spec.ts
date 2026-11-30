/**
 * The run folder's hand-over on a rootless engine, against the engine itself. A plugin container runs as the runner
 * starts one (the caller's numeric uid and gid, no capabilities, the folder at `/out`); the spec checks that it can
 * write while the host goes on writing, that no mode keeps an "other" bit, that a run stopped midway is still
 * returned and removable, that a planted symbolic link or a hard-link attempt changes nothing outside the folder, and
 * that no hand-back happens while a container of the run exists, and that a start which failed after its container was
 * made still removes it and hands the folder back. On a rootful engine there is no hand-over and the
 * spec skips. Every container carries `delorun.bench=1`; the spec removes only what it created.
 */
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { appendFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { engineIsRootless } from '../../src/docker-engine.ts'
import { docker, removeRun } from '../../src/compat-bench/docker.ts'
import { handBackOut, handBackStale, handOverOut, markerPath, type OutFolder } from '../../src/compat-bench/out-folder.ts'
import { endFailedStart } from '../../src/compat-bench/runner.ts'

const IMAGE = 'node:24.21.0-bookworm'
const required = process.env['DELORUN_DOCKER_SPECS'] === '1'
const engine = spawnSync('docker', ['info', '--format', '{{.ServerVersion}}'], { stdio: 'ignore', timeout: 120_000 }).status === 0
const runnable = engine && spawnSync('docker', ['image', 'inspect', IMAGE], { stdio: 'ignore', timeout: 120_000 }).status === 0
if (required && !runnable) throw new Error(`the Docker lane requires this spec: an engine that answers and the image ${IMAGE} (docker pull ${IMAGE})`)
const rootless = runnable && engineIsRootless((args) => {
  const result = spawnSync('docker', [...args], { encoding: 'utf8', timeout: 120_000 })
  return { status: result.status, stdout: result.stdout, stderr: result.stderr }
})

const uid = process.getuid?.() ?? 1000
const gid = process.getgid?.() ?? 1000
const id = randomBytes(3).toString('hex')
let root = ''
const folders: OutFolder[] = []

/** A run folder as the runner leaves it before the hand-over: the folders the containers write into, and the logs the host reads back. */
function runFolder(name: string): OutFolder {
  const outDir = join(root, name)
  mkdirSync(join(outDir, 'logs'), { recursive: true, mode: 0o755 })
  mkdirSync(join(outDir, 'privacy'), { mode: 0o755 })
  writeFileSync(join(outDir, 'privacy', 'events.jsonl'), '')
  writeFileSync(join(outDir, 'logs', 'mock-requests.jsonl'), '')
  writeFileSync(join(outDir, 'privacy', 'stages.jsonl'), 'host\n')
  const folder: OutFolder = { outDir, image: IMAGE, runId: `out-folder-${id}-${name}`, group: gid }
  folders.push(folder)
  return folder
}

/** Start a plugin container on the folder as the runner starts one, idle until the spec runs commands in it. */
async function startPlugin(folder: OutFolder): Promise<string> {
  const name = `bench-${folder.runId}`
  const started = await docker(['run', '--detach', '--name', name, '--label', 'delorun.bench=1', '--label', `delorun.bench.run=${folder.runId}`, '--network', 'none', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--user', `${String(uid)}:${String(gid)}`, '--volume', `${folder.outDir}:/out`, IMAGE, 'sleep', 'infinity'], { timeoutMs: 120_000 })
  expect(started.code, started.stderr).toBe(0)
  return name
}

/** Run a shell command in the plugin container, as the plugin's user. */
async function inPlugin(name: string, script: string): Promise<string> {
  const result = await docker(['exec', name, 'sh', '-c', script], { timeoutMs: 60_000 })
  expect(result.code, result.stderr).toBe(0)
  return result.stdout
}

/** Every path in a folder, the folder included, without following links. */
function everything(folder: string): string[] {
  return [folder, ...readdirSync(folder, { recursive: true, encoding: 'utf8' }).map(path => join(folder, path))]
}

describe.skipIf(!rootless)('the run folder handed to the plugin\'s group on a rootless engine', () => {
  beforeAll(() => { root = mkdtempSync(join(tmpdir(), 'bench-out-folder-e2e-')) })

  afterAll(async () => {
    for (const folder of folders) await removeRun(folder.runId)
    for (const folder of folders) await handBackOut(folder).catch((error: unknown) => { console.error(error) })
    rmSync(root, { recursive: true, force: true })
  }, 300_000)

  it('keeps the host as owner, gives the folder to the plugin\'s group, and leaves no "other" bit', async () => {
    const folder = runFolder('modes')
    expect(await handOverOut(folder)).toBe(true)
    for (const path of everything(folder.outDir)) {
      const stat = lstatSync(path)
      expect(stat.uid, path).toBe(uid)
      expect(stat.gid, path).not.toBe(gid)
      expect(stat.mode & 0o007, path).toBe(0)
      expect(stat.mode & 0o060, path).toBe(0o060)
      if (stat.isDirectory()) expect(stat.mode & 0o010, path).toBe(0o010)
    }
    expect(await handBackOut(folder)).toBe(true)
  }, 300_000)

  it('lets the plugin write while the host goes on writing its marks, report, logs and card, and reads the hooks\' log before the hand-back', async () => {
    const folder = runFolder('writes')
    await handOverOut(folder)
    const plugin = await startPlugin(folder)
    // The container's processes write with whatever umask they set; the host made the logs it reads, so it still reads them.
    await inPlugin(plugin, 'umask 077 && echo \'{"t":"open"}\' >> /out/privacy/events.jsonl && mkdir -p /out/shots/a /out/logs && echo req >> /out/logs/mock-requests.jsonl && echo shot > /out/shots/a/1.png')
    appendFileSync(join(folder.outDir, 'privacy', 'stages.jsonl'), 'mark\n')
    writeFileSync(join(folder.outDir, 'privacy', 'report.json'), '{}\n')
    appendFileSync(join(folder.outDir, 'logs', 'bench.log'), 'stage start\n')
    appendFileSync(join(folder.outDir, 'logs', 'commands.log'), 'exec\n')
    writeFileSync(join(folder.outDir, 'card.json'), '{}\n')
    expect(readFileSync(join(folder.outDir, 'privacy', 'events.jsonl'), 'utf8')).toBe('{"t":"open"}\n')
    expect(readFileSync(join(folder.outDir, 'logs', 'mock-requests.jsonl'), 'utf8')).toBe('req\n')
    expect(await inPlugin(plugin, 'cat /out/privacy/stages.jsonl')).toBe('host\nmark\n')
    await removeRun(folder.runId)
    expect(await handBackOut(folder)).toBe(true)
    for (const path of everything(folder.outDir)) expect([lstatSync(path).uid, lstatSync(path).gid], path).toEqual([uid, gid])
  }, 300_000)

  it('returns and removes a folder whose run stopped midway, before its hand-back', async () => {
    const folder = runFolder('stopped')
    await handOverOut(folder)
    const plugin = await startPlugin(folder)
    await inPlugin(plugin, 'mkdir -p /out/closed/deep && echo x > /out/closed/deep/file && chmod 600 /out/closed/deep/file && chmod 700 /out/closed/deep /out/closed')
    // The run ends here without a hand-back, as a killed bench process would leave it: its container gone, and its
    // marker naming a process that has ended.
    await docker(['rm', '--force', plugin])
    const marker = JSON.parse(readFileSync(markerPath(folder.outDir), 'utf8')) as Record<string, unknown>
    // Above 2^22, Linux's largest `pid_max`, so no process has it.
    writeFileSync(markerPath(folder.outDir), JSON.stringify({ ...marker, pid: 2 ** 22 + 1 }))
    expect(() => { rmSync(folder.outDir, { recursive: true }) }).toThrow(/EACCES/)
    const lines: string[] = []
    expect(await handBackStale({ root, image: IMAGE, log: line => { lines.push(line) } })).toContain(folder.outDir)
    expect(lines).toEqual([])
    rmSync(folder.outDir, { recursive: true })
    expect(existsSync(folder.outDir)).toBe(false)
    expect(existsSync(markerPath(folder.outDir))).toBe(false)
  }, 300_000)

  it('changes no owner outside the folder through a planted symbolic link or a hard-link attempt', async () => {
    const folder = runFolder('links')
    const outside = join(root, 'outside.txt')
    writeFileSync(outside, 'host file\n', { mode: 0o644 })
    const before = [statSync(outside), statSync(root)].map(stat => [stat.uid, stat.gid, stat.mode])
    await handOverOut(folder)
    const plugin = await startPlugin(folder)
    const planted = await inPlugin(plugin, `ln -s /etc/passwd /out/to-passwd && ln -s ${outside} /out/to-outside && ln -s .. /out/up && ln -s / /out/root && (ln /etc/passwd /out/hard 2>&1 || true) && (ln /usr/bin/env /out/hard-env 2>&1 || true)`)
    expect(planted).toContain('Invalid cross-device link')
    await removeRun(folder.runId)
    // A hand-over meeting the links, then the hand-back, both leave every link's target alone.
    await handOverOut(folder)
    expect(await handBackOut(folder)).toBe(true)
    expect([statSync(outside), statSync(root)].map(stat => [stat.uid, stat.gid, stat.mode])).toEqual(before)
    for (const [link, target] of [['to-passwd', '/etc/passwd'], ['to-outside', outside], ['up', '..'], ['root', '/']] as const) {
      const stat = lstatSync(join(folder.outDir, link))
      expect(stat.isSymbolicLink(), link).toBe(true)
      expect(readlinkSync(join(folder.outDir, link)), link).toBe(target)
      expect([stat.uid, stat.gid], link).toEqual([uid, gid])
    }
    expect(existsSync(join(folder.outDir, 'hard'))).toBe(false)
    expect(existsSync(join(folder.outDir, 'hard-env'))).toBe(false)
  }, 300_000)

  it('removes a container made by a start that then failed, and hands the folder back', async () => {
    const folder = runFolder('failed-start')
    await handOverOut(folder)
    const name = await startPlugin(folder)
    await inPlugin(name, 'echo x > /out/logs/made-before-the-failure')
    // `startBox` threw after `docker run`, so the runner has no box, only the container's name.
    const lines: string[] = []
    await endFailedStart(name, undefined, folder, line => { lines.push(line) })
    expect(lines).toEqual([])
    expect((await docker(['ps', '--all', '--quiet', '--filter', `label=delorun.bench.run=${folder.runId}`])).stdout.trim()).toBe('')
    expect(existsSync(markerPath(folder.outDir))).toBe(false)
    for (const path of everything(folder.outDir)) expect([lstatSync(path).uid, lstatSync(path).gid], path).toEqual([uid, gid])
  }, 300_000)

  it('does not hand back while a container of the run exists', async () => {
    const folder = runFolder('running')
    await handOverOut(folder)
    await startPlugin(folder)
    await expect(handBackOut(folder)).rejects.toThrow(`a container of run ${folder.runId} still exists`)
    expect(existsSync(markerPath(folder.outDir))).toBe(true)
    expect(lstatSync(folder.outDir).gid).not.toBe(gid)
    await removeRun(folder.runId)
    expect(await handBackOut(folder)).toBe(true)
    expect(lstatSync(folder.outDir).gid).toBe(gid)
  }, 300_000)
})
