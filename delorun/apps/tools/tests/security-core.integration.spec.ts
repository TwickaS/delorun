import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { devNull, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it, type TestContext } from 'vitest'
import { missingPaths, parseList, repositoryFiles } from '../src/security-core.ts'

/**
 * A temporary repository whose history stays inside it: its own identity, and no global or system git configuration.
 * @param test - the running test, whose teardown removes the repository.
 * @returns the repository root, and helpers that run git and write files.
 */
function fixture(test: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'delorun-security-core-'))
  test.onTestFinished(() => rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }))
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
    GIT_CONFIG_GLOBAL: devNull,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'List test',
    GIT_AUTHOR_EMAIL: 'list@example.invalid',
    GIT_COMMITTER_NAME: 'List test',
    GIT_COMMITTER_EMAIL: 'list@example.invalid',
  }
  const run = (args: readonly string[]): string => execFileSync('git', args, { cwd: root, env, encoding: 'utf8', timeout: 30_000 }).trim()
  /**
   * Write files without staging them.
   * @param files - repository-relative paths and their text.
   */
  function write(files: Record<string, string>): void {
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, file)), { recursive: true })
      writeFileSync(join(root, file), text)
    }
  }
  run(['init', '-q', '-b', 'main'])
  write({ 'CHARTER.md': 'charter\n', 'packages/sandbox/src/index.ts': 'export {}\n' })
  run(['add', '-A'])
  run(['commit', '-q', '-m', 'fixture'])
  return { root, run, write }
}

/** A list that names the fixture's two committed paths. */
const LIST = [
  'owner: \'@owner-account\'',
  'security-core:',
  '  - name: The sandbox',
  '    paths:',
  '      - packages/sandbox/',
  'owner-merge:',
  '  - name: The charter',
  '    paths:',
  '      - CHARTER.md',
  '',
].join('\n')

/**
 * The listed paths that a repository's files do not hold.
 * @param root - the repository root.
 * @returns one message per missing path.
 */
function missing(root: string): string[] {
  const parsed = parseList(LIST)
  if (parsed.list === undefined) throw new Error(parsed.errors.join('\n'))
  return missingPaths(parsed.list, repositoryFiles(root))
}

describe('the files a listed path may name', () => {
  it('are the committed files and the staged ones, in the index\'s order', (test) => {
    const repo = fixture(test)
    repo.write({ 'PLAN.md': 'plan\n' })
    repo.run(['add', 'PLAN.md'])
    expect(repositoryFiles(repo.root)).toEqual(['CHARTER.md', 'PLAN.md', 'packages/sandbox/src/index.ts'])
    expect(missing(repo.root)).toEqual([])
  })

  it('leave out an untracked file and an ignored one, so neither proves a listed path', (test) => {
    const repo = fixture(test)
    repo.write({ '.gitignore': 'build/\n' })
    repo.run(['add', '.gitignore'])
    repo.write({ 'untracked.md': 'draft\n', 'build/output.js': 'built\n' })
    expect(repositoryFiles(repo.root)).toEqual(['.gitignore', 'CHARTER.md', 'packages/sandbox/src/index.ts'])
  })

  it('leave out a file deleted from the working tree while the index still holds it', (test) => {
    const repo = fixture(test)
    rmSync(join(repo.root, 'CHARTER.md'))
    expect(repositoryFiles(repo.root)).toEqual(['packages/sandbox/src/index.ts'])
    expect(missing(repo.root)).toEqual(['delorun/security-core.yml: owner-merge: The charter: CHARTER.md is not a file; rename it in the list, or remove it with the code it named'])
  })

  it('leave out a file taken out of the index while it stays on disk', (test) => {
    const repo = fixture(test)
    repo.run(['rm', '-q', '--cached', 'CHARTER.md'])
    expect(repositoryFiles(repo.root)).toEqual(['packages/sandbox/src/index.ts'])
    expect(missing(repo.root)).toEqual(['delorun/security-core.yml: owner-merge: The charter: CHARTER.md is not a file; rename it in the list, or remove it with the code it named'])
  })

  it('hold a renamed directory under its new name only, so the listed old name is missing', (test) => {
    const repo = fixture(test)
    repo.run(['mv', 'packages/sandbox', 'packages/sandbox-x'])
    expect(repositoryFiles(repo.root)).toEqual(['CHARTER.md', 'packages/sandbox-x/src/index.ts'])
    expect(missing(repo.root)).toEqual(['delorun/security-core.yml: security-core: The sandbox: packages/sandbox/ is not a directory that holds a file; rename it in the list, or remove it with the code it named'])
  })

  it('keep a name with a space and a name outside ASCII as git stores them', (test) => {
    const repo = fixture(test)
    repo.write({ 'docs/two words.md': 'a\n', 'docs/naïve.md': 'b\n' })
    repo.run(['add', '-A'])
    expect(repositoryFiles(repo.root)).toEqual(['CHARTER.md', 'docs/naïve.md', 'docs/two words.md', 'packages/sandbox/src/index.ts'])
  })
})
