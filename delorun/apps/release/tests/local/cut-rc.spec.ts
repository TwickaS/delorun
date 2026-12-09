/**
 * The `cut-rc.ts` command line and plan: which flags it requires, that `--root` repeats into a chain that signing and
 * verification take whole while the log probe takes only the newest, that every candidate signs its notes, what
 * `--dry-run` prints, the closing installed-release smoke, and that key material never reaches the plan. The clearing
 * of stale closure build stages keeps the fixed root while its lock names a running process, and a unique root while
 * its marker does.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it, type TestContext } from 'vitest'
import { BUILD_ROOT_MARKER, claimBuildRoot } from '../../src/closure/build-root.ts'
import { clearStaleStages, localReleaseArgs, newestRoot, parseCutArgs, planSteps, previousCandidate, printPlan, probeArgs, shakeArgs, smokeArgs } from '../../scripts/cut-rc.ts'

const BASE = ['--version', '0.1.0-rc.2', '--channel', '/c/channel', '--state', '/k/state.json', '--keys', '/k', '--root', '/k/1.root.json', '--commit', 'abc123']

describe('cut-rc arguments', () => {
  it('requires the version, channel, state, keys, root and commit', () => {
    for (const flag of ['version', 'channel', 'state', 'keys', 'root', 'commit']) {
      const index = BASE.indexOf(`--${flag}`)
      const without = [...BASE.slice(0, index), ...BASE.slice(index + 2)]
      expect(() => parseCutArgs(without)).toThrow(`pass --${flag}`)
    }
  })

  it('takes one root as a chain of one, unchanged', () => {
    const request = parseCutArgs(BASE)
    expect(request.roots).toEqual(['/k/1.root.json'])
    expect(newestRoot(request)).toBe('/k/1.root.json')
    expect(localReleaseArgs(request).filter(arg => arg === '--root')).toHaveLength(1)
    expect(localReleaseArgs(request)).toContain('/k/1.root.json')
    expect(probeArgs(request)).toEqual(['delorun/apps/release/scripts/probe-log.ts', '--root', '/k/1.root.json', '--log-submit', request.log.submit])
  })

  it('takes --root more than once, oldest first, and gives the whole chain to signing and verification', () => {
    const request = parseCutArgs([...BASE, '--root', '/k/2.root.json'])
    expect(request.roots).toEqual(['/k/1.root.json', '/k/2.root.json'])
    expect(newestRoot(request)).toBe('/k/2.root.json')
    const args = localReleaseArgs(request)
    expect(args.slice(args.indexOf('--root'), args.indexOf('--root') + 4)).toEqual(['--root', '/k/1.root.json', '--root', '/k/2.root.json'])
    expect(args.filter(arg => arg === '--root')).toHaveLength(2)
  })

  it('gives only the newest root to the log probe, which probes the log that root names', () => {
    const request = parseCutArgs([...BASE, '--root', '/k/2.root.json', '--root', '/k/3.root.json'])
    expect(probeArgs(request)).toEqual(['delorun/apps/release/scripts/probe-log.ts', '--root', '/k/3.root.json', '--log-submit', request.log.submit])
    expect(probeArgs(request)).not.toContain('/k/1.root.json')
    expect(probeArgs(request)).not.toContain('/k/2.root.json')
  })

  it('refuses an empty --root', () => {
    expect(() => parseCutArgs([...BASE, '--root', ''])).toThrow('pass --root')
  })

  it('refuses a version that is not a preview or release candidate nor a release, an unknown platform and an unknown flag', () => {
    expect(() => parseCutArgs(['--version', '0.5', ...BASE.slice(2)])).toThrow('not a preview or release candidate')
    expect(() => parseCutArgs(['--version', '0.05.0', ...BASE.slice(2)])).toThrow('not a preview or release candidate')
    expect(() => parseCutArgs(['--version', '0.5.0-1', ...BASE.slice(2)])).toThrow('not a preview or release candidate')
    expect(() => parseCutArgs(['--version', '0.1.0-preview.0', ...BASE.slice(2)])).toThrow('not a preview or release candidate')
    expect(() => parseCutArgs(['--version', '0.1.0-preview.1.0', ...BASE.slice(2)])).toThrow('not a preview or release candidate')
    expect(() => parseCutArgs(['--version', '0.1.0-preview.01', ...BASE.slice(2)])).toThrow('not a preview or release candidate')
    expect(() => parseCutArgs(['--version', '0.1.0-preview.1.01', ...BASE.slice(2)])).toThrow('not a preview or release candidate')
    expect(() => parseCutArgs(['--version', '0.1.0-preview.1.1.1', ...BASE.slice(2)])).toThrow('not a preview or release candidate')
    expect(() => parseCutArgs(['--version', '0.1.0-beta.1', ...BASE.slice(2)])).toThrow('not a preview or release candidate')
    expect(() => parseCutArgs([...BASE, '--platform', 'plan9-x64'])).toThrow('not one of')
    expect(() => parseCutArgs([...BASE, '--artifacts', 'maybe'])).toThrow('build or existing')
    expect(() => parseCutArgs([...BASE, '--nope'])).toThrow()
  })

  it('defaults the work directory to the channel parent, the notes file under it and the summary to the number', () => {
    const request = parseCutArgs(BASE)
    expect(request).toMatchObject({ number: 2, work: '/c', highlights: '/c/notes-0.1.0-rc.2.txt', summary: 'Release candidate 2.', platforms: ['linux-x64'], artifacts: 'existing', dryRun: false })
    expect(request.log.submit).toBe('https://log2025-1.rekor.sigstore.dev/api/v2/log/entries')
  })

  it('takes the log endpoints, highlights file and closure directory from flags', () => {
    const request = parseCutArgs([...BASE, '--highlights', '/h/n.txt', '--log-submit', 'http://127.0.0.1:1/s', '--log-checkpoint', 'http://127.0.0.1:1/c', '--log-tiles', 'http://127.0.0.1:1/t/', '--closures-from', '/x', '--dry-run'])
    expect(request).toMatchObject({ highlights: '/h/n.txt', closuresFrom: '/x', dryRun: true, log: { submit: 'http://127.0.0.1:1/s', checkpoint: 'http://127.0.0.1:1/c', tiles: 'http://127.0.0.1:1/t/' } })
  })
})

describe('cut-rc plan', () => {
  it('reads previews and release candidates, and names each series in the default summary', () => {
    const preview = parseCutArgs(['--version', '0.1.0-preview.3', ...BASE.slice(2)])
    expect(preview).toMatchObject({ kind: 'preview', number: 3, summary: 'Preview 3.', highlights: '/c/notes-0.1.0-preview.3.txt' })
    expect(parseCutArgs(BASE)).toMatchObject({ kind: 'rc', number: 2 })
  })

  it('reads a release version, step 2 of a release, with no predecessor and a release summary', () => {
    const release = parseCutArgs(['--version', '0.5.0', ...BASE.slice(2)])
    expect(release).toMatchObject({ kind: 'release', number: 0, iteration: undefined, summary: 'Release 0.5.0.', highlights: '/c/notes-0.5.0.txt' })
    expect(previousCandidate(release, ['0.1.0-preview.4', '0.4.0'])).toBeUndefined()
    expect(localReleaseArgs(release)).toContain('--notes')
  })

  it('signs notes for every candidate, the first preview included', () => {
    for (const version of ['0.1.0-preview.1', '0.1.0-preview.2', '0.1.0-rc.1']) {
      const request = parseCutArgs(['--version', version, ...BASE.slice(2)])
      expect(localReleaseArgs(request)).toContain('--notes')
      expect(planSteps(request).map(step => step.id)).toEqual(['tree', 'probe', 'changelog', 'highlights', 'clear-stages', 'closure', 'sign', 'verify', 'shake', 'smoke'])
    }
  })

  it('never allows the builder\'s paths in the signed closure unless the person passes --allow-builder-paths', () => {
    expect(parseCutArgs(BASE)).toMatchObject({ artifacts: 'existing', allowBuilderPaths: false })
    expect(localReleaseArgs(parseCutArgs(BASE))).not.toContain('--allow-builder-paths')
    expect(localReleaseArgs(parseCutArgs([...BASE, '--artifacts', 'build']))).not.toContain('--allow-builder-paths')
    expect(localReleaseArgs(parseCutArgs([...BASE, '--allow-builder-paths']))).toContain('--allow-builder-paths')
  })

  it('accepts a private test build between two candidates and names it in the default summary', () => {
    expect(parseCutArgs(['--version', '0.1.0-preview.1.1', ...BASE.slice(2)])).toMatchObject({ kind: 'preview', number: 1, iteration: 1, summary: 'Preview 1.1.', highlights: '/c/notes-0.1.0-preview.1.1.txt' })
    expect(parseCutArgs(BASE)).toMatchObject({ iteration: undefined, summary: 'Release candidate 2.' })
  })

  it('updates an iteration from the one before it and the first iteration from its preview', () => {
    const at = (version: string) => parseCutArgs(['--version', version, ...BASE.slice(2)])
    expect(previousCandidate(at('0.1.0-preview.1.1'), ['0.1.0-preview.1'])).toBe('0.1.0-preview.1')
    expect(previousCandidate(at('0.1.0-preview.1.2'), ['0.1.0-preview.1', '0.1.0-preview.1.1'])).toBe('0.1.0-preview.1.1')
    expect(previousCandidate(at('0.1.0-preview.1'), [])).toBeUndefined()
  })

  it('updates a plain candidate from the newest lower candidate of its series, which may be an iteration', () => {
    const at = (version: string) => parseCutArgs(['--version', version, ...BASE.slice(2)])
    expect(previousCandidate(at('0.1.0-preview.2'), ['0.1.0-preview.1', '0.1.0-preview.1.1'])).toBe('0.1.0-preview.1.1')
    expect(previousCandidate(at('0.1.0-preview.2'), ['0.1.0-preview.1'])).toBe('0.1.0-preview.1')
    expect(previousCandidate(at('0.1.0-preview.2'), ['0.1.0-preview.1.1', '0.1.0-preview.3', '0.1.0-rc.1', '0.2.0-preview.1'])).toBe('0.1.0-preview.1.1')
    expect(previousCandidate(at('0.1.0-preview.2'), ['0.1.0-rc.1'])).toBeUndefined()
    expect(previousCandidate(at('0.1.0-rc.1'), ['0.1.0-preview.2'])).toBeUndefined()
  })

  it('plans the highlights step and drops the build steps with --closures-from', () => {
    expect(planSteps(parseCutArgs([...BASE, '--closures-from', '/x'])).map(step => step.id)).toEqual(['tree', 'probe', 'changelog', 'highlights', 'sign', 'verify', 'shake', 'smoke'])
  })

  it("runs shake's release set against the channel before the smoke, its report in --work", () => {
    const request = parseCutArgs(BASE)
    expect(shakeArgs(request)).toEqual(['delorun/apps/shake/src/run.ts', '--set', 'release', '--channel', request.channel, '--keys', request.keys, '--report', join(request.work, 'shake-0.1.0-rc.2.json')])
    expect(shakeArgs(parseCutArgs([...BASE, '--smoke-previous', '0.1.0-rc.1'])).slice(-2)).toEqual(['--previous', '0.1.0-rc.1'])
    expect(planSteps(request).map(step => step.id).slice(-2)).toEqual(['shake', 'smoke'])
  })

  it('ends with the installed-release smoke against the channel, within its budget, unless --no-smoke', () => {
    const request = parseCutArgs([...BASE, '--smoke-minutes', '20'])
    expect(smokeArgs(request)).toEqual(['delorun/apps/release/scripts/installed-smoke.ts', '--channel', request.channel, '--version', '0.1.0-rc.2', '--keys', request.keys, '--budget-minutes', '20', '--log', join(request.work, 'installed-smoke-0.1.0-rc.2.log')])
    expect(planSteps(request).at(-1)?.title).toContain('at most 20 min')
    expect(planSteps(parseCutArgs([...BASE, '--no-smoke'])).map(step => step.id)).not.toContain('smoke')
    expect(planSteps(parseCutArgs([...BASE, '--no-smoke'])).map(step => step.id)).not.toContain('shake')
    expect(parseCutArgs(BASE).smokePrevious).toBeUndefined()
    expect(smokeArgs(parseCutArgs([...BASE, '--smoke-previous', '0.1.0-rc.1'])).slice(-2)).toEqual(['--previous', '0.1.0-rc.1'])
    expect(() => parseCutArgs([...BASE, '--smoke-minutes', '0'])).toThrow(/--smoke-minutes/u)
  })

  it('passes key files by path and prints the by-hand commands in --dry-run', () => {
    const lines: string[] = []
    printPlan(parseCutArgs(BASE), line => lines.push(line))
    const text = lines.join('\n')
    expect(text).toContain('/k/targets.pem')
    expect(text).not.toContain('PRIVATE KEY')
    expect(text).toContain('git tag -a v0.1.0-rc.2 abc123')
    expect(text).toContain('rc update --check')
    expect(text).toContain('--log-poll-seconds 30')
  })

  it('prints the whole chain in the signing step and only the newest root in the probe step', () => {
    const lines: string[] = []
    printPlan(parseCutArgs([...BASE, '--root', '/k/2.root.json']), line => lines.push(line))
    const text = lines.join('\n')
    expect(text).toContain('--root /k/1.root.json --root /k/2.root.json')
    expect(text).toContain('probe-log.ts --root /k/2.root.json')
    expect(text).not.toContain('probe-log.ts --root /k/1.root.json')
  })
})

describe('clearing stale closure build stages', () => {
  /** A process id above every kernel's limit, so no process has it. */
  const GONE = 2147483646

  /**
   * A temporary directory removed when the test ends. It is made here because the release specs' shared helpers start
   * processes, which a unit spec may not import.
   * @param test - the running test.
   * @returns the directory's path.
   */
  function scratch(test: TestContext): string {
    const directory = mkdtempSync(join(tmpdir(), 'delorun-release-stages-'))
    test.onTestFinished(() => { rmSync(directory, { recursive: true, force: true }) })
    return directory
  }

  /**
   * Make a directory as `build-closure` makes a build root: its marker, and one file of a build.
   * @param path - the directory.
   */
  function stage(path: string): void {
    mkdirSync(path, { recursive: true })
    writeFileSync(join(path, BUILD_ROOT_MARKER), '')
    writeFileSync(join(path, 'source.txt'), 'a build\n')
  }

  /**
   * A fixed build root in a scratch directory, with a unique build root beside it.
   * @param test - the running test.
   * @returns the fixed root.
   */
  function roots(test: TestContext): string {
    const root = join(scratch(test), 'build')
    stage(root)
    stage(`${root}-unique1`)
    return root
  }

  it('refuses, and removes nothing, while the process the fixed root\'s lock names still runs', (test) => {
    const root = roots(test)
    writeFileSync(`${root}.lock`, `${String(process.pid)}\n`)
    expect(() => clearStaleStages(root)).toThrow(`${root}.lock names process ${String(process.pid)}, which runs: another build holds the build root. If \`ps -p ${String(process.pid)} -o args=\` shows no build-closure, the id belongs to an unrelated process`)
    expect(readFileSync(join(root, 'source.txt'), 'utf8')).toBe('a build\n')
    expect(readFileSync(join(`${root}-unique1`, 'source.txt'), 'utf8')).toBe('a build\n')
    expect(readFileSync(`${root}.lock`, 'utf8')).toBe(`${String(process.pid)}\n`)
  })

  it('removes a lock whose process has gone, then the fixed and unique roots that carry the marker, and gives up the lock it held', (test) => {
    const root = roots(test)
    writeFileSync(`${root}.lock`, `${String(GONE)}\n`)
    expect(clearStaleStages(root).sort()).toEqual([root, `${root}-unique1`, `${root}.lock`].sort())
    for (const path of [root, `${root}-unique1`, `${root}.lock`]) expect(existsSync(path)).toBe(false)
  })

  it.for([{ name: 'empty', text: '' }, { name: 'malformed', text: 'not a process\n' }])('removes a lock that names no process ($name), then the roots, and leaves no file of its own behind', ({ text }, test) => {
    const root = roots(test)
    writeFileSync(`${root}.lock`, text)
    expect(clearStaleStages(root).sort()).toEqual([root, `${root}-unique1`, `${root}.lock`].sort())
    expect(readdirSync(dirname(root))).toEqual([])
  })

  it('refuses a lock that is a link, and removes nothing, neither the link nor what it names', (test) => {
    const root = roots(test)
    const target = join(dirname(root), 'elsewhere.txt')
    writeFileSync(target, `${String(GONE)}\n`)
    symlinkSync(target, `${root}.lock`)
    expect(() => clearStaleStages(root)).toThrow(`${root}.lock is not a regular file, so no build wrote it; remove it by hand`)
    expect(readFileSync(target, 'utf8')).toBe(`${String(GONE)}\n`)
    expect(existsSync(`${root}.lock`)).toBe(true)
    expect(existsSync(join(root, 'source.txt'))).toBe(true)
    expect(existsSync(join(`${root}-unique1`, 'source.txt'))).toBe(true)
  })

  it('keeps a unique root whose marker is a link', (test) => {
    const root = roots(test)
    const linked = `${root}-linked-marker`
    mkdirSync(linked)
    symlinkSync(join(root, BUILD_ROOT_MARKER), join(linked, BUILD_ROOT_MARKER))
    expect(clearStaleStages(root).sort()).toEqual([root, `${root}-unique1`].sort())
    expect(existsSync(linked)).toBe(true)
  })

  it('keeps a unique root whose marker this user may not read, and goes on with the others', (test) => {
    const root = roots(test)
    const other = `${root}-another-user`
    stage(other)
    writeFileSync(join(other, BUILD_ROOT_MARKER), `${String(GONE)}\n`)
    chmodSync(join(other, BUILD_ROOT_MARKER), 0o000)
    expect(clearStaleStages(root).sort()).toEqual([root, `${root}-unique1`].sort())
    expect(existsSync(join(other, BUILD_ROOT_MARKER))).toBe(true)
  })

  it('removes the fixed root a finished build left without a lock', (test) => {
    const root = roots(test)
    expect(clearStaleStages(root).sort()).toEqual([root, `${root}-unique1`].sort())
    expect(existsSync(`${root}.lock`)).toBe(false)
  })

  it('keeps a directory without the marker, one of another name, and a link to a marked directory', (test) => {
    const root = roots(test)
    const parent = dirname(root)
    mkdirSync(`${root}-unmarked`)
    stage(join(parent, 'other'))
    stage(join(parent, 'elsewhere'))
    symlinkSync(join(parent, 'elsewhere'), `${root}-link`)
    expect(clearStaleStages(root).sort()).toEqual([root, `${root}-unique1`].sort())
    expect(existsSync(`${root}-unmarked`)).toBe(true)
    expect(existsSync(join(parent, 'other', 'source.txt'))).toBe(true)
    expect(existsSync(join(parent, 'elsewhere', 'source.txt'))).toBe(true)
    expect(existsSync(`${root}-link`)).toBe(true)
  })

  it('keeps the directory of a running build from existing artifacts, which its marker names, and removes one whose build has gone', async (test) => {
    const root = roots(test)
    const running = await claimBuildRoot(root, 'unique')
    expect(readFileSync(join(running.path, BUILD_ROOT_MARKER), 'utf8')).toBe(`${String(process.pid)}\n`)
    writeFileSync(join(`${root}-unique1`, BUILD_ROOT_MARKER), `${String(GONE)}\n`)
    expect(clearStaleStages(root).sort()).toEqual([root, `${root}-unique1`].sort())
    expect(existsSync(join(running.path, BUILD_ROOT_MARKER))).toBe(true)
    await running.release()
    expect(existsSync(running.path)).toBe(false)
  })

  it('removes nothing when the build root\'s parent does not exist', (test) => {
    expect(clearStaleStages(join(scratch(test), 'missing', 'build'))).toEqual([])
  })
})
