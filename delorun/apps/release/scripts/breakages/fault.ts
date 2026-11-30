/**
 * One planted breakage: `plant` puts the fault into a home, `check` says whether it is there, and `undo` takes it out
 * again, restoring what `plant` changed from the copies it kept under the home's stash. Stage 2 reuses each as a planted
 * fault for the launcher's way back.
 *
 * @module breakages/fault
 */
import type { BreakageHome, Finished } from './home.ts'

/** Whether a fault is in a home. */
export interface FaultCheck {
  readonly present: boolean
  readonly detail: string
}

/** A planted breakage. */
export interface Fault {
  /** A kebab-case id, the script's name on the command line. */
  readonly id: string
  /** One line: what the fault is. */
  readonly summary: string
  /** Put the fault into the home; the home is stopped. */
  readonly plant: (home: BreakageHome) => Promise<void>
  /** Whether the fault is in the home now. */
  readonly check: (home: BreakageHome) => Promise<FaultCheck>
  /** Take the fault out; the home is stopped. */
  readonly undo: (home: BreakageHome) => Promise<void>
  /** Start the home with the fault in it, when a plain `delorun start` does not reach it. */
  readonly start?: (home: BreakageHome) => Promise<Finished>
  /** What to do once the home runs with the fault, such as opening the page or sending a message; returns what it saw. */
  readonly exercise?: (home: BreakageHome) => Promise<string>
}
