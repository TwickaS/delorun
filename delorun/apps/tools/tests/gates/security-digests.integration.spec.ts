import { describe, expect, it } from 'vitest'
import { securityDigestErrors } from '../../src/checks/gates/security-digests.ts'
import { patchDigest } from '../../src/ledger-digests.ts'
import { gatePath, runTsx, scratchRepo, type Scratch } from './support.ts'

const GATE = 'packages/a/src/gate.ts'
const REMEDY = 'the lead re-reviews the file, then `ledger-record.ts` re-records its digest'

/**
 * The text of a ledger with one security entry.
 * @param base - the pinned upstream commit.
 * @param sha256 - the digest the entry records, or undefined for none.
 * @returns the ledger's JSON text.
 */
function ledger(base: string, sha256: string | undefined): string {
  return JSON.stringify({
    upstream: { repository: 'https://example.invalid/upstream.git', ref: 'v1', commit: base },
    forkOwned: ['delorun/'],
    patches: [{ path: GATE, class: 'security', reason: 'denies the request', ...sha256 === undefined ? {} : { sha256 } }],
    retired: [],
  }, null, 2)
}

/**
 * A repository whose security file the lead reviewed at `reviewed` and whose ledger records that digest.
 * @param test - the running test.
 * @returns the repository and the pinned base.
 */
function reviewedRepo(test: Parameters<typeof scratchRepo>[0]): { repo: Scratch; base: string } {
  const repo = scratchRepo(test)
  const base = repo.commit({ [GATE]: 'upstream\n' })
  repo.commit({ [GATE]: 'reviewed\n', 'delorun/upstream-patches.json': ledger(base, patchDigest('reviewed\n')) })
  return { repo, base }
}

describe('gates:security-digests', () => {
  it('passes a security file that still has the digest the lead reviewed', (test) => {
    const { repo } = reviewedRepo(test)
    expect(securityDigestErrors(repo.root)).toEqual([])
    const run = runTsx(repo.root, gatePath('security-digests'))
    expect(run.status, run.output).toBe(0)
  })

  it('refuses a changed security file until its digest is re-recorded', (test) => {
    const { repo, base } = reviewedRepo(test)
    repo.commit({ [GATE]: 'widened\n' })
    expect(securityDigestErrors(repo.root)).toEqual([
      `${GATE}: recorded sha256 ${patchDigest('reviewed\n')}, but the file is ${patchDigest('widened\n')}; ${REMEDY}`,
    ])
    const run = runTsx(repo.root, gatePath('security-digests'))
    expect(run.status).toBe(1)
    expect(run.output).toContain(`gates:security-digests: ${GATE}: recorded sha256`)

    repo.commit({ 'delorun/upstream-patches.json': ledger(base, patchDigest('widened\n')) })
    expect(securityDigestErrors(repo.root)).toEqual([])
  })

  it('reads the file at HEAD, so an uncommitted edit neither fails nor passes the gate', (test) => {
    const { repo } = reviewedRepo(test)
    repo.write({ [GATE]: 'widened\n' })
    expect(securityDigestErrors(repo.root)).toEqual([])
  })

  it('refuses a security entry that records no digest, and one whose file is gone', (test) => {
    const repo = scratchRepo(test)
    const base = repo.commit({ [GATE]: 'upstream\n' })
    repo.commit({ 'delorun/upstream-patches.json': ledger(base, undefined) })
    expect(securityDigestErrors(repo.root)).toEqual([`${GATE}: the security entry in delorun/upstream-patches.json records no sha256; ${REMEDY}`])

    repo.run(['rm', '-q', GATE])
    repo.commit({ 'delorun/upstream-patches.json': ledger(base, patchDigest('upstream\n')) })
    expect(securityDigestErrors(repo.root)).toEqual([
      `${GATE}: recorded sha256 ${patchDigest('upstream\n')} cannot be checked, because the path holds no file to read; ${REMEDY}`,
    ])
  })

  it('fails when the ledger is missing', (test) => {
    const repo = scratchRepo(test)
    repo.commit({ 'a.ts': 'a\n' })
    const run = runTsx(repo.root, gatePath('security-digests'))
    expect(run.status).toBe(1)
    expect(run.output).toMatch(/^gates:security-digests: /m)
  })
})
