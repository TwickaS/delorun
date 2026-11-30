import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { checkHomeProcess, darwinProcessProgram, linuxProcessProgram, parsePsProgram, runsDelorunRelease, runsReleaseExecutable, SYSTEM_PROCESS_TABLE, type ProcessTable } from '../src/index.ts'

const HOME = '/nonexistent/delorun-home'
const ENTRY = `${HOME}/runtimes/0.1.0/app/node_modules/@delorun/cli/src/bin.js`
const NODE = `${HOME}/runtimes/0.1.0/node/bin/node`

describe('runsDelorunRelease', () => {
  const expected = { home: HOME }

  it('accepts Delorun run from the recorded release or one of its composed trees, whatever its command words', () => {
    // The launcher starts a home process with the person's own words, and the profile in DELORUN_PROFILE.
    expect(runsDelorunRelease([NODE, ENTRY], expected, '0.1.0')).toBe(true)
    expect(runsDelorunRelease([NODE, ENTRY, 'recover', 'rollback'], expected, '0.1.0')).toBe(true)
    expect(runsDelorunRelease([NODE, ENTRY, 'start', '--foreground', '--profile', 'default'], expected, '0.1.0')).toBe(true)
    expect(runsDelorunRelease([NODE, ENTRY, 'start', '--foreground'], expected, '0.1.0')).toBe(true)
    expect(runsDelorunRelease(['/usr/bin/node', '--import', 'file:///x/tsx.mjs', ENTRY, 'start', '--profile=work', '--foreground'], expected, '0.1.0')).toBe(true)
    const tree = `${HOME}/changes/harness/0.1.0/run/${'f'.repeat(64)}`
    expect(runsDelorunRelease([`${tree}/node/bin/node`, `${tree}/app/bin.js`, 'start', '--foreground'], expected, '0.1.0')).toBe(true)
  })

  it('accepts the checking command\'s own entry, as a source checkout starts its home process', () => {
    expect(runsDelorunRelease(['/usr/bin/node', '/src/delorun/apps/cli/src/bin.ts', 'start', '--foreground'], { ...expected, ownEntry: '/src/delorun/apps/cli/src/bin.ts' }, '0.1.0')).toBe(true)
    expect(runsDelorunRelease(['/usr/bin/node', '/src/delorun/apps/cli/src/bin.ts', 'start', '--foreground'], expected, '0.1.0')).toBe(false)
  })

  it('refuses everything else', () => {
    const refused: [string, readonly string[], string][] = [
      ['an unrelated program', ['/usr/bin/vim', 'notes.txt'], '0.1.0'],
      ['another release', [NODE, ENTRY, 'start', '--foreground'], '0.2.0'],
      ['a record whose release is not a version', [NODE, ENTRY, 'start', '--foreground'], '../0.1.0'],
      ['a relative entry', ['node', 'runtimes/0.1.0/bin.js', 'start', '--foreground'], '0.1.0'],
      ['an entry that climbs out', [NODE, `${HOME}/runtimes/0.1.0/../../evil.js`, 'start', '--foreground'], '0.1.0'],
      ['the release directory alone', [NODE, `${HOME}/runtimes/0.1.0`, 'start', '--foreground'], '0.1.0'],
      ['a composed tree with a short name', [NODE, `${HOME}/changes/harness/0.1.0/run/abc/bin.js`, 'start', '--foreground'], '0.1.0'],
      ['another home', [NODE, ENTRY.replace(HOME, '/other'), 'start', '--foreground'], '0.1.0'],
      ['a release directory whose name only begins with the release', [NODE, `${HOME}/runtimes/0.1.0-x/bin.js`], '0.1.0'],
      ['a home whose path only begins with the home\'s', [NODE, `${HOME}-2/runtimes/0.1.0/bin.js`], '0.1.0'],
      ['the node executable alone under the release', [NODE, 'start', '--foreground'], '0.1.0'],
    ]
    for (const [name, argv, runtime] of refused) expect(runsDelorunRelease(argv, expected, runtime), name).toBe(false)
  })
})

describe('runsReleaseExecutable', () => {
  const expected = { home: HOME, ownExecutable: '/usr/local/bin/node' }

  it('accepts the release\'s own Node, a composed tree\'s, and the checking command\'s Node', () => {
    expect(runsReleaseExecutable(NODE, expected, '0.1.0')).toBe(true)
    expect(runsReleaseExecutable(`${HOME}/changes/harness/0.1.0/run/${'f'.repeat(64)}/node/bin/node`, expected, '0.1.0')).toBe(true)
    expect(runsReleaseExecutable('/usr/local/bin/node', expected, '0.1.0')).toBe(true)
  })

  it('refuses another program, another release, and a prefix without a separator', () => {
    for (const executable of ['/usr/bin/tail', '/usr/bin/vim', `${HOME}/runtimes/0.2.0/node/bin/node`, `${HOME}/runtimes/0.1.0-x/node/bin/node`, `${HOME}-2/runtimes/0.1.0/node/bin/node`, 'node']) {
      expect(runsReleaseExecutable(executable, expected, '0.1.0'), executable).toBe(false)
    }
  })
})

describe('reading what a process runs', () => {
  it('parses ps -o uid=,args=', () => {
    expect(parsePsProgram('  501 /a/node /a/bin.js start --foreground\n')).toEqual({ uid: 501, argv: ['/a/node', '/a/bin.js', 'start', '--foreground'] })
    expect(parsePsProgram('')).toBeUndefined()
    expect(parsePsProgram('uid args\n')).toBeUndefined()
  })

  it.runIf(process.platform === 'linux')('reads this process\'s user and argument vector on Linux, and nothing for a process that does not exist', () => {
    const own = linuxProcessProgram(process.pid)
    expect(own?.uid).toBe(process.getuid!())
    expect(own?.executable).toBe(realpathSync(process.execPath))
    expect(own?.argv.length).toBeGreaterThan(0)
    expect(own?.argv).not.toContain('')
    expect(linuxProcessProgram(2 ** 22 + 1)).toBeUndefined()
  })
})

describe('checkHomeProcess', () => {
  it.runIf(process.platform === 'darwin')('reads a whole argument vector with ps -ww, past the 79 columns ps takes without a terminal', async () => {
    const long = `/${'a'.repeat(200)}/bin.js`
    const child = spawn('/bin/sh', ['-c', 'sleep 30', long], { stdio: 'ignore' })
    try {
      await once(child, 'spawn')
      expect(darwinProcessProgram(child.pid!)?.argv).toContain(long)
    } finally {
      child.kill('SIGKILL')
    }
  })

  it.runIf(process.platform === 'linux')('does not confirm a person\'s tail of a release file, whose arguments name the release but whose executable is tail', async () => {
    const home = mkdtempSync(join(tmpdir(), 'delorun-home-process-'))
    const file = join(home, 'runtimes', '0.1.0', 'x.js')
    mkdirSync(join(home, 'runtimes', '0.1.0'), { recursive: true })
    writeFileSync(file, '')
    const tail = spawn('tail', ['-f', file], { stdio: 'ignore' })
    try {
      await once(tail, 'spawn')
      const pid = tail.pid!
      const holder = { pid, processStart: SYSTEM_PROCESS_TABLE.start(pid)!, runtime: '0.1.0' }
      // Its arguments alone would pass; the executable the kernel runs does not.
      expect(runsDelorunRelease(linuxProcessProgram(pid)!.argv, { home }, '0.1.0')).toBe(true)
      expect(checkHomeProcess(holder, { home })).toEqual({ kind: 'unconfirmed', reason: 'not-a-home-process' })
    } finally {
      tail.kill('SIGKILL')
      rmSync(home, { recursive: true, force: true })
    }
  })

  it.runIf(process.platform === 'linux' || process.platform === 'darwin')('does not confirm a live unrelated process whose true start identity a record carries', async () => {
    const unrelated = spawn('sleep', ['30'], { stdio: 'ignore' })
    try {
      await once(unrelated, 'spawn')
      const pid = unrelated.pid!
      const processStart = SYSTEM_PROCESS_TABLE.start(pid)
      expect(processStart).toBeDefined()
      const holder = { pid, processStart: processStart!, runtime: '0.1.0' }
      // The record's start identity is the process's own, so checkHolder alone confirms it.
      expect(checkHomeProcess(holder, { home: HOME }, { ...SYSTEM_PROCESS_TABLE, program: () => ({ uid: process.getuid?.() ?? 0, argv: [NODE, ENTRY, 'start', '--foreground'] }) })).toEqual({ kind: 'confirmed' })
      expect(checkHomeProcess(holder, { home: HOME })).toEqual({ kind: 'unconfirmed', reason: 'not-a-home-process' })
    } finally {
      unrelated.kill('SIGKILL')
    }
  })

  it('confirms only with a program and a user id read, and the same user', () => {
    const table = (program: ProcessTable['program'], userId: ProcessTable['userId']): ProcessTable => ({ platform: 'linux', exists: () => true, start: () => 'linux:b:1', pidNamespace: () => 'pid:[1]', ...program === undefined ? {} : { program }, ...userId === undefined ? {} : { userId } })
    const holder = { pid: 7, processStart: 'linux:b:1', pidNamespace: 'pid:[1]', runtime: '0.1.0' }
    const expected = { home: HOME }
    const homeProcess = { uid: 1000, argv: [NODE, ENTRY, 'start', '--foreground'], executable: NODE }
    expect(checkHomeProcess(holder, expected, table(() => homeProcess, () => 1000))).toEqual({ kind: 'confirmed' })
    expect(checkHomeProcess(holder, expected, table(undefined, () => 1000))).toEqual({ kind: 'unconfirmed', reason: 'program-unreadable' })
    expect(checkHomeProcess(holder, expected, table(() => homeProcess, undefined))).toEqual({ kind: 'unconfirmed', reason: 'program-unreadable' })
    expect(checkHomeProcess(holder, expected, table(() => undefined, () => 1000))).toEqual({ kind: 'unconfirmed', reason: 'program-unreadable' })
    expect(checkHomeProcess(holder, expected, table(() => homeProcess, () => 1001))).toEqual({ kind: 'unconfirmed', reason: 'other-user' })
    expect(checkHomeProcess(holder, expected, table(() => ({ uid: 1000, argv: ['/usr/bin/vim'] }), () => 1000))).toEqual({ kind: 'unconfirmed', reason: 'not-a-home-process' })
    expect(checkHomeProcess(holder, expected, table(() => ({ uid: 1000, argv: ['/usr/bin/tail', `${HOME}/runtimes/0.1.0/x.js`], executable: '/usr/bin/tail' }), () => 1000))).toEqual({ kind: 'unconfirmed', reason: 'not-a-home-process' })
  })
})
