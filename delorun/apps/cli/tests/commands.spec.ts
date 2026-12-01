import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { EXIT } from '../src/exit.ts'
import { COMMANDS, main } from '../src/main.ts'

let home: string

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'delorun-commands-')))
})

afterEach(() => {
  rmSync(home, { recursive: true, force: true })
})

async function run(argv: readonly string[]): Promise<{ readonly exit: Awaited<ReturnType<typeof main>>, readonly stdout: string, readonly stderr: string }> {
  let stdout = ''
  let stderr = ''
  const exit = await main(argv, { env: { DELORUN_HOME: join(home, '.delorun') }, stdout: text => void (stdout += text), stderr: text => void (stderr += text) })
  return { exit, stdout, stderr }
}

describe('the lazily loaded command table', () => {
  it('lists each command with the name and the help line its module declares', async () => {
    for (const entry of COMMANDS) {
      const command = await entry.load()
      expect({ name: command.name, summary: command.summary }, entry.name).toEqual({ name: entry.name, summary: entry.summary })
    }
  })

  it('lists every command once', () => {
    const names = COMMANDS.map(entry => entry.name)
    expect(new Set(names).size).toBe(names.length)
  })

  it('lists every command once, in a group, for --help, -h and help', async () => {
    for (const word of ['--help', '-h', 'help']) {
      const { exit, stdout, stderr } = await run([word])
      expect(exit, word).toBe(EXIT.ok)
      expect(stderr, word).toBe('')
      const listing = stdout.slice(0, stdout.indexOf('Words used here'))
      for (const entry of COMMANDS) expect(listing.split('\n').filter(line => line.startsWith(`  ${entry.name} `)), `${word} ${entry.name}`).toHaveLength(1)
      expect(stdout).toContain('\nEveryday\n')
      expect(stdout).toContain('\nAdvanced\n')
    }
  })

  it('refuses an unknown command in one line with the usage code', async () => {
    const { exit, stdout, stderr } = await run(['frobnicate'])
    expect(exit).toBe(EXIT.usage)
    expect(stdout).toBe('')
    expect(stderr).toBe('✗ Unknown command "frobnicate". delorun --help lists commands.\n')
  })

  it('suggests the closest command for a typing slip', async () => {
    expect((await run(['doctr'])).stderr).toBe('✗ Unknown command "doctr". Did you mean "doctor"? delorun --help lists commands.\n')
    expect((await run(['stat'])).stderr).toContain('Did you mean "status"?')
  })
})

describe('a profile before the command word', () => {
  it('runs the command for that profile, in the order the npm launcher passes it on', async () => {
    for (const line of [['--profile', 'work', 'logs'], ['--profile=work', 'logs']]) {
      const { exit, stdout, stderr } = await run(line)
      expect(stderr, line.join(' ')).toBe('')
      expect(exit, line.join(' ')).toBe(EXIT.ok)
      expect(stdout, line.join(' ')).toContain(join(home, '.delorun', 'logs', 'home-work', 'home.log'))
    }
  })

  it('accepts the same profile after the command word too', async () => {
    const { stdout, stderr } = await run(['--profile', 'work', 'status', '--profile', 'work', '--json'])
    expect(stderr).toBe('')
    expect(JSON.parse(stdout)).toMatchObject({ state: 'not-running' })
  })

  it('refuses a profile before the command word and another after it, with the usage code', async () => {
    for (const after of [['--profile', 'other'], ['--profile=other']]) {
      const { exit, stdout, stderr } = await run(['--profile', 'work', 'status', ...after])
      expect(exit, after.join(' ')).toBe(EXIT.usage)
      expect(stdout).toBe('')
      expect(stderr).toContain('--profile "work" before status and --profile "other" after it name two profiles; give one.')
    }
  })

  it('refuses a name C1\'s profile rule refuses, naming --profile, and runs nothing', async () => {
    const { exit, stdout, stderr } = await run(['--profile', '../work', 'logs'])
    expect(exit).toBe(EXIT.usage)
    expect(stdout).toBe('')
    expect(stderr).toContain('--profile is refused')
  })

  it('repeats the profile given before the command word in a refusal\'s remedies', async () => {
    const { exit, stderr } = await run(['--profile', 'work', 'recover', 'discard', join(home, 'nothing')])
    expect(exit).toBe(EXIT.failed)
    expect(stderr).toContain('See what Delorun keeps: delorun recover status --profile work\n')
  })

  it('leaves a profile with no command word after it to the bare command', async () => {
    const { exit, stderr } = await run(['--profile', 'work', '--foreground', '--background'])
    expect(exit).toBe(EXIT.usage)
    expect(stderr).not.toContain('name two profiles')
  })
})
