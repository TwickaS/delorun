/**
 * Setup for the moved-clock check (`delorun/vitest.moved-clock.config.ts`): `Date` reads the real time moved forward by
 * `DELORUN_MOVED_CLOCK_DAYS` days (0 when unset); timers stay real. The moved `Date` reads the real time on each call
 * (`performance.timeOrigin + performance.now()`, plus the days), so it advances exactly as the real clock does and never
 * falls behind it, however late a timer fires. It wraps the real `Date` and changes only a read of the current time: a
 * new `Date()` with no argument, `Date.now()` and `Date()` called without `new`; every other use, `instanceof` included,
 * is the real `Date`'s. The clock moves when this file loads, before the spec file, so a date a spec takes at load and a
 * date its code takes in a test agree, and it is moved again before each test, after a spec that restored the real
 * `Date`. A spec that installs its own fake timers fakes over it for its tests, from the moved time.
 */
import { beforeEach } from 'vitest'

const DAY_MS = 86_400_000
const days = Number(process.env['DELORUN_MOVED_CLOCK_DAYS'] ?? '0')
if (!Number.isSafeInteger(days)) throw new Error(`DELORUN_MOVED_CLOCK_DAYS must be a whole number of days, got ${String(process.env['DELORUN_MOVED_CLOCK_DAYS'])}`)

const RealDate = globalThis.Date
/** The moved time, in whole milliseconds as `Date.now()` gives them; `performance` is not faked, so it reads the real time. */
const now = (): number => Math.floor(performance.timeOrigin + performance.now()) + days * DAY_MS

// A proxy, not a subclass, so `Date()` without `new` still answers and subclasses a spec declares still construct.
const MovedDate = new Proxy(RealDate, {
  construct: (target, args: unknown[], newTarget: new (...rest: unknown[]) => object) => Reflect.construct(target, args.length === 0 ? [now()] : args, newTarget) as object,
  apply: () => new RealDate(now()).toString(),
  get: (target, key, receiver) => key === 'now' ? now : Reflect.get(target, key, receiver) as unknown,
})

/** Install the moved clock. */
function moveClock(): void {
  globalThis.Date = MovedDate
}

moveClock()
beforeEach(moveClock)
