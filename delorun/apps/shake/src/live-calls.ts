/**
 * The methods a scenario calls on the run's objects, each checked first and then called through with every argument it
 * was given, so a wrapper cannot drop an argument a method gains later.
 *
 * @module @delorun/shake/live-calls
 */

/** Each method name of an interface, required: an interface that gains a method is a type error until it is listed. */
export type MethodNames<T> = { readonly [K in keyof T]-?: true }

/**
 * Wrap each method of an object so that every call runs `before` and then the method, with all its arguments.
 * @param target - the object, read at each call, since the run may replace it (a reconnected studio).
 * @param methods - every method name of the interface.
 * @param before - what runs before each call, such as the check that the scenario is still running.
 * @returns the wrapped object.
 */
export function liveCalls<T extends object>(target: () => T, methods: MethodNames<T>, before: () => void): T {
  const wrapped: Record<string, unknown> = {}
  for (const name of Object.keys(methods)) {
    wrapped[name] = (...args: unknown[]): unknown => {
      before()
      const method = (target() as Record<string, unknown>)[name]
      if (typeof method !== 'function') throw new Error(`${name} is not a method of the wrapped object`)
      return (method as (...given: unknown[]) => unknown).apply(target(), args)
    }
  }
  return wrapped as T
}
