/**
 * The `cut-nightly.ts` command line, version rule and plan: a nightly is `1.0.0-nightly.<n>` and nothing else, the next
 * one is one above the highest in the channel folder, a repeat, a gap and a channel that holds anything but nightlies
 * are refused, and the plan has no changelog, notes-assembly or tagging step.
 */
import { describe, expect, it } from 'vitest'
import { main, nextNightly, nightlyNumber, nightlyRefusal, nightlyReleaseArgs, nightlySteps, parseNightlyArgs, printNightlyPlan } from '../../scripts/cut-nightly.ts'
import { PUBLIC_LOG } from '../../scripts/cut-rc.ts'

const BASE = ['--version', '1.0.0-nightly.3', '--channel', '/n/channel', '--state', '/k/state.json', '--keys', '/k', '--root', '/k/1.root.json', '--commit', 'abc123']

/**
 * The base command line with one flag's value replaced.
 * @param flag - the flag, with its dashes.
 * @param value - the new value.
 * @returns the arguments.
 */
function withFlag(flag: string, value: string): string[] {
  const index = BASE.indexOf(flag)
  return [...BASE.slice(0, index + 1), value, ...BASE.slice(index + 2)]
}

describe('nightly versions', () => {
  it('reads the number of 1.0.0-nightly.<n> and of nothing else', () => {
    expect(nightlyNumber('1.0.0-nightly.1')).toBe(1)
    expect(nightlyNumber('1.0.0-nightly.120')).toBe(120)
    for (const other of ['1.0.0-nightly.0', '1.0.0-nightly.03', '1.0.0-nightly', '1.0.0-nightly.3.1', '1.0.1-nightly.3', '0.1.0-nightly.3', '0.1.0-preview.5', '1.0.0-rc.1', '1.0.0', 'v1.0.0-nightly.3', '1.0.0-nightly.3 ', `1.0.0-nightly.${'9'.repeat(20)}`]) {
      expect(nightlyNumber(other), other).toBeUndefined()
    }
  })

  it('names the next nightly: .1 for an empty channel, and one above the highest number whatever the order', () => {
    expect(nextNightly([])).toBe('1.0.0-nightly.1')
    expect(nextNightly(['1.0.0-nightly.1', '1.0.0-nightly.2'])).toBe('1.0.0-nightly.3')
    expect(nextNightly(['1.0.0-nightly.10', '1.0.0-nightly.9', '1.0.0-nightly.2'])).toBe('1.0.0-nightly.11')
  })

  it('accepts 1.0.0-nightly.3 after .2, and .1 into an empty channel', () => {
    expect(nightlyRefusal('1.0.0-nightly.3', ['1.0.0-nightly.1', '1.0.0-nightly.2'])).toBeUndefined()
    expect(nightlyRefusal('1.0.0-nightly.1', [])).toBeUndefined()
  })

  it('refuses a repeat, because a signed version is never signed again', () => {
    const channel = ['1.0.0-nightly.1', '1.0.0-nightly.2']
    expect(nightlyRefusal('1.0.0-nightly.2', channel)).toBe('the channel already holds 1.0.0-nightly.2; a signed version is never signed again, and the next nightly is 1.0.0-nightly.3')
    expect(nightlyRefusal('1.0.0-nightly.1', channel)).toContain('the channel already holds 1.0.0-nightly.1')
  })

  it('refuses a gap, and a first nightly that is not .1', () => {
    expect(nightlyRefusal('1.0.0-nightly.4', ['1.0.0-nightly.1', '1.0.0-nightly.2'])).toBe('the channel\'s newest nightly is 1.0.0-nightly.2, so the next is 1.0.0-nightly.3, not 1.0.0-nightly.4; nightly numbers rise by one')
    expect(nightlyRefusal('1.0.0-nightly.2', [])).toBe('the channel holds no nightly, so the first is 1.0.0-nightly.1, not 1.0.0-nightly.2')
  })

  it('refuses a number below the newest that the channel folder no longer holds', () => {
    expect(nightlyRefusal('1.0.0-nightly.2', ['1.0.0-nightly.5'])).toBe('1.0.0-nightly.2 is below the channel\'s newest nightly; nightly numbers only rise, and the next nightly is 1.0.0-nightly.6')
  })

  it('refuses a preview, a release candidate and a release on the nightly path', () => {
    for (const version of ['0.1.0-preview.5', '1.0.0-rc.1', '1.0.0']) {
      expect(nightlyRefusal(version, [])).toBe(`${version} is not a nightly such as 1.0.0-nightly.3`)
      expect(() => parseNightlyArgs(withFlag('--version', version))).toThrow(`--version ${version} is not a nightly`)
    }
  })

  it('refuses a channel folder that holds anything but nightlies', () => {
    const refusal = nightlyRefusal('1.0.0-nightly.1', ['0.1.0-preview.4'])
    expect(refusal).toBe('the channel holds 0.1.0-preview.4, which is not a nightly; the nightly channel is a folder of its own, with its own root and origin')
    expect(nightlyRefusal('1.0.0-nightly.3', ['1.0.0-nightly.1', '1.0.0-nightly.2', '1.0.0-rc.1'])).toContain('the channel holds 1.0.0-rc.1, which is not a nightly')
    expect(() => nextNightly(['0.1.0-preview.4'])).toThrow('which is not a nightly')
  })
})

describe('cut-nightly arguments', () => {
  it('requires the version, channel, state, keys, root and commit', () => {
    for (const flag of ['version', 'channel', 'state', 'keys', 'root', 'commit']) {
      const index = BASE.indexOf(`--${flag}`)
      expect(() => parseNightlyArgs([...BASE.slice(0, index), ...BASE.slice(index + 2)])).toThrow(`pass --${flag}`)
    }
  })

  it('builds artifacts for the public log by default, on Linux x64, with the public log\'s endpoints and no notes', () => {
    const request = parseNightlyArgs(BASE)
    expect(request).toMatchObject({ version: '1.0.0-nightly.3', number: 3, channel: '/n/channel', work: '/n', artifacts: 'build', platforms: ['linux-x64'], log: PUBLIC_LOG, notes: undefined, summary: 'Nightly 3.', allowBuilderPaths: false, dryRun: false })
    expect(nightlyReleaseArgs(request)).not.toContain('--notes')
    expect(nightlyReleaseArgs(request)).not.toContain('--allow-builder-paths')
  })

  it('passes the notes file and the whole root chain, oldest first, to signing', () => {
    const request = parseNightlyArgs([...BASE, '--root', '/k/2.root.json', '--notes', '/w/notes.txt', '--summary', 'What merged since nightly 2.'])
    const args = nightlyReleaseArgs(request)
    expect(args.slice(args.indexOf('--root'), args.indexOf('--root') + 4)).toEqual(['--root', '/k/1.root.json', '--root', '/k/2.root.json'])
    expect(args.slice(args.indexOf('--notes'), args.indexOf('--notes') + 2)).toEqual(['--notes', '/w/notes.txt'])
    expect(args.slice(args.indexOf('--summary'), args.indexOf('--summary') + 2)).toEqual(['--summary', 'What merged since nightly 2.'])
    expect(args.slice(args.indexOf('--version'), args.indexOf('--version') + 2)).toEqual(['--version', '1.0.0-nightly.3'])
  })

  it('exits 2 for a wrong command line, a preview version included, before anything runs', async () => {
    expect(await main(withFlag('--version', '0.1.0-preview.5'))).toBe(2)
    expect(await main(BASE.slice(2))).toBe(2)
  })

  it('refuses an unknown platform, an unknown artifact source and an unknown flag', () => {
    expect(() => parseNightlyArgs([...BASE, '--platform', 'plan9-x64'])).toThrow('--platform plan9-x64 is not one of')
    expect(() => parseNightlyArgs([...BASE, '--artifacts', 'cached'])).toThrow('--artifacts is build or existing, not cached')
    expect(() => parseNightlyArgs([...BASE, '--highlights', '/w/notes.txt'])).toThrow()
    expect(() => parseNightlyArgs([...BASE, '--no-smoke'])).toThrow()
  })
})

describe('the cut-nightly plan', () => {
  it('checks the tree and that the commit is on main, probes the log, builds, signs and verifies, with no changelog or notes step', () => {
    const steps = nightlySteps(parseNightlyArgs(BASE))
    expect(steps.map(step => step.id)).toEqual(['tree', 'probe', 'clear-stages', 'closure', 'sign', 'verify'])
    expect(steps[0]!.commands).toContain('git merge-base --is-ancestor abc123 origin/main')
    expect(steps.flatMap(step => step.commands).join('\n')).not.toContain('assemble.ts')
  })

  it('skips the build with --closures-from, and signs what that directory holds', () => {
    const request = parseNightlyArgs([...BASE, '--closures-from', '/built'])
    expect(nightlySteps(request).map(step => step.id)).toEqual(['tree', 'probe', 'sign', 'verify'])
    const args = nightlyReleaseArgs(request)
    expect(args.slice(args.indexOf('--closures-from'), args.indexOf('--closures-from') + 2)).toEqual(['--closures-from', '/built'])
  })

  it('prints the plan with key files by path only, and what is left to the owner: no tag, the origin and the launcher build', () => {
    const lines: string[] = []
    printNightlyPlan(parseNightlyArgs(BASE), line => lines.push(line))
    const text = lines.join('\n')
    expect(lines[0]).toBe('cut-nightly plan for 1.0.0-nightly.3 at abc123 (nothing runs)')
    expect(text).toContain('--targets-key /k/targets.pem')
    expect(text).toContain('npm-launcher/src/build.ts --root /k/1.root.json --channel-origin <nightly origin> --out <dir>')
    expect(text).not.toContain('git tag')
    expect(text).not.toContain('PRIVATE KEY')
  })
})
