/**
 * An interrupted run: SIGINT or SIGTERM makes the step in flight give up, so the cleanup in each `finally` runs (the
 * home process, the stand-in servers and the throwaway roots) and the run writes its report as `interrupted`.
 *
 * @module @delorun/shake/interrupt
 */

/** Thrown into the step in flight when the run is interrupted. */
export class Interrupted extends Error {
  override name = 'Interrupted'
}

/** A run's interrupt. */
export interface Interrupt {
  /** Whether the run was interrupted. */
  readonly interrupted: boolean
  /**
   * Wait for a step, or give up on it when the run is interrupted.
   * @param step - the step's promise.
   * @returns its value.
   * @throws {Interrupted} when the run is interrupted first.
   */
  guard<T>(step: Promise<T>): Promise<T>
  /**
   * Interrupt the run; later calls do nothing.
   * @param reason - what interrupted it, such as `SIGINT`.
   */
  trigger(reason: string): void
}

/**
 * A new interrupt, not yet triggered.
 * @returns the interrupt.
 */
export function createInterrupt(): Interrupt {
  let interrupted = false
  let reject: (error: Interrupted) => void = () => {}
  const signalled = new Promise<never>((_resolve, rejectWith) => { reject = rejectWith })
  // Every guard races this promise; a run that ends without being interrupted never awaits it.
  signalled.catch(() => {})
  return {
    get interrupted() { return interrupted },
    guard: step => Promise.race([step, signalled]),
    trigger(reason) {
      if (interrupted) return
      interrupted = true
      reject(new Interrupted(`the run was interrupted by ${reason}`))
    },
  }
}

/** The signals that interrupt a run. */
export const INTERRUPT_SIGNALS = ['SIGINT', 'SIGTERM'] as const

/**
 * Trigger an interrupt on SIGINT and SIGTERM. A repeated signal is ignored, so the cleanup finishes.
 * @param interrupt - the interrupt.
 * @param log - writes the line that says the run is stopping.
 * @returns a function that removes the handlers.
 */
export function interruptOnSignals(interrupt: Interrupt, log: (text: string) => void): () => void {
  const handler = (signal: NodeJS.Signals): void => {
    if (!interrupt.interrupted) log(`shake: ${signal}; cleaning up and writing the report`)
    interrupt.trigger(signal)
  }
  for (const signal of INTERRUPT_SIGNALS) process.on(signal, handler)
  return () => {
    for (const signal of INTERRUPT_SIGNALS) process.off(signal, handler)
  }
}
