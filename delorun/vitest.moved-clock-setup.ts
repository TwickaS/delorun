/**
 * Setup for the moved-clock check (`delorun/vitest.moved-clock.config.ts`): `Date` reads the real time moved forward by
 * `DELORUN_MOVED_CLOCK_DAYS` days (0 when unset); timers stay real. The moved `Date` reads the real time on each call
 * (`performance.timeOrigin + performance.now()`, plus the days), so it advances exactly as the real clock does and never
 * falls behind it, however late a timer fires. It wraps the real `Date` and changes only a read of the current time: a
 * new `Date()` with no argument, `Date.now()` and `Date()` called without `new`; every other use, `instanceof` included,
 * is the real `Date`'s. A spec that spies on `Date.now` or replaces it gets what it put there, and a spy that calls
 * through reads the moved time. The clock moves when this file loads, before the spec file, so a date a spec takes at
 * load and a date its code takes in a test agree, and it is moved again before each test, after a spec that restored
 * the real `Date`. A spec that installs its own fake timers fakes over it for its tests, from the moved time. One known
 * limit: a date's `constructor` is the real `Date`, so `new Date().constructor === Date` is false while it is moved.
 */
import { beforeEach } from 'vitest'

const DAY_MS = 86_400_000
const days = Number(process.env['DELORUN_MOVED_CLOCK_DAYS'] ?? '0')
if (!Number.isSafeInteger(days)) throw new Error(`DELORUN_MOVED_CLOCK_DAYS must be a whole number of days, got ${String(process.env['DELORUN_MOVED_CLOCK_DAYS'])}`)

const RealDate = globalThis.Date
const realNow = RealDate.now
/** The moved time, in whole milliseconds as `Date.now()` gives them; `performance` is not faked, so it reads the real time. */
const now = (): number => Math.floor(performance.timeOrigin + performance.now()) + days * DAY_MS

/**
 * What `Date.now` reads as: the moved time while it is still the real function, and whatever a spec put there otherwise,
 * since a write lands on the real `Date`.
 * @param own - the real `Date`'s `now` as it stands.
 */
const nowOf = (own: unknown): unknown => own === realNow ? now : own

// A proxy, not a subclass, so `Date()` without `new` still answers and subclasses a spec declares still construct.
const MovedDate = new Proxy(RealDate, {
  construct: (target, args: unknown[], newTarget: new (...rest: unknown[]) => object) => Reflect.construct(target, args.length === 0 ? [now()] : args, newTarget) as object,
  apply: () => new RealDate(now()).toString(),
  get: (target, key, receiver) => key === 'now' ? nowOf(Reflect.get(target, key, receiver)) : Reflect.get(target, key, receiver) as unknown,
  // A spy reads the property's descriptor to find the function it wraps, so it wraps the moved `now`.
  getOwnPropertyDescriptor: (target, key) => {
    const descriptor = Reflect.getOwnPropertyDescriptor(target, key)
    return key === 'now' && descriptor !== undefined ? { ...descriptor, value: nowOf(descriptor.value) } : descriptor
  },
})

/** Install the moved clock, and give the real `Date` back its own `now` if a restored spy left the moved one there. */
function moveClock(): void {
  if (RealDate.now === now) RealDate.now = realNow
  globalThis.Date = MovedDate
}

moveClock()
beforeEach(moveClock)
