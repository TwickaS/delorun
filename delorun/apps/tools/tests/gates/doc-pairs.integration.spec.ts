/**
 * `gates:doc-pairs` on fixture repositories: a pair whose English and Chinese pages both changed since the range base
 * fails while its record is stale, and passes once re-recorded; a pair whose English page alone changed is left to
 * `gates:docs`, which only reports it.
 */
import { copyFileSync, mkdirSync, readFileSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, type TestContext } from 'vitest'
import { bothSidesChanged, stalePairErrors } from '../../src/checks/gates/doc-pairs.ts'
import { gatePath, REPO, runTsx, scratchRepo, type Scratch } from './support.ts'

/**
 * The pairing script and every script it imports by a relative path.
 * @returns the script file names.
 */
function pairingScripts(): string[] {
  const seen = new Set<string>()
  const pending = ['verify-translation-pairing.ts']
  while (pending.length > 0) {
    const name = pending.pop()
    if (name === undefined || seen.has(name)) continue
    seen.add(name)
    for (const match of readFileSync(join(REPO, 'scripts', name), 'utf8').matchAll(/from '\.\/([^']+)'/gu)) pending.push(match[1] ?? '')
  }
  return [...seen]
}

/**
 * A page pair in the form Delorun's pages take: each side links to the other.
 * @param english - the English body.
 * @param chinese - the Chinese body.
 * @returns the two files.
 */
function pair(english: string, chinese: string): Record<string, string> {
  return {
    'delorun/docs/guide/a.md': `# A\n\nEnglish | [中文](a.zh.md)\n\n## Use\n\n${english}\n`,
    'delorun/docs/guide/a.zh.md': `# A\n\n[English](a.md) | 中文\n\n## 使用\n\n${chinese}\n`,
  }
}

/**
 * A repository whose base commit holds a recorded pair and copies of the pairing scripts.
 * @param test - the running test.
 * @returns the repository and its base commit.
 */
function recordedPair(test: TestContext): { repo: Scratch, base: string } {
  const repo = scratchRepo(test)
  mkdirSync(join(repo.root, 'scripts'))
  for (const name of pairingScripts()) copyFileSync(join(REPO, 'scripts', name), join(repo.root, 'scripts', name))
  symlinkSync(join(REPO, 'node_modules'), join(repo.root, 'node_modules'), 'dir')
  repo.write({ '.gitignore': 'node_modules\n', 'scripts/translation-pairing.manifest.json': '{"excluded": []}\n', ...pair('First text.', '第一段。') })
  expect(runTsx(repo.root, join(repo.root, 'scripts/verify-translation-pairing.ts'), ['--write', 'delorun/docs/guide/a.md']).status).toBe(0)
  return { repo, base: repo.commit({}) }
}

const stale = 'gates:doc-pairs: delorun/docs/guide/a.md: its English and Chinese pages both changed since'
const advice = 'is out of date; fix anything else the lines above name, then run node_modules/.bin/tsx scripts/verify-translation-pairing.ts --write delorun/docs/guide/a.md'

describe('gates:doc-pairs', () => {
  it('fails a pair the range changed on both sides while its record is stale, and passes it once re-recorded', (test) => {
    const { repo, base } = recordedPair(test)
    repo.commit(pair('Second text.', '第二段。'))
    const refused = runTsx(repo.root, gatePath('doc-pairs'), ['--base', base])
    expect(refused.status).toBe(1)
    expect(refused.output).toContain(stale)
    expect(refused.output).toContain(advice)

    expect(runTsx(repo.root, join(repo.root, 'scripts/verify-translation-pairing.ts'), ['--write', 'delorun/docs/guide/a.md']).status).toBe(0)
    repo.commit({})
    const passed = runTsx(repo.root, gatePath('doc-pairs'), ['--base', base])
    expect(passed.status).toBe(0)
    expect(passed.output).toContain('1 pair(s) changed on both sides')
  }, 60_000)

  it('leaves a pair whose English page alone changed, which the translation pass completes later', (test) => {
    const { repo, base } = recordedPair(test)
    repo.commit({ 'delorun/docs/guide/a.md': pair('Second text.', '')['delorun/docs/guide/a.md'] ?? '' })
    const result = runTsx(repo.root, gatePath('doc-pairs'), ['--base', base])
    expect(result.status).toBe(0)
    expect(result.output).toContain('0 pair(s) changed on both sides')
  }, 60_000)

  it('passes a pair the range deletes whole, which leaves no record to keep', (test) => {
    const { repo, base } = recordedPair(test)
    repo.run(['rm', '-q', 'delorun/docs/guide/a.md', 'delorun/docs/guide/a.zh.md', 'delorun/docs/guide/a.i18n.yaml'])
    repo.commit({})
    const result = runTsx(repo.root, gatePath('doc-pairs'), ['--base', base])
    expect(result.status).toBe(0)
    expect(result.output).toContain('1 pair(s) changed on both sides')
  }, 60_000)

  it('counts a pair changed in the working tree and not yet committed', (test) => {
    const { repo, base } = recordedPair(test)
    repo.write(pair('Second text.', '第二段。'))
    const refused = runTsx(repo.root, gatePath('doc-pairs'), ['--base', base])
    expect(refused.status).toBe(1)
    expect(refused.output).toContain(advice)
  }, 60_000)

  it('reads both sides of a pair from the changed paths, and leaves a path the pairing script does not take as a pair', () => {
    expect(bothSidesChanged(['b.md', 'a.zh.md', 'a.md', 'c.zh.md', 'b.i18n.yaml', 'a.md'])).toEqual(['a.md'])
    const statuses: Record<string, number> = { 'a.md': 1, 'b.md': 0, 'c.md': 2 }
    expect(stalePairErrors(['a.md', 'b.md', 'c.md'], source => statuses[source] ?? 0, 'origin/main')).toEqual([
      'a.md: its English and Chinese pages both changed since origin/main, but the pair fails the pairing check above, most often because its record a.i18n.yaml is out of date; fix anything else the lines above name, then run node_modules/.bin/tsx scripts/verify-translation-pairing.ts --write a.md',
    ])
  })
})
