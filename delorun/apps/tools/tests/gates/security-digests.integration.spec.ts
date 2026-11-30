import { describe, expect, it } from 'vitest'
import { removedSecurityEntryErrors, securityDigestErrors } from '../../src/checks/gates/security-digests.ts'
import { patchDigest } from '../../src/ledger-digests.ts'
import { gatePath, runTsx, scratchRepo, type Scratch } from './support.ts'

const GATE = 'packages/a/src/gate.ts'
const REMEDY = 'the lead re-reviews the file, then `ledger-record.ts` re-records its digest'

/**
 * The text of a ledger pinned to one commit.
 * @param base - the pinned upstream commit.
 * @param patches - the entries.
 * @returns the ledger's JSON text.
 */
function ledgerOf(base: string, patches: readonly object[]): string {
  return JSON.stringify({
    upstream: { repository: 'https://example.invalid/upstream.git', ref: 'v1', commit: base },
    forkOwned: ['delorun/'],
    patches,
    retired: [],
  }, null, 2)
}

/**
 * The text of a ledger with one security entry.
 * @param base - the pinned upstream commit.
 * @param sha256 - the digest the entry records, or undefined for none.
 * @param path - the entry's path.
 * @returns the ledger's JSON text.
 */
function ledger(base: string, sha256: string | undefined, path = GATE): string {
  return ledgerOf(base, [{ path, class: 'security', reason: 'denies the request', ...sha256 === undefined ? {} : { sha256 } }])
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
    const run = runTsx(repo.root, gatePath('security-digests'), ['--base', 'HEAD'])
    expect(run.status, run.output).toBe(0)
  })

  it('refuses a changed security file until its digest is re-recorded', (test) => {
    const { repo, base } = reviewedRepo(test)
    repo.commit({ [GATE]: 'widened\n' })
    expect(securityDigestErrors(repo.root)).toEqual([
      `${GATE}: recorded sha256 ${patchDigest('reviewed\n')}, but the file is ${patchDigest('widened\n')}; ${REMEDY}`,
    ])
    const run = runTsx(repo.root, gatePath('security-digests'), ['--base', 'HEAD'])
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

  it('refuses a security entry the range removes, or makes another class, while its file still differs from upstream', (test) => {
    const { repo, base } = reviewedRepo(test)
    const start = repo.run(['rev-parse', 'HEAD'])
    repo.commit({ 'delorun/upstream-patches.json': ledgerOf(base, []) })
    const refusal = `${GATE}: the range removes its security entry from delorun/upstream-patches.json, but the file still differs from upstream v1; restore the entry, or remove the change`
    expect(removedSecurityEntryErrors(repo.root, start)).toEqual([refusal])
    const run = runTsx(repo.root, gatePath('security-digests'), ['--base', start])
    expect(run.status).toBe(1)
    expect(run.output).toContain(`gates:security-digests: ${refusal}`)

    repo.commit({ 'delorun/upstream-patches.json': ledgerOf(base, [{ path: GATE, class: 'delorun-feature', feature: 'a-feature', reason: 'r' }]) })
    expect(removedSecurityEntryErrors(repo.root, start)).toEqual([refusal])
  })

  it('refuses removing the entry of an upstream file the range deletes, which still differs from upstream', (test) => {
    const { repo, base } = reviewedRepo(test)
    const start = repo.run(['rev-parse', 'HEAD'])
    repo.run(['rm', '-q', GATE])
    repo.commit({ 'delorun/upstream-patches.json': ledgerOf(base, []) })
    expect(removedSecurityEntryErrors(repo.root, start)).toHaveLength(1)
  })

  it('passes removing the entry once the path no longer differs: upstream content restored, or a file Delorun added removed with it', (test) => {
    const { repo, base } = reviewedRepo(test)
    const added = 'delorun/packages/a/src/own.ts'
    repo.commit({ [added]: 'own\n', 'delorun/upstream-patches.json': ledgerOf(base, [
      { path: GATE, class: 'security', reason: 'denies the request', sha256: patchDigest('reviewed\n') },
      { path: added, class: 'security', reason: 'denies the request', sha256: patchDigest('own\n') },
    ]) })
    const start = repo.run(['rev-parse', 'HEAD'])
    repo.run(['rm', '-q', added])
    repo.commit({ [GATE]: 'upstream\n', 'delorun/upstream-patches.json': ledgerOf(base, []) })
    expect(removedSecurityEntryErrors(repo.root, start)).toEqual([])
    const run = runTsx(repo.root, gatePath('security-digests'), ['--base', start])
    expect(run.status, run.output).toBe(0)
  })

  it('measures from the merge base, so an entry the base branch added later is not one the range removes', (test) => {
    const { repo, base } = reviewedRepo(test)
    const other = 'packages/a/src/other.ts'
    const fork = repo.commit({ [other]: 'other\n' })
    repo.run(['checkout', '-q', '-b', 'later'])
    repo.commit({ 'delorun/upstream-patches.json': ledgerOf(base, [
      { path: GATE, class: 'security', reason: 'denies the request', sha256: patchDigest('reviewed\n') },
      { path: other, class: 'security', reason: 'denies the request', sha256: patchDigest('other\n') },
    ]) })
    repo.run(['checkout', '-q', fork])
    expect(removedSecurityEntryErrors(repo.root, 'later')).toEqual([])
    repo.run(['merge', '-q', '--no-edit', 'later'])
    repo.commit({ 'delorun/upstream-patches.json': ledger(base, patchDigest('reviewed\n')) })
    expect(removedSecurityEntryErrors(repo.root, 'later')).toEqual([
      `${other}: the range removes its security entry from delorun/upstream-patches.json, but the file still differs from upstream v1; restore the entry, or remove the change`,
    ])
  })

  it('refuses a range whose start holds no ledger, a pin missing from the clone, and a base that is not a commit', (test) => {
    const repo = scratchRepo(test)
    const base = repo.commit({ [GATE]: 'upstream\n' })
    repo.commit({ [GATE]: 'reviewed\n', 'delorun/upstream-patches.json': ledger(base, patchDigest('reviewed\n')) })
    expect(() => removedSecurityEntryErrors(repo.root, base)).toThrow(`the range's merge base ${base} holds no delorun/upstream-patches.json`)
    const run = runTsx(repo.root, gatePath('security-digests'), ['--base', base])
    expect(run.status).toBe(1)
    expect(run.output).toContain('holds no delorun/upstream-patches.json')
    expect(() => removedSecurityEntryErrors(repo.root, 'no-such-ref')).toThrow('the range base no-such-ref has no merge base with HEAD')

    const start = repo.run(['rev-parse', 'HEAD'])
    repo.commit({ 'delorun/upstream-patches.json': ledger('f'.repeat(40), patchDigest('reviewed\n')) })
    expect(() => removedSecurityEntryErrors(repo.root, start)).toThrow(`upstream commit ${'f'.repeat(40)} (v1) is not in this clone`)
  })

  it('fails when the ledger is missing, or when no base is given', (test) => {
    const repo = scratchRepo(test)
    repo.commit({ 'a.ts': 'a\n' })
    const run = runTsx(repo.root, gatePath('security-digests'), ['--base', 'HEAD'])
    expect(run.status).toBe(1)
    expect(run.output).toMatch(/^gates:security-digests: /m)
    expect(runTsx(repo.root, gatePath('security-digests')).status).toBe(2)
  })
})
