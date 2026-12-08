import { describe, expect, it } from 'vitest'
import { DEFAULT_CHECK_SLOTS, FaultsUsageError, parseFaultsArgs } from '../src/faults/command.ts'

describe('the planted-fault runner\'s command line', () => {
  it('runs pr then nightly at the lane tier, in eight slots, when the options are left out', () => {
    expect(parseFaultsArgs(['faults-dir', '--base', 'abc'])).toEqual({
      patches: 'faults-dir', base: 'abc', sets: ['pr', 'nightly'], checks: 'lane', checkSlots: DEFAULT_CHECK_SLOTS,
      allSets: false, firstCatch: true, model: 'none', resume: false, keep: false,
    })
    expect(DEFAULT_CHECK_SLOTS).toBe(8)
  })

  it('takes the slots, the tier, the sets and a baseline', () => {
    expect(parseFaultsArgs(['faults-dir', '--base', 'abc', '--every-layer']).firstCatch).toBe(false)
    expect(parseFaultsArgs(['--baseline', '3', '--base', 'abc', '--check-slots', '4', '--checks', 'merge', '--sets', 'pr'])).toMatchObject({
      baseline: 3, checkSlots: 4, checks: 'merge', sets: ['pr'],
    })
  })

  it.each([
    [['faults-dir'], /--base names the commit/u],
    [['--base', 'abc'], /name the folder of patches/u],
    [['faults-dir', '--baseline', '2', '--base', 'abc'], /--baseline plants no fault/u],
    [['faults-dir', '--base', 'abc', '--check-slots', '0'], /--check-slots is a count of slots, not 0/u],
    [['faults-dir', '--base', 'abc', '--check-slots', 'many'], /--check-slots is a count of slots, not many/u],
    [['faults-dir', '--base', 'abc', '--checks', 'full'], /--checks is lane or merge, not full/u],
  ])('refuses %j', (argv, message) => {
    expect(() => parseFaultsArgs(argv)).toThrow(FaultsUsageError)
    expect(() => parseFaultsArgs(argv)).toThrow(message)
  })
})
