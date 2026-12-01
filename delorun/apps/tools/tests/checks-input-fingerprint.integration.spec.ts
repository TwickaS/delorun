/**
 * The input fingerprint of the pass cache (`checks/cache.ts`): how it identifies the files a check's patterns name, a
 * symbolic link by its target path string included, in a scratch git repository.
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { inputFingerprint } from '../src/checks/cache.ts'

let scratch = ''
let repository = ''
const hookVariables = new Map<string, string>()

beforeEach(() => {
  // A git hook exports variables such as GIT_DIR and GIT_INDEX_FILE that would point the fingerprint's git at the outer
  // repository; set them aside while the scratch repository is in use.
  for (const [name, value] of Object.entries(process.env)) {
    if (name.startsWith('GIT_') && value !== undefined) {
      hookVariables.set(name, value)
      Reflect.deleteProperty(process.env, name)
    }
  }
  scratch = mkdtempSync(join(tmpdir(), 'delorun-fingerprint-'))
  repository = join(scratch, 'repository')
  mkdirSync(join(repository, 'inputs'), { recursive: true })
  git(['init', '-q'])
  writeFileSync(join(repository, 'inputs', 'tracked.txt'), 'tracked\n')
  git(['add', 'inputs/tracked.txt'])
  git(['commit', '-q', '-m', 'inputs'])
})

afterEach(() => {
  rmSync(scratch, { recursive: true, force: true })
  for (const [name, value] of hookVariables) process.env[name] = value
  hookVariables.clear()
})

/**
 * Run git in the scratch repository with a fixed identity and no hooks.
 * @param args - git's arguments.
 */
function git(args: readonly string[]): void {
  execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: repository, stdio: 'ignore', timeout: 30_000 })
}

/**
 * The fingerprint entry of one path, as `path` NUL `id`.
 * @param path - the repository-relative path.
 * @returns its entry, or undefined when the fingerprint does not list it.
 */
function entryOf(path: string): string | undefined {
  return inputFingerprint(repository, ['inputs/**']).find(entry => entry.startsWith(`${path}\0`))
}

describe('the input fingerprint', () => {
  it('identifies an untracked link to a directory by its target, without reading through it', () => {
    mkdirSync(join(scratch, 'outside'))
    writeFileSync(join(scratch, 'outside', 'file.txt'), 'one\n')
    symlinkSync('../../outside', join(repository, 'inputs', 'directory-link'))
    expect(entryOf('inputs/directory-link')).toBe('inputs/directory-link\0link:../../outside')

    // The directory's content is not keyed (the README and `inputId` say so); its target is.
    const before = inputFingerprint(repository, ['inputs/**'])
    writeFileSync(join(scratch, 'outside', 'file.txt'), 'two\n')
    expect(inputFingerprint(repository, ['inputs/**'])).toEqual(before)
    unlinkSync(join(repository, 'inputs', 'directory-link'))
    symlinkSync('../../elsewhere', join(repository, 'inputs', 'directory-link'))
    expect(entryOf('inputs/directory-link')).toBe('inputs/directory-link\0link:../../elsewhere')
  })

  it('identifies a link to a regular file by its target and the file\'s content, so editing the target changes the key', () => {
    mkdirSync(join(scratch, 'shared'))
    writeFileSync(join(scratch, 'shared', 'data.json'), '{"a":1}\n')
    symlinkSync('../../shared/data.json', join(repository, 'inputs', 'data.json'))
    const digest = (text: string): string => createHash('sha256').update(text).digest('hex')
    expect(entryOf('inputs/data.json')).toBe(`inputs/data.json\0link:../../shared/data.json\0sha256:${digest('{"a":1}\n')}`)

    // The target lies outside the check's patterns; editing it is still a cache miss.
    const before = inputFingerprint(repository, ['inputs/**'])
    writeFileSync(join(scratch, 'shared', 'data.json'), '{"a":2}\n')
    const after = inputFingerprint(repository, ['inputs/**'])
    expect(after).not.toEqual(before)
    expect(entryOf('inputs/data.json')).toBe(`inputs/data.json\0link:../../shared/data.json\0sha256:${digest('{"a":2}\n')}`)
  })

  it('identifies a tracked, unmodified link to a file by its target and the file\'s content, so editing the target changes the key', () => {
    mkdirSync(join(scratch, 'shared'))
    writeFileSync(join(scratch, 'shared', 'data.json'), '{"a":1}\n')
    symlinkSync('../../shared/data.json', join(repository, 'inputs', 'tracked-data.json'))
    git(['add', 'inputs/tracked-data.json'])
    git(['commit', '-q', '-m', 'tracked link'])
    const digest = (text: string): string => createHash('sha256').update(text).digest('hex')
    expect(entryOf('inputs/tracked-data.json')).toBe(`inputs/tracked-data.json\0link:../../shared/data.json\0sha256:${digest('{"a":1}\n')}`)

    // Git sees no change to the link itself, but the file it resolves to changed: a cache miss.
    writeFileSync(join(scratch, 'shared', 'data.json'), '{"a":2}\n')
    expect(entryOf('inputs/tracked-data.json')).toBe(`inputs/tracked-data.json\0link:../../shared/data.json\0sha256:${digest('{"a":2}\n')}`)
  })

  it('identifies a link to a link to a file by its own target and the final file\'s content', () => {
    mkdirSync(join(scratch, 'shared'))
    writeFileSync(join(scratch, 'shared', 'data.json'), 'chained\n')
    symlinkSync('../../shared/data.json', join(repository, 'inputs', 'inner'))
    symlinkSync('inner', join(repository, 'inputs', 'outer'))
    const digest = createHash('sha256').update('chained\n').digest('hex')
    expect(entryOf('inputs/outer')).toBe(`inputs/outer\0link:inner\0sha256:${digest}`)
  })

  it.skipIf(process.getuid?.() === 0)('identifies a link to a file this process cannot read by its target, marked unreadable', () => {
    mkdirSync(join(scratch, 'shared'))
    writeFileSync(join(scratch, 'shared', 'secret.txt'), 'secret\n')
    chmodSync(join(scratch, 'shared', 'secret.txt'), 0o000)
    symlinkSync('../../shared/secret.txt', join(repository, 'inputs', 'secret-link'))
    expect(entryOf('inputs/secret-link')).toBe('inputs/secret-link\0link:../../shared/secret.txt\0unreadable')
  })

  it('identifies a cycle of links by its target', () => {
    symlinkSync('loop-b', join(repository, 'inputs', 'loop-a'))
    symlinkSync('loop-a', join(repository, 'inputs', 'loop-b'))
    expect(entryOf('inputs/loop-a')).toBe('inputs/loop-a\0link:loop-b')
  })

  it('identifies an untracked nested repository, which git lists as one directory, as a directory', () => {
    mkdirSync(join(repository, 'inputs', 'nested'))
    writeFileSync(join(repository, 'inputs', 'nested', 'file.txt'), 'nested\n')
    execFileSync('git', ['init', '-q'], { cwd: join(repository, 'inputs', 'nested'), stdio: 'ignore', timeout: 30_000 })
    expect(entryOf('inputs/nested/')).toBe('inputs/nested/\0directory')
  })

  it('identifies an untracked link to a missing target by its target', () => {
    symlinkSync('missing', join(repository, 'inputs', 'dangling-link'))
    expect(entryOf('inputs/dangling-link')).toBe('inputs/dangling-link\0link:missing')
  })

  it('identifies a tracked link changed to point at a directory by its new target', () => {
    symlinkSync('tracked.txt', join(repository, 'inputs', 'tracked-link'))
    git(['add', 'inputs/tracked-link'])
    git(['commit', '-q', '-m', 'link'])
    unlinkSync(join(repository, 'inputs', 'tracked-link'))
    mkdirSync(join(scratch, 'outside'))
    symlinkSync('../../outside', join(repository, 'inputs', 'tracked-link'))
    expect(entryOf('inputs/tracked-link')).toBe('inputs/tracked-link\0link:../../outside')
  })

  it('still identifies an untracked file by the hash of its content', () => {
    writeFileSync(join(repository, 'inputs', 'untracked.txt'), 'untracked\n')
    const digest = createHash('sha256').update('untracked\n').digest('hex')
    expect(entryOf('inputs/untracked.txt')).toBe(`inputs/untracked.txt\0sha256:${digest}`)
  })
})
