/**
 * The proof that an issue is a genuine task. GitHub lets anyone with triage access add any label, so the `task` label
 * alone proves nothing; the proof reads who opened the issue, who added the label, when the body and the title were
 * last changed, and whether the issue is open and locked.
 *
 * @module @delorun/tools/issues/verify
 */
import { TASK_LABEL } from './labels.ts'
import type { IssueSettings } from './settings.ts'

/** The repository roles that count as a maintainer. */
export const MAINTAINER_ROLES: readonly string[] = ['admin', 'maintain']

/** One time a label was added to an issue, from its timeline. */
export interface LabelEvent {
  /** The label's name, as the label is named now: GitHub reports the current name of a renamed label. */
  readonly label: string
  /** The label's node id, which a rename keeps; undefined when the reader did not ask for it. */
  readonly labelId?: string | undefined
  /** The login of the account that added it; undefined when GitHub reports no actor, as for a deleted account. */
  readonly actor: string | undefined
  /** The node id of the account that added it, which a change of login keeps; undefined when GitHub reports none. */
  readonly actorId?: string | undefined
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
  /** Whether the issue is open. */
  readonly open: boolean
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
 * Whether a time is not before another, failing closed: an unreadable time counts as not before.
 * @param time - an ISO 8601 time.
 * @param reference - the ISO 8601 time it is compared with.
 * @returns true when `time` is at or after `reference`, or when either cannot be read.
 */
function notBefore(time: string, reference: string): boolean {
  const [a, b] = [Date.parse(time), Date.parse(reference)]
  return Number.isNaN(a) || Number.isNaN(b) || a >= b
}

/** The settings the proof reads: the owner's login and node id, and the `task` label's node id. */
export type ProofSettings = Pick<IssueSettings, 'owner' | 'ownerId' | 'taskLabelId'>

/**
 * Why an issue is not a genuine task: it must be opened by a maintainer, carry the `task` label (the label whose node id
 * the settings record) added last by the owner's account (by node id), have no body edit and no title change after that
 * or in the same second, and be open and locked.
 * @param facts - what GitHub reports about the issue.
 * @param settings - the owner's login and node id and the `task` label's node id, from the tool's settings.
 * @returns one line per failure; empty when the issue is a genuine task.
 */
export function verifyFailures(facts: TaskFacts, settings: ProofSettings): string[] {
  const owner = settings.owner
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
  } else if (marking.actorId !== settings.ownerId) {
    failures.push(`${where}: the ${TASK_LABEL} label was added by ${marking.actor ?? 'an unknown account'}, not by the owner ${owner}`)
  }
  if (settings.taskLabelId === null) {
    failures.push(`the ${TASK_LABEL} label's node id is not recorded in the settings; the owner records it once the label exists`)
  } else if (marking !== undefined && marking.labelId !== settings.taskLabelId) {
    failures.push(`${where}: the label added as ${TASK_LABEL} is not the label whose node id the settings record, so it was renamed or recreated`)
  }
  if (marking !== undefined && Number.isNaN(Date.parse(marking.at))) {
    failures.push(`${where}: the time the ${TASK_LABEL} label was added, ${JSON.stringify(marking.at)}, cannot be read`)
  }
  if (marking !== undefined && facts.lastEditedAt !== undefined && notBefore(facts.lastEditedAt, marking.at)) {
    failures.push(`${where}: the body was edited at ${facts.lastEditedAt}, not before the ${TASK_LABEL} label was added at ${marking.at}`)
  }
  const renamedAt = facts.titleRenamedAt.at(-1)
  if (marking !== undefined && renamedAt !== undefined && notBefore(renamedAt, marking.at)) {
    failures.push(`${where}: the title was changed at ${renamedAt}, not before the ${TASK_LABEL} label was added at ${marking.at}`)
  }
  if (!facts.open) failures.push(`${where} is closed`)
  if (!facts.locked) failures.push(`${where} is not locked`)
  return failures
}
