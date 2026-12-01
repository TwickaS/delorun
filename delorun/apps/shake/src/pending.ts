/**
 * Every step a scenario marks as built by a later stage, in one place: a scenario calls `pending(mark)` with a key of
 * {@link PENDING_MARKS}, the report lists the mark's text, and the issue that builds the step deletes its mark here,
 * which turns each `pending` call that names it into a type error until the step is written.
 *
 * @module @delorun/shake/pending
 */

/** The marks, each with the issue that builds the step and what it does. */
export const PENDING_MARKS = {
  'restart-open-page': '#316 builds it: a studio page left open across the restart reconnects and shows both chats',
} as const satisfies Readonly<Record<string, string>>

/** A key of {@link PENDING_MARKS}. */
export type PendingMark = keyof typeof PENDING_MARKS
