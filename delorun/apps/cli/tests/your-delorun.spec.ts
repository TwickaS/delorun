/**
 * The "Your Delorun" runtime context: each kind of run is named from where the running files lie, with its home,
 * profile, version, commit and how a change takes effect; a checkout is told it is what runs and is never pointed at
 * the copy, Changes or `delorun update`; a release is.
 */
import { join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt, { renderContextSnapshot, renderPrompt } from '@deepseek-ai/dsh-system-prompt'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { RuntimeVersion } from '@delorun/contract-home-layout'
import { provideYourDelorun, sourceRootOf, yourDelorunOf, yourDelorunText, type YourDelorunProbes } from '../src/your-delorun.ts'

const HOME = '/h/.delorun'
const VERSION = brandString<RuntimeVersion>('0.5.0')
// Made up, so it names no commit of this repository.
const COMMIT = 'c0ffee00c0ffee00c0ffee00c0ffee00c0ffee00'
const MANIFEST = join(HOME, 'runtimes', 'delorun-0.5.0.manifest.json')
const COPY = join(HOME, 'changes', 'harness', '0.5.0', 'copy')
const CHECKOUT = '/src/delorun'
const CLI_FILE = join(CHECKOUT, 'delorun', 'apps', 'cli', 'src', 'start.ts')

/**
 * Probes over a fixed set of files and git answers.
 * @param files - existing paths and their text.
 * @param git - each git command's answer, by its arguments joined with spaces.
 * @param command - the running Delorun's own `delorun`, when the start puts one on `PATH`.
 * @returns the probes.
 */
function probes(files: Readonly<Record<string, string>>, git: Readonly<Record<string, string>> = {}, command?: string): YourDelorunProbes {
  return {
    exists: path => Object.hasOwn(files, path),
    readText: path => files[path],
    git: (_directory, args) => git[args.join(' ')],
    ownCommand: () => command,
  }
}

describe('the facts of a run', () => {
  it('names an installed release, its tagged commit and the person\'s copy when there is one', () => {
    const manifest = JSON.stringify({ signed: { source: { commit: COMMIT } } })
    const command = join(HOME, 'runtimes', '0.5.0', 'app', 'node_modules', '@delorun', 'cli', 'bin', 'delorun')
    const facts = yourDelorunOf(HOME, 'default', { version: VERSION, store: true }, CLI_FILE, probes({ [MANIFEST]: manifest, [COPY]: '' }, {}, command))
    expect(facts).toEqual({
      kind: 'release', home: HOME, profile: 'default', profileDirectory: join(HOME, 'profiles', 'default'),
      version: '0.5.0', commit: COMMIT, runsFrom: join(HOME, 'runtimes', '0.5.0'), copy: COPY, command,
    })
  })

  it('names a release with approved changes by its composed tree, and leaves out a commit the manifest does not give', () => {
    const tree = join(HOME, 'changes', 'harness', '0.5.0', 'run', 'a'.repeat(64))
    const facts = yourDelorunOf(HOME, 'work', { version: VERSION, store: true, composed: tree }, CLI_FILE, probes({ [MANIFEST]: '{not json' }))
    expect(facts.kind).toBe('release-with-changes')
    expect(facts.runsFrom).toBe(tree)
    expect(facts.profileDirectory).toBe(join(HOME, 'profiles', 'work'))
    expect(facts).not.toHaveProperty('commit')
    expect(facts).not.toHaveProperty('copy')
  })

  it('names a checkout by the source root above the CLI, with its branch and commit', () => {
    expect(sourceRootOf(CLI_FILE)).toBe(CHECKOUT)
    const facts = yourDelorunOf(HOME, 'default', { version: brandString<RuntimeVersion>('0.0.0'), store: false }, CLI_FILE, probes(
      { [join(CHECKOUT, '.git')]: '' },
      { 'rev-parse HEAD': COMMIT, 'symbolic-ref --short -q HEAD': 'main' },
    ))
    expect(facts).toEqual({
      kind: 'checkout', home: HOME, profile: 'default', profileDirectory: join(HOME, 'profiles', 'default'),
      version: '0.0.0', commit: COMMIT, branch: 'main', runsFrom: CHECKOUT,
    })
  })

  it('names a detached checkout without a branch, and source files without git as source', () => {
    const detached = yourDelorunOf(HOME, 'default', { version: brandString<RuntimeVersion>('0.0.0'), store: false }, CLI_FILE, probes({ [join(CHECKOUT, '.git')]: '' }, { 'rev-parse HEAD': COMMIT }))
    expect(detached.kind).toBe('checkout')
    expect(detached).not.toHaveProperty('branch')
    const source = yourDelorunOf(HOME, 'default', { version: brandString<RuntimeVersion>('0.0.0'), store: false }, CLI_FILE, probes({}))
    expect(source).toEqual(expect.objectContaining({ kind: 'source', runsFrom: CHECKOUT }))
    expect(source).not.toHaveProperty('commit')
  })
})

describe('the text a chat reads', () => {
  const release = { kind: 'release', home: HOME, profile: 'default', profileDirectory: join(HOME, 'profiles', 'default'), version: '0.5.0', commit: COMMIT, runsFrom: join(HOME, 'runtimes', '0.5.0') } as const
  const checkout = { kind: 'checkout', home: HOME, profile: 'default', profileDirectory: join(HOME, 'profiles', 'default'), version: '0.0.0', commit: COMMIT, branch: 'main', runsFrom: CHECKOUT } as const

  it('tells a release how it runs, where its home and profile are, and how it changes, updates and restarts', () => {
    const text = yourDelorunText(release)
    expect(text).toContain(`an installed release, version 0.5.0, commit ${COMMIT.slice(0, 12)}`)
    expect(text).toContain(`"${HOME}"`)
    expect(text).toContain(`"${join(HOME, 'profiles', 'default')}"`)
    expect(text).toContain('delorun-harness-copy')
    expect(text).toContain('The person has no copy of Delorun yet.')
    expect(text).toContain('`delorun update`')
    expect(text).toContain('Restart now in Settings, Changes')
  })

  it('says the chat\'s delorun is this Delorun\'s own only when the start put it first on PATH', () => {
    const command = join(CHECKOUT, 'delorun', 'apps', 'cli', 'bin', 'delorun')
    for (const facts of [{ ...release, command }, { ...checkout, command }]) {
      expect(yourDelorunText(facts)).toContain(`The \`delorun\` command this chat's commands run is this Delorun's own, "${command}", with this home and profile`)
    }
    expect(yourDelorunText(release)).not.toContain('this chat\'s commands run')
    expect(yourDelorunText(checkout)).not.toContain('this chat\'s commands run')
  })

  it('names the person\'s copy when it exists', () => {
    expect(yourDelorunText({ ...release, copy: COPY })).toContain(`The person's copy of Delorun is "${COPY}"`)
  })

  it('tells a checkout that it is what runs, how to rebuild and restart it, and that the release tools do not apply', () => {
    const text = yourDelorunText(checkout)
    expect(text).toContain(`a source checkout the person built, "${CHECKOUT}" on branch main at commit ${COMMIT.slice(0, 12)}`)
    expect(text).toContain('this source tree is the Delorun that runs')
    expect(text).toContain('`pnpm run build:artifacts`')
    expect(text).toContain('`pnpm --filter @delorun/cli run delorun start`')
    expect(text).toContain('`delorun update` does not update it')
    expect(text).not.toContain('delorun-harness-copy')
    expect(text).not.toContain('Restart now')
  })

  it('tells source files without git that they are no checkout', () => {
    expect(yourDelorunText({ ...checkout, kind: 'source' })).toContain(`source files the person built, "${CHECKOUT}", not a git checkout`)
  })
})

describe('the runtime context section', () => {
  it('states the text in the runtime context while Delorun\'s wording is on, and nothing while it is off', async () => {
    const root = new Context()
    onTestFinished(() => root.fiber.dispose())
    await root.plugin(SystemPrompt)
    const facts = { kind: 'release', home: HOME, profile: 'default', profileDirectory: join(HOME, 'profiles', 'default'), version: '0.5.0', runsFrom: join(HOME, 'runtimes', '0.5.0') } as const
    provideYourDelorun(root, facts)
    expect(renderContextSnapshot(await root.systemPrompt.assemble())).toBe('')
    root.systemPrompt.useDelorunWording()
    const snapshot = renderContextSnapshot(await root.systemPrompt.assemble())
    expect(snapshot.split('\n\n').slice(1)).toEqual([yourDelorunText(facts)])
    // Nothing reaches the cached system prompt, so a home path never changes it.
    expect(renderPrompt(await root.systemPrompt.assemble())).not.toContain(HOME)
  })
})
