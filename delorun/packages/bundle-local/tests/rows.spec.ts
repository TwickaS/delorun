/**
 * The rows this bundle writes, as `LOCAL_ROWS` lists them.
 */
import { describe, expect, it } from 'vitest'
import { LOCAL_ROWS } from '../src/rows.ts'

describe('LOCAL_ROWS', () => {
  it('lists the update gate as an added row', () => {
    expect(LOCAL_ROWS.find(row => row.id === 'delorun-update-gate')).toMatchObject({ kind: 'added' })
  })
})
