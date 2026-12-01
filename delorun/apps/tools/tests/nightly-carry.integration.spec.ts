import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { CHECK_TIMEOUT_MS, CORPORA, carryNight, dailyPoints, findRedo, judgeCheck, parseArgs, readCorpora, readState, resolveBase, sandboxed, type Change, type CheckRunner } from '../src/carry/nightly.ts'

let root: string
let source: string
let corpus: string
let state: string

/** Run git in the fixture's source repository at a fixed commit date. */
function git(args: readonly string[], date = '2026-11-15T10:00:00Z', cwd = source): string {
  return execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args], {
    cwd, encoding: 'utf8', timeout: 60_000, env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
  }).trim()
}

/** Ten numbered lines, with some replaced. */
function lines(replace: Record<number, string> = {}): string {
  return Array.from({ length: 10 }, (_, index) => replace[index + 1] ?? `line ${index + 1}`).join('\n') + '\n'
}

/** Commit the whole file on `main` at a date, as `lines(replace)`, and return the commit. */
function upstream(replace: Record<number, string>, date: string): string {
  writeFileSync(join(source, 'pkg/src/a.ts'), lines(replace))
  git(['commit', '--quiet', '-am', `upstream ${date}`], date)
  return git(['rev-parse', 'HEAD'])
}

/** Write a change into the corpus: its edit of one line and its check file, as a patch against the base. */
function change(id: string, line: number, base: string): void {
  git(['checkout', '--quiet', '-b', `change-${id}`, base])
  const text = readFileSync(join(source, 'pkg/src/a.ts'), 'utf8').split('\n')
  text[line - 1] = `edited by ${id}`
  writeFileSync(join(source, 'pkg/src/a.ts'), text.join('\n'))
  mkdirSync(join(source, 'pkg/tests'), { recursive: true })
  writeFileSync(join(source, `pkg/tests/carry-${id}.spec.ts`), `// check ${id}\n`)
  git(['add', '-A'])
  mkdirSync(join(corpus, id), { recursive: true })
  writeFileSync(join(corpus, id, 'change.patch'), `${git(['diff', '--cached', '--binary'])}\n`)
  git(['reset', '--quiet', '--hard'])
  git(['checkout', '--quiet', 'main'])
  git(['branch', '--quiet', '-D', `change-${id}`])
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'nightly-carry-'))
  source = join(root, 'source')
  corpus = join(root, 'corpus')
  state = join(root, 'state')
  mkdirSync(join(source, 'pkg/src'), { recursive: true })
  mkdirSync(corpus)
  git(['init', '--quiet', '--initial-branch=main'])
  writeFileSync(join(source, 'pkg/src/a.ts'), lines())
  git(['add', '-A'])
  git(['commit', '--quiet', '-m', 'base'])
  const base = git(['rev-parse', 'HEAD'])
  writeFileSync(join(corpus, 'base'), `${base}\n`)
  change('x', 2, base)
  change('y', 9, base)
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

const night = (to: string, date: string, checks?: { clone: string, runner: CheckRunner }) =>
  carryNight({ source, to, state, date, changes: readCorpora([corpus]), ...checks === undefined ? {} : { checks } })

describe('dailyPoints', () => {
  it('takes each day\'s head at 14:00 UTC, then the night\'s commit', () => {
    const base = git(['rev-parse', 'HEAD'])
    const first = upstream({ 5: 'a' }, '2026-11-16T09:00:00Z')
    upstream({ 6: 'b' }, '2026-11-16T15:00:00Z')
    const third = upstream({ 7: 'c' }, '2026-11-18T09:00:00Z')
    const last = upstream({ 8: 'd' }, '2026-11-18T20:00:00Z')
    // 11-16 14:00 is `first`; 11-17 14:00 is the 15:00 commit of the 16th; 11-18 14:00 is `third`; then the end.
    expect(dailyPoints(source, base, last)).toEqual([first, git(['rev-parse', 'HEAD~2']), third, last])
  })

  it('resolves a dated base to main\'s first-parent head at that time, and a commit to itself', () => {
    const day1 = upstream({ 5: 'upstream 5' }, '2026-11-16T10:00:00Z')
    const day2 = upstream({ 5: 'upstream 5', 6: 'upstream 6' }, '2026-11-17T10:00:00Z')
    expect(resolveBase(source, 'main 2026-11-16T14:00:00Z')).toBe(day1)
    expect(resolveBase(source, 'main 2026-11-17T14:00:00Z')).toBe(day2)
    expect(resolveBase(source, day1.slice(0, 12))).toBe(day1)
    expect(() => resolveBase(source, 'main 2000-01-01T00:00:00Z')).toThrow(/no commit before/u)
  })

  it('walks main oldest first, so a later commit with an older date never becomes the base', () => {
    const day1 = upstream({ 5: 'upstream 5' }, '2026-11-16T10:00:00Z')
    upstream({ 5: 'upstream 5', 6: 'upstream 6' }, '2026-11-17T10:00:00Z')
    // A stale branch fast-forwarded in: committed after day2, dated before day1's moment.
    upstream({ 5: 'upstream 5', 6: 'upstream 6', 7: 'stale 7' }, '2026-11-15T10:00:00Z')
    expect(resolveBase(source, 'main 2026-11-16T14:00:00Z')).toBe(day1)
  })

  it('refuses a malformed base with a message that names it', () => {
    upstream({ 5: 'upstream 5' }, '2026-11-16T10:00:00Z')
    for (const base of ['main 2026-11-16', 'main 2026-13-01T14:00:00Z', 'main 2026-02-30T14:00:00Z']) {
      expect(() => resolveBase(source, base)).toThrow(/is not "main <YYYY-MM-DDTHH:MM:SSZ>"/u)
    }
    expect(() => resolveBase(source, '--all')).toThrow(/neither "main <time>" nor a commit/u)
    expect(() => resolveBase(source, 'Main 2026-11-16T14:00:00Z')).toThrow(/neither "main <time>" nor a commit/u)
  })

  it('is empty when nothing is new', () => {
    const head = git(['rev-parse', 'HEAD'])
    expect(dailyPoints(source, head, head)).toEqual([])
  })
})

describe('carryNight', () => {
  it('carries clean changes and holds a conflicting one for a redo', () => {
    const day1 = upstream({ 5: 'upstream 5' }, '2026-11-16T10:00:00Z')
    const day2 = upstream({ 2: 'upstream rewrote line 2' }, '2026-11-17T10:00:00Z')
    const report = night(day2, '2026-11-17')
    expect(report.updates.map(update => update.point)).toEqual([day1, day2])
    expect(report.updates[0]?.carries.map(carry => carry.outcome)).toEqual(['clean', 'clean'])
    expect(report.updates[1]?.carries.map(carry => [carry.id, carry.outcome])).toEqual([['x', 'conflict'], ['y', 'clean']])
    expect(report.clean).toBe(1)
    expect(report.redoNeeded).toEqual([{ id: 'x', target: day2, reason: 'conflict' }])
    expect(report.updatesWithoutHand).toEqual({ count: 1, of: 2 })
    expect(report.line).toBe(`nightly carry ${day2.slice(0, 10)}: clean 1/2, new conflicts 1, redo needed 1, updates without hand resolution 1/2 (tonight 1/2)`)
    const x = readState(state).changes.x
    expect(x).toMatchObject({ status: 'redo-needed', point: day1, target: day2 })
    expect(existsSync(join(state, 'reports', `2026-11-17-${day2.slice(0, 10)}.json`))).toBe(true)
    expect(report.rewound).toBe(false)
  })

  it('keeps holding a change with no redo, and applies a stored redo on a later night', () => {
    upstream({ 2: 'upstream rewrote line 2' }, '2026-11-16T10:00:00Z')
    const target = git(['rev-parse', 'HEAD'])
    night(target, '2026-11-16')
    const day2 = upstream({ 2: 'upstream rewrote line 2', 7: 'upstream 7' }, '2026-11-17T10:00:00Z')
    const held = night(day2, '2026-11-17')
    expect(held.updates[0]?.carries.find(carry => carry.id === 'x')?.outcome).toBe('held')
    expect(held.redoNeeded.map(entry => entry.target)).toEqual([day2])

    // The redo is made against the commit the report names, from the request alone, with the check file.
    git(['checkout', '--quiet', '--detach', day2])
    writeFileSync(join(source, 'pkg/src/a.ts'), lines({ 2: 'upstream rewrote line 2, edited by x', 7: 'upstream 7' }))
    mkdirSync(join(source, 'pkg/tests'), { recursive: true })
    writeFileSync(join(source, 'pkg/tests/carry-x.spec.ts'), '// check x\n')
    git(['add', '-A'])
    mkdirSync(join(state, 'redo', 'x'), { recursive: true })
    writeFileSync(join(state, 'redo', 'x', `${day2.slice(0, 12)}.patch`), `${git(['diff', '--cached', '--binary'])}\n`)
    git(['reset', '--quiet', '--hard'])
    git(['checkout', '--quiet', 'main'])

    const day3 = upstream({ 2: 'upstream rewrote line 2', 7: 'upstream 7', 9: 'upstream 9' }, '2026-11-18T10:00:00Z')
    const redone = night(day3, '2026-11-18')
    // y's own line 9 now conflicts; x is redone at day2 and carried onto day3.
    expect(redone.updates[0]?.carries.map(carry => [carry.id, carry.outcome])).toEqual([['x', 'redone'], ['y', 'conflict']])
    expect(readState(state).changes.x).toMatchObject({ status: 'clean', point: day3 })
    expect(readState(state).nights.map(record => [record.updates, record.updatesNeedingHand])).toEqual([[1, 1], [1, 1], [1, 1]])
  })

  it('holds a change whose check fails at the night\'s commit where it stood before the night', () => {
    const base = git(['rev-parse', 'HEAD'])
    const day1 = upstream({ 5: 'upstream 5' }, '2026-11-16T10:00:00Z')
    const clone = join(root, 'clone')
    execFileSync('git', ['clone', '--quiet', source, clone], { timeout: 60_000 })
    const seen: string[] = []
    const runner: CheckRunner = (dir, spec) => {
      seen.push(spec)
      expect(readFileSync(join(dir, 'pkg/src/a.ts'), 'utf8')).toContain('upstream 5')
      return spec.endsWith('carry-y.spec.ts') ? { pass: false, detail: ['Tests  1 failed (1)'] } : { pass: true, detail: [] }
    }
    const report = night(day1, '2026-11-16', { clone, runner })
    expect(seen).toEqual(['pkg/tests/carry-x.spec.ts', 'pkg/tests/carry-y.spec.ts'])
    expect(report.updates[0]?.carries.map(carry => carry.outcome)).toEqual(['clean', 'check-failed'])
    expect(report.redoNeeded).toEqual([{ id: 'y', target: day1, reason: 'check' }])
    expect(readState(state).changes.y).toMatchObject({ status: 'redo-needed', point: base })
    // The check clone is left at the night's commit, without the changes.
    expect(readFileSync(join(clone, 'pkg/src/a.ts'), 'utf8')).toBe(lines({ 5: 'upstream 5' }))
    expect(existsSync(join(clone, 'pkg/tests/carry-y.spec.ts'))).toBe(false)
  })

  it('hands the check clone a diff that ends in a blank context line intact', () => {
    // The edited file sorts after the check, and its hunk ends at a blank line, so the diff's last line is one space.
    mkdirSync(join(source, 'pkg/zz'), { recursive: true })
    writeFileSync(join(source, 'pkg/zz/b.ts'), 'one\ntwo\nthree\nfour\nfive\n\n')
    git(['add', '-A'])
    git(['commit', '--quiet', '-m', 'second file'], '2026-11-15T11:00:00Z')
    const base = git(['rev-parse', 'HEAD'])
    writeFileSync(join(source, 'pkg/zz/b.ts'), 'one\ntwo\nTHREE\nfour\nfive\n\n')
    mkdirSync(join(source, 'pkg/tests'), { recursive: true })
    writeFileSync(join(source, 'pkg/tests/carry-w.spec.ts'), '// check w\n')
    git(['add', '-A'])
    const patch = execFileSync('git', ['diff', '--cached', '--binary'], { cwd: source, encoding: 'utf8', timeout: 60_000 })
    expect(patch.endsWith('\n \n')).toBe(true)
    git(['reset', '--quiet', '--hard'])
    expect(execFileSync('git', ['diff', '--cached'], { cwd: source, encoding: 'utf8', timeout: 60_000 })).toBe('')
    for (const id of ['x', 'y']) rmSync(join(corpus, id), { recursive: true })
    mkdirSync(join(corpus, 'w'))
    writeFileSync(join(corpus, 'w', 'change.patch'), patch)
    writeFileSync(join(corpus, 'base'), `${base}\n`)
    const day1 = upstream({ 1: 'upstream 1' }, '2026-11-16T10:00:00Z')
    const clone = join(root, 'clone')
    execFileSync('git', ['clone', '--quiet', source, clone], { timeout: 60_000 })
    const report = night(day1, '2026-11-16', { clone, runner: () => ({ pass: true, detail: [] }) })
    expect(report.updates[0]?.carries).toEqual([{ id: 'w', point: day1, outcome: 'clean' }])
  })

  it('does nothing new when the night\'s commit is the last point', () => {
    const day1 = upstream({ 5: 'a' }, '2026-11-16T10:00:00Z')
    night(day1, '2026-11-16')
    const again = night(day1, '2026-11-17')
    expect(again.updates).toEqual([])
    expect(again.clean).toBe(2)
    expect(readState(state).nights).toHaveLength(1)
    expect(readdirSync(join(state, 'reports'))).toEqual([`2026-11-16-${day1.slice(0, 10)}.json`])
  })

  it('reports a change whose check fails again as still held, not as a new failure', () => {
    const day1 = upstream({ 5: 'upstream 5' }, '2026-11-16T10:00:00Z')
    const clone = join(root, 'clone')
    execFileSync('git', ['clone', '--quiet', source, clone], { timeout: 60_000 })
    const runner: CheckRunner = (_dir, spec) => ({ pass: !spec.endsWith('carry-y.spec.ts'), detail: [] })
    night(day1, '2026-11-16', { clone, runner })
    const day2 = upstream({ 5: 'upstream 5', 6: 'upstream 6' }, '2026-11-17T10:00:00Z')
    execFileSync('git', ['pull', '--quiet', '--ff-only'], { cwd: clone, timeout: 60_000 })
    const second = night(day2, '2026-11-17', { clone, runner })
    expect(second.updates[0]?.carries.map(carry => carry.outcome)).toEqual(['clean', 'held'])
    expect(second.line).toContain('new conflicts 0')
  })

  it('reports a redo that fails its check as a new failure, not as still held', () => {
    const day1 = upstream({ 2: 'upstream rewrote line 2' }, '2026-11-16T10:00:00Z')
    expect(night(day1, '2026-11-16').updates[0]?.carries.find(carry => carry.id === 'x')?.outcome).toBe('conflict')
    git(['checkout', '--quiet', '--detach', day1])
    writeFileSync(join(source, 'pkg/src/a.ts'), lines({ 2: 'upstream rewrote line 2, edited by x' }))
    mkdirSync(join(source, 'pkg/tests'), { recursive: true })
    writeFileSync(join(source, 'pkg/tests/carry-x.spec.ts'), '// check x\n')
    git(['add', '-A'])
    mkdirSync(join(state, 'redo', 'x'), { recursive: true })
    writeFileSync(join(state, 'redo', 'x', `${day1.slice(0, 12)}.patch`), `${git(['diff', '--cached', '--binary'])}\n`)
    git(['reset', '--quiet', '--hard'])
    git(['checkout', '--quiet', 'main'])
    const day2 = upstream({ 2: 'upstream rewrote line 2', 5: 'upstream 5' }, '2026-11-17T10:00:00Z')
    const clone = join(root, 'clone')
    execFileSync('git', ['clone', '--quiet', source, clone], { timeout: 60_000 })
    const runner: CheckRunner = (_dir, spec) => ({ pass: !spec.endsWith('carry-x.spec.ts'), detail: [] })
    const second = night(day2, '2026-11-17', { clone, runner })
    expect(second.updates[0]?.carries.map(carry => [carry.id, carry.outcome])).toEqual([['x', 'check-failed'], ['y', 'clean']])
    // Held where it stood before the night, the base, now needing a redo at day2: the redo made for day1 failed.
    expect(readState(state).changes.x).toMatchObject({ status: 'redo-needed', reason: 'check', target: day2 })
    expect(readState(state).changes.x?.point).not.toBe(day1)
  })

  it('writes nothing when a check cannot run, so a broken sandbox does not hold every change', () => {
    const day1 = upstream({ 5: 'upstream 5' }, '2026-11-16T10:00:00Z')
    const clone = join(root, 'clone')
    execFileSync('git', ['clone', '--quiet', source, clone], { timeout: 60_000 })
    const runner: CheckRunner = () => { throw new Error('carry: the check did not run to a result') }
    expect(() => night(day1, '2026-11-16', { clone, runner })).toThrow(/did not run to a result/u)
    expect(existsSync(join(state, 'state.json'))).toBe(false)
  })

  it('flags a night whose commit does not descend from the last point', () => {
    const day1 = upstream({ 5: 'upstream 5' }, '2026-11-16T10:00:00Z')
    night(day1, '2026-11-16')
    git(['reset', '--quiet', '--hard', 'HEAD~1'])
    const other = upstream({ 6: 'rewritten' }, '2026-11-17T10:00:00Z')
    const report = night(other, '2026-11-17')
    expect(report.rewound).toBe(true)
    expect(report.updates.map(update => update.point)).toEqual([other])
    expect(report.line).toContain('history rewound')
  })
})

describe('judgeCheck', () => {
  const ran = (status: number | null, stdout: string, extra: { signal?: NodeJS.Signals, error?: Error } = {}) => ({ status, stdout, stderr: '', signal: extra.signal ?? null, ...(extra.error === undefined ? {} : { error: extra.error }) })

  it('holds the change for every way the check itself fails', () => {
    expect(judgeCheck('a.spec.ts', ran(0, ' Test Files  1 passed (1)\n      Tests  2 passed (2)\n')).pass).toBe(true)
    expect(judgeCheck('a.spec.ts', ran(1, ' Test Files  1 failed (1)\n      Tests  1 failed (1)\nAssertionError: expected 1 to be 2\n')).pass).toBe(false)
    // A spec whose import no longer resolves, as a carried change or an upstream rename leaves it, coloured as vitest prints it.
    expect(judgeCheck('a.spec.ts', ran(1, ' \u001B[2mTest Files \u001B[22m \u001B[1m\u001B[31m1 failed\u001B[39m\u001B[22m (1)\n      Tests  no tests\n'))).toEqual({ pass: false, detail: ['Test Files  1 failed (1)', 'Tests  no tests'] })
    expect(judgeCheck('a.spec.ts', ran(1, 'No test files found, exiting with code 1\n')).pass).toBe(false)
    const timedOut = Object.assign(new Error('spawnSync bwrap ETIMEDOUT'), { code: 'ETIMEDOUT' })
    expect(judgeCheck('a.spec.ts', ran(null, '', { signal: 'SIGTERM', error: timedOut }))).toEqual({ pass: false, detail: [`a.spec.ts: no result within ${CHECK_TIMEOUT_MS / 1000} s`] })
  })

  it('stops the night when the machine, not the check, stopped the run', () => {
    expect(() => judgeCheck('a.spec.ts', ran(null, '', { signal: 'SIGKILL' }))).toThrow(/stopped by the machine \(SIGKILL\)/u)
    expect(() => judgeCheck('a.spec.ts', ran(1, 'bwrap: Creating new namespace failed: Operation not permitted\n'))).toThrow(/stopped by the machine/u)
    const missing = Object.assign(new Error('spawnSync bwrap ENOENT'), { code: 'ENOENT' })
    expect(() => judgeCheck('a.spec.ts', ran(null, '', { error: missing }))).toThrow(/ENOENT/u)
  })
})

describe('sandboxed', () => {
  it('lets a command write only its clone\'s work tree, not its git directory, with no home, no outside network and a cleared environment', () => {
    const clone = join(root, 'clone')
    mkdirSync(join(clone, '.git', 'hooks'), { recursive: true })
    // Outside /tmp, which the sandbox replaces with its own empty tmpfs: a path the user can write outside the sandbox.
    const outside = join('/var/tmp', `nightly-carry-probe-${process.pid}-${Date.now()}.txt`)
    const probe = [
      "const fs = require('node:fs'), os = require('node:os')",
      "fs.writeFileSync('inside.txt', 'x')",
      `let outside = 'refused'; try { fs.writeFileSync(${JSON.stringify(outside)}, 'x'); outside = 'written' } catch {}`,
      `const home = fs.readdirSync(${JSON.stringify(homedir())})`,
      "let hook = 'refused'; try { fs.writeFileSync('.git/hooks/post-checkout', 'x'); hook = 'written' } catch {}",
      'console.log(JSON.stringify({ outside, hook, home, interfaces: Object.keys(os.networkInterfaces()), env: Object.keys(process.env).sort() }))',
    ].join('\n')
    const result = sandboxed(clone, ['node', '-e', probe])
    expect(result.status, result.stderr).toBe(0)
    // The home directory is an empty tmpfs; the only entry it can show is the mount point of Node's own directory,
    // bound read-only when Node lives under the home directory.
    const node = dirname(dirname(realpathSync(process.execPath)))
    const home = node.startsWith(`${homedir()}/`) ? [relative(homedir(), node).split('/')[0]] : []
    expect(JSON.parse(result.stdout)).toEqual({ outside: 'refused', hook: 'refused', home, interfaces: ['lo'], env: ['CI', 'HOME', 'NO_COLOR', 'PATH', 'PWD'] })
    expect(existsSync(join(clone, 'inside.txt'))).toBe(true)
    expect(existsSync(outside)).toBe(false)
    expect(existsSync(join(clone, '.git', 'hooks', 'post-checkout'))).toBe(false)
    rmSync(outside, { force: true })
  })
})

describe('readCorpora and findRedo', () => {
  it('refuses a change with no check', () => {
    mkdirSync(join(corpus, 'z'))
    writeFileSync(join(corpus, 'z', 'change.patch'), 'diff --git a/pkg/src/a.ts b/pkg/src/a.ts\n--- a/pkg/src/a.ts\n+++ b/pkg/src/a.ts\n')
    expect(() => readCorpora([corpus])).toThrow(/z .*has no tests\/carry-<id>\.spec\.ts check/u)
  })

  it('matches a redo by an abbreviated commit of ten or more characters', () => {
    const changeX = readCorpora([corpus]).find(entry => entry.id === 'x') as Change
    mkdirSync(join(corpus, 'x', 'redo'), { recursive: true })
    writeFileSync(join(corpus, 'x', 'redo', '0123456789.patch'), '')
    writeFileSync(join(corpus, 'x', 'redo', '01234.patch'), '')
    expect(findRedo(state, changeX, '0123456789abcdef')).toBe(join(corpus, 'x', 'redo', '0123456789.patch'))
    expect(findRedo(state, changeX, '01234fffffffffff')).toBeUndefined()
  })

  it('reads the shipped corpora: forty changes on one base, each with its check', () => {
    const changes = readCorpora(CORPORA)
    expect(changes).toHaveLength(40)
    expect(new Set(changes.map(entry => entry.base))).toEqual(new Set(['main 2026-11-15T14:00:00Z']))
    expect(changes.every(entry => entry.spec.endsWith(`/tests/carry-${entry.id}.spec.ts`))).toBe(true)
  })
})

describe('parseArgs', () => {
  it('needs the source, the commit and the state', () => {
    expect(parseArgs(['--source', 's', '--to', 't'])).toEqual({ error: '--source, --to and --state are required' })
    expect(parseArgs(['--source', 's', '--to', 't', '--state', 'd', '--date', '2026-12-01'])).toEqual({ source: 's', to: 't', state: 'd', date: '2026-12-01' })
    expect(parseArgs(['--bogus', 'x'])).toEqual({ error: 'unknown or incomplete option --bogus' })
    expect(parseArgs(['--source', 's', '--to', 't', '--state', 'd', '--date', 'tonight'])).toEqual({ error: '--date must be YYYY-MM-DD' })
  })
})
