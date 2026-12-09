import { describe, expect, it } from 'vitest'
import { liveCalls } from '../src/live-calls.ts'

interface Greeter {
  greet(name: string, greeting?: string, ...more: string[]): string
}

describe('a scenario\'s calls on the run\'s objects', () => {
  it('checks first, then calls the method with every argument it was given', () => {
    const seen: string[] = []
    const greeter = liveCalls<Greeter>(() => ({ greet: (...args: string[]) => { seen.push(`greet ${args.join(',')}`); return args.join(' ') } }), { greet: true }, () => { seen.push('check') })
    expect(greeter.greet('Ada', 'Hello', 'again', 'and again')).toBe('Ada Hello again and again')
    expect(seen).toEqual(['check', 'greet Ada,Hello,again,and again'])
  })

  it('reads the object at each call, so a replaced one is the one called', () => {
    let current: Greeter = { greet: () => 'first' }
    const greeter = liveCalls<Greeter>(() => current, { greet: true }, () => {})
    expect(greeter.greet('Ada')).toBe('first')
    current = { greet: () => 'second' }
    expect(greeter.greet('Ada')).toBe('second')
  })

  it('stops the call when the check refuses, before the method runs', () => {
    const seen: string[] = []
    const greeter = liveCalls<Greeter>(() => ({ greet: () => { seen.push('greet'); return '' } }), { greet: true }, () => { throw new Error('the scenario ended') })
    expect(() => greeter.greet('Ada')).toThrow('the scenario ended')
    expect(seen).toEqual([])
  })
})
