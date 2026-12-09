import { describe, expect, it } from 'vitest'
import { parseLocalSmokeArgs } from '../../scripts/local-smoke.ts'

describe('the local smoke command line', () => {
  const base = ['--previous-closure', '/p', '--previous-version', '0.1.0-preview.2.1', '--closure', '/c', '--version', '0.1.0-preview.2.2']

  it('takes the two closures and versions, with the scratch ports by default', () => {
    expect(parseLocalSmokeArgs(base)).toMatchObject({ previousClosure: '/p', previousVersion: '0.1.0-preview.2.1', closure: '/c', version: '0.1.0-preview.2.2', channelPort: 18981, studioPort: 18982, keep: false })
  })

  it('takes the candidate alone, without a previous release', () => {
    expect(parseLocalSmokeArgs(base.slice(4))).toMatchObject({ previousClosure: undefined, previousVersion: undefined, closure: '/c', version: '0.1.0-preview.2.2' })
  })

  it('refuses one previous-release flag without the other', () => {
    expect(() => parseLocalSmokeArgs([...base.slice(2)])).toThrow(/--previous-closure and --previous-version together/u)
    expect(() => parseLocalSmokeArgs([...base.slice(0, 2), ...base.slice(4)])).toThrow(/--previous-closure and --previous-version together/u)
  })

  it('refuses a missing closure or version and a port that is not a number', () => {
    expect(() => parseLocalSmokeArgs(['--version', '0.1.0'])).toThrow(/--closure/u)
    expect(() => parseLocalSmokeArgs([...base, '--studio-port', 'x'])).toThrow(/--studio-port/u)
  })

  it('runs shake\'s release set first only when --shake names a report file', () => {
    expect(parseLocalSmokeArgs(base).shake).toBeUndefined()
    expect(parseLocalSmokeArgs([...base, '--shake', '/r/shake.json']).shake).toBe('/r/shake.json')
    expect(() => parseLocalSmokeArgs([...base, '--shake', ''])).toThrow(/--shake names no report file/u)
  })
})
