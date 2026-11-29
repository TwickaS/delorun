import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { FRAGMENTS, MODEL_CO_AUTHORS, SESSION_LINKS, messageErrors, rangeErrors, type Commit } from '../../src/check-commits.ts'
import { REPO, runTsx, scratchRepo, type Scratch } from './support.ts'

const MODEL = 'Model: Claude Opus 5.5 via Claude Code'
/** The trailers every conforming commit ends with: the model line and the sign-off. */
const SIGNED = `${MODEL}\nSigned-off-by: Delorun Contributor <contributor@example.com>`
const SIGN_OFF_ONLY = 'Signed-off-by: Delorun Contributor <contributor@example.com>'
const CHECK = join(REPO, 'delorun/apps/tools/src/check-commits.ts')

/**
 * A commit as the range check reads it.
 * @param sha - the commit id.
 * @param message - the full commit message.
 * @param added - the paths the commit adds.
 * @returns the commit.
 */
function commit(sha: string, message: string, added: readonly string[] = []): Commit {
  return { sha, message, added }
}

describe('a commit message', () => {
  it('passes with a typed subject, an optional scope and a sign-off', () => {
    expect(messageErrors(`feat(tools): narrow upstream changes\n\nBody.\n\n${SIGNED}\n`)).toEqual([])
    expect(messageErrors(`fix!: drop the old base\n\n${SIGNED}`)).toEqual([])
  })

  it('names a subject without a known type, a missing sign-off and a reasonless `Changelog: none`', () => {
    expect(messageErrors(`Update things\n\n${SIGNED}`)).toEqual([expect.stringContaining('is not `type(scope): summary`')])
    expect(messageErrors(`docs: a page\n\n${MODEL}`)).toEqual([expect.stringContaining('Signed-off-by')])
    expect(messageErrors(`chore: tidy\n\nChangelog: none\n${SIGNED}`)).toEqual([expect.stringContaining('needs its reason')])
    expect(messageErrors(`chore: tidy\n\nChangelog: none (tooling only)\n${SIGNED}`)).toEqual([])
  })

  it('ignores git\'s comment lines and exempts merges and reverts from the subject rule', () => {
    expect(messageErrors(`# Please enter the commit message\ndocs: a page\n\n${SIGNED}\n# On branch main`)).toEqual([])
    expect(messageErrors(`Merge branch 'main'\n\n${SIGNED}`)).toEqual([])
    expect(messageErrors(`Revert "feat: a thing"\n\n${SIGNED}`)).toEqual([])
  })
})

describe('the Model line', () => {
  it('passes with one model, several models, an effort, or none', () => {
    expect(messageErrors(`docs: a page\n\nModel: Claude Opus 5.5 (high) via Claude Code\n${SIGN_OFF_ONLY}`)).toEqual([])
    expect(messageErrors(`docs: a page\n\nModel: GPT-5.5, Claude Sonnet 5 via Delorun\n${SIGN_OFF_ONLY}`)).toEqual([])
    expect(messageErrors(`docs: a page\n\nModel: none\n${SIGN_OFF_ONLY}`)).toEqual([])
  })

  it('refuses a message without a Model line, naming the rule', () => {
    expect(messageErrors(`docs: a page\n\n${SIGN_OFF_ONLY}`)).toEqual([
      'no `Model: <model> via <tool>` line; write `Model: none` for work with no model',
    ])
  })

  it('refuses two Model lines, and a Model line without its tool or with an empty model', () => {
    expect(messageErrors(`docs: a page\n\n${MODEL}\nModel: none\n${SIGN_OFF_ONLY}`)).toEqual([
      '2 `Model:` lines; keep exactly one, listing every model with commas',
    ])
    expect(messageErrors(`docs: a page\n\nModel: Claude Opus 5.5\n${SIGN_OFF_ONLY}`)).toEqual([
      '`Model: Claude Opus 5.5` is not `Model: <model>[, <model>…] via <tool>` or `Model: none`',
    ])
    expect(messageErrors(`docs: a page\n\nModel: Claude, via Claude Code\n${SIGN_OFF_ONLY}`)).toHaveLength(1)
  })

  it('exempts a merge commit, whose message git writes', () => {
    expect(messageErrors(`Merge branch 'main'\n\n${SIGN_OFF_ONLY}`)).toEqual([])
  })
})

describe('session links', () => {
  it('refuses a Claude-Session trailer and each hosted session link in the list', () => {
    expect(messageErrors(`docs: a page\n\n${SIGNED}\nClaude-Session: https://claude.ai/code/session_01ABC`)).toEqual([
      'a `Claude-Session:` trailer; a link to a hosted agent session never enters public history',
      'a Claude Code session link; a link to a hosted agent session never enters public history',
    ])
    expect(messageErrors(`docs: a page\n\nSee https://chatgpt.com/codex/tasks/task_e_123.\n\n${SIGNED}`)).toEqual([
      'a Codex task link; a link to a hosted agent session never enters public history',
    ])
    for (const url of ['https://claude.ai/chat/abc', 'https://claude.ai/share/abc', 'https://chatgpt.com/c/abc', 'https://chat.openai.com/share/abc']) {
      expect(messageErrors(`docs: a page\n\nSee ${url}.\n\n${SIGNED}`), url).toHaveLength(1)
    }
    for (const link of SESSION_LINKS) expect(link.pattern.flags).toContain('i')
  })

  it('passes a link to the repository or its documentation', () => {
    expect(messageErrors(`docs: a page\n\nSee https://github.com/twickas/delorun/issues/157.\n\n${SIGNED}`)).toEqual([])
  })
})

describe('Co-Authored-By', () => {
  it('passes a real person', () => {
    expect(messageErrors(`docs: a page\n\n${MODEL}\nCo-Authored-By: Ada Lovelace <ada@example.com>\n${SIGN_OFF_ONLY}`)).toEqual([])
    expect(messageErrors(`docs: a page\n\n${MODEL}\nCo-authored-by: Claude Monet <claude@example.com>\n${SIGN_OFF_ONLY}`)).toEqual([])
  })

  it('refuses a model vendor\'s no-reply address, whatever the name and the case of the trailer', () => {
    expect(messageErrors(`docs: a page\n\n${MODEL}\nCo-Authored-By: Claude <noreply@anthropic.com>\n${SIGN_OFF_ONLY}`)).toEqual([
      '`Co-Authored-By: Claude <noreply@anthropic.com>` names a model vendor\'s no-reply address; `Co-Authored-By` is for real people, and the `Model:` line names the model',
    ])
    expect(messageErrors(`docs: a page\n\n${MODEL}\nco-authored-by: Helper <noreply@deepseek.com>\n${SIGN_OFF_ONLY}`)).toHaveLength(1)
  })

  it('refuses a model\'s name at any address', () => {
    for (const name of ['Claude Opus 5.5', 'GPT-5', 'Codex', 'Gemini 3 Pro', 'Claude Code', 'Claude Opus 4.1 (1M context)']) {
      const errors = messageErrors(`docs: a page\n\n${MODEL}\nCo-Authored-By: ${name} <bot@example.com>\n${SIGN_OFF_ONLY}`)
      expect(errors, name).toEqual([`\`Co-Authored-By: ${name} <bot@example.com>\` names a model's name; \`Co-Authored-By\` is for real people, and the \`Model:\` line names the model`])
    }
    expect(messageErrors(`docs: a page\n\n${MODEL}\nCo-Authored-By: Claude Opus 5.5\n${SIGN_OFF_ONLY}`)).toHaveLength(1)
    expect(MODEL_CO_AUTHORS.map(entry => entry.what)).toEqual(['a model vendor\'s no-reply address', 'a model\'s name'])
  })
})

describe('a push\'s commits', () => {
  it('pass when the push adds a changelog fragment or every commit says why none is needed', () => {
    expect(rangeErrors([commit('a1', `feat: a thing\n\n${SIGNED}`, [`${FRAGMENTS}a-thing.md`]), commit('b2', `fix: it\n\n${SIGNED}`)])).toEqual([])
    expect(rangeErrors([commit('a1', `test: more\n\nChangelog: none (tests only)\n${SIGNED}`)])).toEqual([])
  })

  it('name each commit that breaks a message rule', () => {
    expect(rangeErrors([commit('a1b2c3d4e5f6', `test: more\n\nChangelog: none (tests only)\n${SIGN_OFF_ONLY}`)])).toEqual([
      'a1b2c3d4e5: no `Model: <model> via <tool>` line; write `Model: none` for work with no model',
    ])
  })

  it('name each commit with neither a fragment in the push nor a reasoned trailer, and do not count the folder\'s README', () => {
    expect(rangeErrors([commit('a1b2c3d4e5f6', `feat: a thing\n\n${SIGNED}`, [`${FRAGMENTS}README.md`])]))
      .toEqual(['a1b2c3d4e5: no changelog fragment under delorun/changelog/unreleased/ in this push and no `Changelog: none` trailer'])
  })
})

describe('gates:commits from the command line', () => {
  /**
   * Run the commit-message check on one message, as the commit-msg hook does.
   * @param message - the message the hook receives.
   * @returns the exit status and output.
   */
  function hook(message: string): { status: number; output: string } {
    const dir = mkdtempSync(join(tmpdir(), 'delorun-commit-msg-'))
    try {
      const file = join(dir, 'COMMIT_EDITMSG')
      writeFileSync(file, message)
      return runTsx(dir, CHECK, ['--message', file])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  it('refuses a message the commit-msg hook receives without a conventional subject, and accepts a conforming one', () => {
    const refused = hook(`Update things\n\n${SIGNED}\n`)
    expect(refused.status).toBe(1)
    expect(refused.output).toContain('is not `type(scope): summary`')
    expect(hook(`docs: a page\n\n${SIGNED}\nChangelog: none (tooling only)\n`).status).toBe(0)
  }, 60_000)

  it('exits 1 and names the rule for a message without a Model line, with a session link, or crediting a model', () => {
    const noModel = hook(`docs: a page\n\nChangelog: none (tooling only)\n${SIGN_OFF_ONLY}\n`)
    expect(noModel.status).toBe(1)
    expect(noModel.output).toContain('no `Model: <model> via <tool>` line')
    const session = hook(`docs: a page\n\nChangelog: none (tooling only)\n${SIGNED}\nClaude-Session: https://claude.ai/code/session_01ABC\n`)
    expect(session.status).toBe(1)
    expect(session.output).toContain('a link to a hosted agent session never enters public history')
    const coAuthor = hook(`docs: a page\n\nChangelog: none (tooling only)\n${MODEL}\nCo-Authored-By: Claude <noreply@anthropic.com>\n${SIGN_OFF_ONLY}\n`)
    expect(coAuthor.status).toBe(1)
    expect(coAuthor.output).toContain('`Co-Authored-By` is for real people')
  }, 60_000)

  it('checks each commit of a range against the trailer rule, with the base the caller names', (test) => {
    const repo: Scratch = scratchRepo(test)
    const base = repo.commit({ 'base.txt': 'base\n' })
    repo.write({ 'unlogged.txt': 'x\n' })
    repo.run(['add', '-A'])
    repo.run(['commit', '-q', '-m', `feat: unlogged\n\n${SIGNED}`])
    const refused = runTsx(repo.root, CHECK, ['--base', base])
    expect(refused.status).toBe(1)
    expect(refused.output).toContain('no changelog fragment under delorun/changelog/unreleased/')

    repo.write({ 'delorun/changelog/unreleased/feat-unlogged.md': 'Unlogged is now logged.\n' })
    repo.run(['add', '-A'])
    repo.run(['commit', '-q', '-m', `docs: add the fragment\n\n${SIGNED}`])
    expect(runTsx(repo.root, CHECK, ['--base', base]).status).toBe(0)
  }, 60_000)
})
