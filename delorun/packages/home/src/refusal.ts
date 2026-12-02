/**
 * The one report format of Delorun's command-line programs, `delorun` and its npm launcher: what Delorun did, why, and what
 * the person can do. A typed error class reads as a {@link Refusal} through a {@link RefusalDescriber} its own package
 * exports; a program composes the describers of the packages it depends on, so this module imports none of them. The
 * rendered text passes the program's redactor, and [last-resort](./last-resort.ts) reports a failure no command caught
 * in the same format.
 *
 * @module @delorun/home/refusal
 */
import { HomeLayoutError } from './errors.ts'

/** A failure as a person reads it. */
export interface Refusal {
  /** What Delorun did or did not do, as one or two sentences. */
  readonly lead: string
  /** Why, naming the error's code and the path, value or detail it concerns; absent when the lead says it all. */
  readonly reason?: string
  /** What the person can do, in order; empty when Delorun offers nothing. */
  readonly remedies: readonly string[]
}

/** What a describer may name in a refusal. */
export interface RefusalContext {
  /** The CLI profile the program ran for, when the person or the program named one; a remedy's command repeats it. */
  readonly profile?: string
  /** The Delorun home the program resolved, when it did; a refusal about a write that names no path names its disk. */
  readonly home?: string
}

/** A typed error class, as a describer names it. */
export type ErrorClass<E extends Error> = abstract new (...args: never[]) => E

/** How one typed error class, or the instances of a class it accepts, read as a {@link Refusal}. */
export interface RefusalDescriber<E extends Error = Error> {
  /** The class it describes; an instance of a subclass matches too. */
  readonly type: ErrorClass<E>
  /**
   * Whether it describes this instance of its class; absent, it describes every instance. A describer of a broad class,
   * such as Node's `Error` by its `errno` code, accepts only what it names, and a program lists it after the others.
   * @param error - the error.
   * @returns true when it describes the error.
   */
  accepts?(error: E): boolean
  /**
   * The refusal for one error.
   * @param error - the error.
   * @param context - what a remedy may name.
   * @returns the refusal.
   */
  describe(error: E, context: RefusalContext): Refusal
}

/**
 * A describer, with the error type inferred from the class.
 * @param type - the class it describes.
 * @param describe - the refusal for one error of the class.
 * @param accepts - which instances of the class it describes, when not all of them.
 * @returns the describer.
 */
export function refusalDescriber<E extends Error>(type: ErrorClass<E>, describe: (error: E, context: RefusalContext) => Refusal, accepts?: (error: E) => boolean): RefusalDescriber<E> {
  return accepts === undefined ? { type, describe } : { type, describe, accepts }
}

/**
 * The ` --profile <name>` a remedy's command carries, or nothing when the context names no profile.
 * @param context - what a remedy may name.
 * @returns the option with its leading space, or the empty string.
 */
export function profileOption(context: RefusalContext): string {
  return context.profile === undefined ? '' : ` --profile ${context.profile}`
}

/**
 * What a rendered refusal passes before it reaches standard error: the program's `Redactor` from `@delorun/logs`, the one
 * Delorun's operational logs use, so a refusal names no secret a log record would not name. This package declares the
 * method it calls because `@delorun/logs` depends on it.
 */
export interface TextRedactor {
  /**
   * The text with each secret it finds replaced by a `[redacted:<kind>]` marker.
   * @param text - the rendered refusal.
   * @returns the redacted text.
   */
  text(text: string): string
}

/**
 * The refusal for any value a program caught. The first describer whose class the value is an instance of, and that
 * accepts it, describes it, so a subclass's describer comes before its base class's. Any other value reads as
 * `Delorun stopped: <message>`, with no stack and no remedy. The refusal holds the error's text as it is;
 * {@link renderRefusal} redacts it.
 * @param error - the value thrown.
 * @param describers - the describers the program composes.
 * @param context - what a remedy may name.
 * @returns the refusal.
 */
export function describeFailure(error: unknown, describers: readonly RefusalDescriber[], context: RefusalContext = {}): Refusal {
  for (const describer of describers) {
    if (error instanceof describer.type && (describer.accepts === undefined || describer.accepts(error))) return describer.describe(error, context)
  }
  return { lead: `Delorun stopped: ${error instanceof Error ? error.message : String(error)}`, remedies: [] }
}

/**
 * A refusal as standard error shows it: the lead, then `Why: <reason>`, then `What you can do:` with one indented line
 * per remedy, the whole text through the redactor. Every line ends with a newline. A program prints a refusal only
 * through this function, so every lead, reason and remedy, the fallback's raw message included, is redacted.
 * @param refusal - the refusal.
 * @param redactor - the program's redactor.
 * @returns the redacted text.
 */
export function renderRefusal(refusal: Refusal, redactor: TextRedactor): string {
  const lines = [refusal.lead]
  if (refusal.reason !== undefined) lines.push(`Why: ${refusal.reason}`)
  if (refusal.remedies.length > 0) lines.push('What you can do:', ...refusal.remedies.map(remedy => `  ${remedy}`))
  return redactor.text(lines.map(line => `${line}\n`).join(''))
}

/**
 * The reason line of a coded error: its code, then its detail.
 * @param code - the error's code.
 * @param detail - what is wrong, when the error carries more than its code.
 * @returns the reason.
 */
export function codedReason(code: string, detail: string | undefined): string {
  return detail === undefined ? code : `${code}: ${detail}`
}

/** How a {@link HomeLayoutError} reads: Delorun stopped before using the path, C1's code and detail, and the fix when one exists. */
export const homeLayoutDescriber: RefusalDescriber<HomeLayoutError> = refusalDescriber(HomeLayoutError, error => ({
  lead: `Delorun stopped before using ${error.path}.`,
  reason: codedReason(error.code, error.detail),
  remedies: error.fix === undefined ? [] : [`Fix it with: ${error.fix}`],
}))
