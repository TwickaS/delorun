import { describe, expect, it } from 'vitest'
import { verifyFailures, type TaskFacts } from '../../src/issues/verify.ts'

const OWNER = 'the-owner'

/** A genuine task: opened by a maintainer, marked by the owner after its last edit, and locked. */
const GENUINE: TaskFacts = {
  number: 12,
  author: 'a-maintainer',
  authorRole: 'maintain',
  locked: true,
  labels: ['task', 'area/infra'],
  labelEvents: [
    { label: 'area/infra', actor: 'a-maintainer', at: '2026-11-01T10:00:00Z' },
    { label: 'task', actor: OWNER, at: '2026-11-02T10:00:00Z' },
  ],
  lastEditedAt: '2026-11-01T12:00:00Z',
  titleRenamedAt: ['2026-11-01T11:00:00Z'],
}

describe('verifyFailures', () => {
  it('passes a task opened by a maintainer, marked by the owner, unedited since and locked', () => {
    expect(verifyFailures(GENUINE, OWNER)).toEqual([])
    expect(verifyFailures({ ...GENUINE, lastEditedAt: undefined, authorRole: 'admin' }, OWNER)).toEqual([])
    expect(verifyFailures(GENUINE, 'THE-OWNER')).toEqual([])
  })

  it('refuses a task whose label was added by someone other than the owner', () => {
    const facts: TaskFacts = { ...GENUINE, labelEvents: [{ label: 'task', actor: 'a-triager', at: '2026-11-02T10:00:00Z' }] }
    expect(verifyFailures(facts, OWNER)).toEqual(['#12: the task label was added by a-triager, not by the owner the-owner'])
  })

  it('judges by the latest addition, so a label the owner added, removed and someone else added again is refused', () => {
    const facts: TaskFacts = {
      ...GENUINE,
      labelEvents: [...GENUINE.labelEvents, { label: 'task', actor: 'a-triager', at: '2026-11-03T10:00:00Z' }],
    }
    expect(verifyFailures(facts, OWNER)).toEqual(['#12: the task label was added by a-triager, not by the owner the-owner'])
  })

  it('refuses a label with no recorded actor, and a label the timeline does not show', () => {
    expect(verifyFailures({ ...GENUINE, labelEvents: [{ label: 'task', actor: undefined, at: '2026-11-02T10:00:00Z' }] }, OWNER)).toEqual([
      '#12: the task label was added by an unknown account, not by the owner the-owner',
    ])
    expect(verifyFailures({ ...GENUINE, labelEvents: [] }, OWNER)).toEqual(['#12: the timeline does not show who added the task label'])
  })

  it('refuses a task whose body was edited after the owner marked it', () => {
    expect(verifyFailures({ ...GENUINE, lastEditedAt: '2026-11-02T10:00:01Z' }, OWNER)).toEqual([
      '#12: the body was edited at 2026-11-02T10:00:01Z, after the task label was added at 2026-11-02T10:00:00Z',
    ])
  })

  it('refuses a task whose title was changed after the owner marked it', () => {
    expect(verifyFailures({ ...GENUINE, titleRenamedAt: ['2026-11-01T11:00:00Z', '2026-11-03T09:00:00Z'] }, OWNER)).toEqual([
      '#12: the title was changed at 2026-11-03T09:00:00Z, after the task label was added at 2026-11-02T10:00:00Z',
    ])
  })

  it('refuses an unlocked issue', () => {
    expect(verifyFailures({ ...GENUINE, locked: false }, OWNER)).toEqual(['#12 is not locked'])
  })

  it('refuses an issue without the task label, and an issue opened by an account that is not a maintainer', () => {
    expect(verifyFailures({ ...GENUINE, labels: ['area/infra'] }, OWNER)).toEqual(['#12 does not carry the task label'])
    expect(verifyFailures({ ...GENUINE, author: 'a-stranger', authorRole: 'read' }, OWNER)).toEqual([
      '#12 was opened by a-stranger, whose role is read, not a maintainer',
    ])
    expect(verifyFailures({ ...GENUINE, authorRole: 'write' }, OWNER)).toHaveLength(1)
  })

  it('prints one line per failure when several hold', () => {
    const facts: TaskFacts = { ...GENUINE, authorRole: 'triage', locked: false, labelEvents: [{ label: 'task', actor: 'x', at: '2026-11-02T10:00:00Z' }] }
    expect(verifyFailures(facts, OWNER)).toHaveLength(3)
  })
})
