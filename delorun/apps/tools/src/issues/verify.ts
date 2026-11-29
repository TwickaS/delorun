/**
 * The proof that an issue is a genuine task. GitHub lets anyone with triage access add any label, so the `task` label
 * alone proves nothing; the proof reads who opened the issue, who added the label, when the body and the title were
 * last changed and whether the issue is locked.
 *
 * @module @delorun/tools/issues/verify
 */
import { TASK_LABEL } from './labels.ts'

/** The repository roles that count as a maintainer. */
export const MAINTAINER_ROLES: readonly string[] = ['admin', 'maintain']

/** One time a label was added to an issue, from its timeline. */
export interface LabelEvent {
  /** The label's name. */
  readonly label: string
  /** The login of the account that added it; undefined when GitHub reports no actor, as for a deleted account. */
  readonly actor: string | undefined
  /** When it was added, as an ISO 8601 time. */
  readonly at: string
}

/** What GitHub reports about an issue, as the proof needs it. */
export interface TaskFacts {
  /** The issue number. */
  readonly number: number
  /** The login of the account that opened the issue; undefined when GitHub reports none. */
  readonly author: string | undefined
  /** The author's role on the repository, such as `admin`, `maintain`, `write` or `none`. */
  readonly authorRole: string
  /** Whether the issue's conversation is locked. */
  readonly locked: boolean
  /** The labels the issue carries now. */
  readonly labels: readonly string[]
  /** Each label addition on the issue's timeline, oldest first. */
  readonly labelEvents: readonly LabelEvent[]
  /** When the body was last edited, as an ISO 8601 time; undefined when it never was. */
  readonly lastEditedAt: string | undefined
  /** When the title was changed, as ISO 8601 times, oldest first; GitHub does not count a title change in `lastEditedAt`. */
  readonly titleRenamedAt: readonly string[]
}

/**
 * The latest addition of a label, from an issue's timeline.
 * @param events - the label additions, oldest first.
 * @param label - the label's name.
 * @returns the latest addition, or undefined when the timeline holds none.
 */
export function latestLabelling(events: readonly LabelEvent[], label: string): LabelEvent | undefined {
  return events.filter(event => event.label === label).at(-1)
}

/**
 * Why an issue is not a genuine task: it must be opened by a maintainer, carry the `task` label added last by the
 * owner, have no body edit and no title change after that, and be locked.
 * @param facts - what GitHub reports about the issue.
 * @param owner - the owner's GitHub login, from the tool's settings.
 * @returns one line per failure; empty when the issue is a genuine task.
 */
export function verifyFailures(facts: TaskFacts, owner: string): string[] {
  const where = `#${String(facts.number)}`
  const failures: string[] = []
  if (facts.author === undefined || !MAINTAINER_ROLES.includes(facts.authorRole)) {
    failures.push(`${where} was opened by ${facts.author ?? 'an unknown account'}, whose role is ${facts.authorRole}, not a maintainer`)
  }
  const marking = latestLabelling(facts.labelEvents, TASK_LABEL)
  if (!facts.labels.includes(TASK_LABEL)) {
    failures.push(`${where} does not carry the ${TASK_LABEL} label`)
  } else if (marking === undefined) {
    failures.push(`${where}: the timeline does not show who added the ${TASK_LABEL} label`)
  } else if (marking.actor?.toLowerCase() !== owner.toLowerCase()) {
    failures.push(`${where}: the ${TASK_LABEL} label was added by ${marking.actor ?? 'an unknown account'}, not by the owner ${owner}`)
  }
  if (marking !== undefined && facts.lastEditedAt !== undefined && Date.parse(facts.lastEditedAt) > Date.parse(marking.at)) {
    failures.push(`${where}: the body was edited at ${facts.lastEditedAt}, after the ${TASK_LABEL} label was added at ${marking.at}`)
  }
  const renamedAt = facts.titleRenamedAt.at(-1)
  if (marking !== undefined && renamedAt !== undefined && Date.parse(renamedAt) > Date.parse(marking.at)) {
    failures.push(`${where}: the title was changed at ${renamedAt}, after the ${TASK_LABEL} label was added at ${marking.at}`)
  }
  if (!facts.locked) failures.push(`${where} is not locked`)
  return failures
}
