import { describe, expect, it } from 'vitest'
import { verifyFailures, type LabelEvent, type ProofSettings, type TaskFacts } from '../../src/issues/verify.ts'

const OWNER = 'the-owner'
const SETTINGS: ProofSettings = { owner: OWNER, ownerId: 'U_owner', taskLabelId: 'LA_task' }

/**
 * An addition of the `task` label.
 * @param actor - the login that added it.
 * @param actorId - that account's node id.
 * @param at - when it was added.
 * @param labelId - the label's node id.
 * @returns the event.
 */
function marked(actor: string | undefined, actorId: string | undefined, at = '2026-11-02T10:00:00Z', labelId = 'LA_task'): LabelEvent {
  return { label: 'task', labelId, actor, actorId, at }
}

/** A genuine task: opened by a maintainer, marked by the owner after its last edit, open and locked. */
const GENUINE: TaskFacts = {
  number: 12,
  author: 'a-maintainer',
  authorRole: 'maintain',
  open: true,
  locked: true,
  labels: ['task', 'area/infra'],
  labelEvents: [
    { label: 'area/infra', labelId: 'LA_infra', actor: 'a-maintainer', actorId: 'U_maintainer', at: '2026-11-01T10:00:00Z' },
    marked(OWNER, 'U_owner'),
  ],
  lastEditedAt: '2026-11-01T12:00:00Z',
  titleRenamedAt: ['2026-11-01T11:00:00Z'],
}

describe('verifyFailures', () => {
  it('passes a task opened by a maintainer, marked by the owner, unedited since, open and locked', () => {
    expect(verifyFailures(GENUINE, SETTINGS)).toEqual([])
    expect(verifyFailures({ ...GENUINE, lastEditedAt: undefined, authorRole: 'admin' }, SETTINGS)).toEqual([])
  })

  it('knows the owner by account node id, so a changed login still counts and a look-alike login does not', () => {
    expect(verifyFailures({ ...GENUINE, labelEvents: [marked('owner-renamed', 'U_owner')] }, SETTINGS)).toEqual([])
    expect(verifyFailures({ ...GENUINE, labelEvents: [marked(OWNER, 'U_impostor')] }, SETTINGS)).toEqual([
      '#12: the task label was added by the-owner, not by the owner the-owner',
    ])
  })

  it('refuses a task whose label was added by someone other than the owner', () => {
    const facts: TaskFacts = { ...GENUINE, labelEvents: [marked('a-triager', 'U_triager')] }
    expect(verifyFailures(facts, SETTINGS)).toEqual(['#12: the task label was added by a-triager, not by the owner the-owner'])
  })

  it('judges by the latest addition, so a label the owner added, removed and someone else added again is refused', () => {
    const facts: TaskFacts = { ...GENUINE, labelEvents: [...GENUINE.labelEvents, marked('a-triager', 'U_triager', '2026-11-03T10:00:00Z')] }
    expect(verifyFailures(facts, SETTINGS)).toEqual(['#12: the task label was added by a-triager, not by the owner the-owner'])
  })

  it('refuses a label with no recorded actor, and a label the timeline does not show', () => {
    expect(verifyFailures({ ...GENUINE, labelEvents: [marked(undefined, undefined)] }, SETTINGS)).toEqual([
      '#12: the task label was added by an unknown account, not by the owner the-owner',
    ])
    expect(verifyFailures({ ...GENUINE, labelEvents: [] }, SETTINGS)).toEqual(['#12: the timeline does not show who added the task label'])
  })

  it('refuses a mark made with another label that now bears the name, as after a rename', () => {
    expect(verifyFailures({ ...GENUINE, labelEvents: [marked(OWNER, 'U_owner', '2026-11-02T10:00:00Z', 'LA_old')] }, SETTINGS)).toEqual([
      '#12: the label added as task is not the label whose node id the settings record, so it was renamed or recreated',
    ])
  })

  it('refuses every task while the settings record no label node id', () => {
    expect(verifyFailures(GENUINE, { ...SETTINGS, taskLabelId: null })).toEqual([
      'the task label\'s node id is not recorded in the settings; the owner records it once the label exists',
    ])
  })

  it('refuses a task whose body was edited after the owner marked it', () => {
    expect(verifyFailures({ ...GENUINE, lastEditedAt: '2026-11-02T10:00:01Z' }, SETTINGS)).toEqual([
      '#12: the body was edited at 2026-11-02T10:00:01Z, not before the task label was added at 2026-11-02T10:00:00Z',
    ])
  })

  it('refuses a body edit or a title change in the same second as the marking, since GitHub reports whole seconds', () => {
    expect(verifyFailures({ ...GENUINE, lastEditedAt: '2026-11-02T10:00:00Z' }, SETTINGS)).toEqual([
      '#12: the body was edited at 2026-11-02T10:00:00Z, not before the task label was added at 2026-11-02T10:00:00Z',
    ])
    expect(verifyFailures({ ...GENUINE, titleRenamedAt: ['2026-11-02T10:00:00Z'] }, SETTINGS)).toEqual([
      '#12: the title was changed at 2026-11-02T10:00:00Z, not before the task label was added at 2026-11-02T10:00:00Z',
    ])
    expect(verifyFailures({ ...GENUINE, lastEditedAt: '2026-11-02T09:59:59Z', titleRenamedAt: ['2026-11-02T09:59:59Z'] }, SETTINGS)).toEqual([])
  })

  it('fails closed on a time it cannot read', () => {
    expect(verifyFailures({ ...GENUINE, lastEditedAt: 'yesterday' }, SETTINGS)).toEqual([
      '#12: the body was edited at yesterday, not before the task label was added at 2026-11-02T10:00:00Z',
    ])
    expect(verifyFailures({ ...GENUINE, labelEvents: [marked(OWNER, 'U_owner', 'soon')] }, SETTINGS)).toEqual([
      '#12: the time the task label was added, "soon", cannot be read',
      '#12: the body was edited at 2026-11-01T12:00:00Z, not before the task label was added at soon',
      '#12: the title was changed at 2026-11-01T11:00:00Z, not before the task label was added at soon',
    ])
  })

  it('refuses a task whose title was changed after the owner marked it', () => {
    expect(verifyFailures({ ...GENUINE, titleRenamedAt: ['2026-11-01T11:00:00Z', '2026-11-03T09:00:00Z'] }, SETTINGS)).toEqual([
      '#12: the title was changed at 2026-11-03T09:00:00Z, not before the task label was added at 2026-11-02T10:00:00Z',
    ])
  })

  it('refuses an unlocked issue, and a closed one', () => {
    expect(verifyFailures({ ...GENUINE, locked: false }, SETTINGS)).toEqual(['#12 is not locked'])
    expect(verifyFailures({ ...GENUINE, open: false }, SETTINGS)).toEqual(['#12 is closed'])
  })

  it('refuses an issue without the task label, and an issue opened by an account that is not a maintainer', () => {
    expect(verifyFailures({ ...GENUINE, labels: ['area/infra'] }, SETTINGS)).toEqual(['#12 does not carry the task label'])
    expect(verifyFailures({ ...GENUINE, author: 'a-stranger', authorRole: 'read' }, SETTINGS)).toEqual([
      '#12 was opened by a-stranger, whose role is read, not a maintainer',
    ])
    expect(verifyFailures({ ...GENUINE, authorRole: 'write' }, SETTINGS)).toHaveLength(1)
  })

  it('prints one line per failure when several hold', () => {
    const facts: TaskFacts = { ...GENUINE, authorRole: 'triage', locked: false, labelEvents: [marked('x', 'U_x')] }
    expect(verifyFailures(facts, SETTINGS)).toHaveLength(3)
  })
})
