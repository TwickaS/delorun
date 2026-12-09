/** The studio words every notice kind the Host writes, and no other (#39). */
import { describe, expect, it } from 'vitest'
import { SEAT_NOTICE_KINDS } from '../src/client/seat-notice.ts'
import type { SeatNoticeKind } from '../src/state/record.ts'

/** Every Host kind, once: adding a kind to `SeatNoticeKind` fails to compile here until it is listed. */
const HOST_KINDS: Readonly<Record<SeatNoticeKind, true>> = {
  'unrecorded-work': true, 'unresumable': true, 'model-chosen': true, 'question-refused': true, 'program-failed': true,
}

describe('the notice kinds', () => {
  it('are the same in the Host and the studio', () => {
    expect([...SEAT_NOTICE_KINDS].sort()).toEqual(Object.keys(HOST_KINDS).sort())
  })
})
