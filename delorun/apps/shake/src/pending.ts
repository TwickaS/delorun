/**
 * Every step a scenario marks as built by a later stage, in one place: a scenario calls `pending(mark)` with a key of
 * {@link PENDING_MARKS}, the report lists the mark's text, and the issue that builds the step deletes its mark here,
 * which turns each `pending` call that names it into a type error until the step is written.
 *
 * @module @delorun/shake/pending
 */

/** The marks, each with the issue that builds the step and what it does. */
export const PENDING_MARKS = {
  'carry-across-update': '#489 builds it: after an applied harness edit, the update to a release that leaves the edited file as it was runs the new release, carrying the palette, the plugin and the edit into the new runtime\'s record and composed tree',
  'carry-conflict-confirmed': '#385 builds it: the person confirms the conflicting edit at the update\'s prompt, the update goes ahead, the new release\'s file runs and the person\'s stays beside it as <file>.mine',
  'agent-harness-edit': 'stage 4 builds it (PLAN §3.3): the agent makes an edit of Delorun itself, in the change\'s own clone; today the protected home refuses it the harness\'s writable copy, so the person makes the edit',
  'change-built-aside': 'stage 4 builds it (PLAN §3.1, §3.3): the agent builds a change aside in a separate clone of the install, not in the plugin\'s folder or the harness copy',
  'change-proved': 'stage 4 builds it (PLAN §3.1): the harness proves a change, building and starting it on trial, before the person is asked to install it',
  'core-swap-live': 'stage 4 builds it (PLAN §3.4): an applied change to Delorun\'s server code runs without a restart, swapped live',
} as const satisfies Readonly<Record<string, string>>

/** A key of {@link PENDING_MARKS}. */
export type PendingMark = keyof typeof PENDING_MARKS
