import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { FRAGMENTS, MODEL_WORDS, SCISSORS, SESSION_LINKS, VENDOR_DOMAINS, messageErrors, rangeErrors, type Commit, type MessageSource } from '../../src/check-commits.ts'
import { REPO, runTsx, scratchRepo, type Scratch } from './support.ts'

const MODEL = 'Model: Claude Opus 5.5 via Claude Code'
/** The trailers every conforming commit ends with: the model line and the sign-off. */
const SIGNED = `${MODEL}\nSigned-off-by: Delorun Contributor <contributor@example.com>`
const SIGN_OFF_ONLY = 'Signed-off-by: Delorun Contributor <contributor@example.com>'
const CHECK = join(REPO, 'delorun/apps/tools/src/check-commits.ts')
/** The message as the `commit-msg` hook reads it, outside a merge. */
const HOOK: MessageSource = { hook: true, merge: false }
/** The message as the `commit-msg` hook reads it while git concludes a merge. */
const HOOK_MERGE: MessageSource = { hook: true, merge: true }
/** The reason every co-author refusal ends with. */
const REAL_PEOPLE = '`Co-Authored-By` is for real people, and the `Model:` line names the model'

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

  it('exempts a revert from the subject rule', () => {
    expect(messageErrors(`Revert "feat: a thing"\n\n${SIGNED}`)).toEqual([])
  })
})

describe('comment lines and the scissors line', () => {
  it('strips git\'s comment lines in the hook', () => {
    expect(messageErrors(`# Please enter the commit message\ndocs: a page\n\n${SIGNED}\n# On branch main`, HOOK)).toEqual([])
  })

  it('refuses a session link on a `#` line from history, and in the hook too, since `git commit -m` keeps such lines', () => {
    expect(messageErrors(`docs: a page\n\n# https://claude.ai/code/session_01ABC\n\n${SIGNED}`)).toEqual([
      'a Claude Code session link; a link to a hosted agent session never enters public history',
    ])
    expect(messageErrors(`docs: a page\n\n# https://claude.ai/code/session_01ABC\n\n${SIGNED}`, HOOK)).toEqual([
      'a Claude Code session link; a link to a hosted agent session never enters public history',
    ])
  })

  it('drops everything from the scissors line on in the hook, as `git commit -v` writes it', () => {
    const verbose = `docs: a page\n\n${SIGNED}\n${SCISSORS}\n# Do not modify or remove the line above.\ndiff --git a/x b/x\n+Model: none\n+See https://chatgpt.com/c/abc\n`
    expect(messageErrors(verbose, HOOK)).toEqual([])
  })
})

describe('merges', () => {
  it('refuses a "Merge " subject from history like any other, with no exemption', () => {
    expect(messageErrors(`Merge fix\n\nSee https://claude.ai/code/session_01ABC\n\n${SIGN_OFF_ONLY}`)).toEqual([
      expect.stringContaining('subject "Merge fix" is not `type(scope): summary`'),
      'no `Model: <model> via <tool>` line in the trailers; write `Model: none` for work with no model',
      'a Claude Code session link; a link to a hosted agent session never enters public history',
    ])
  })

  it('refuses a "Merge " subject in the hook when git is not concluding a merge', () => {
    expect(messageErrors(`Merge fix\n\nSee https://claude.ai/code/session_01ABC\n\n${SIGN_OFF_ONLY}`, HOOK)).toHaveLength(3)
  })

  it('exempts a merge git is concluding from all but the sign-off rule', () => {
    expect(messageErrors(`Merge fix\n\nSee https://claude.ai/code/session_01ABC\n\n${SIGN_OFF_ONLY}`, HOOK_MERGE)).toEqual([])
    expect(messageErrors(`Merge branch 'main'\n`, HOOK_MERGE)).toEqual([expect.stringContaining('Signed-off-by')])
  })

  it('never exempts from history, even with the merge flag, because the range leaves real merges out', () => {
    expect(messageErrors(`Merge branch 'main'\n\n${SIGN_OFF_ONLY}`, { hook: false, merge: true })).toHaveLength(2)
    expect(rangeErrors([commit('a1b2c3d4e5f6', `Merge branch 'main'\n\n${SIGNED}`)])).toEqual([
      expect.stringContaining('a1b2c3d4e5: subject "Merge branch \'main\'"'),
      'a1b2c3d4e5: no changelog fragment under delorun/changelog/unreleased/ in this push and no `Changelog: none` trailer',
    ])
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
      'no `Model: <model> via <tool>` line in the trailers; write `Model: none` for work with no model',
    ])
  })

  it('reads the Model line only in the trailers, so a body line that starts "Model:" is prose', () => {
    expect(messageErrors(`docs: a page\n\nModel: the data model gains a field.\n\n${SIGNED}`)).toEqual([])
    expect(messageErrors(`docs: a page\n\n${MODEL}\n\nMore prose.\n\n${SIGN_OFF_ONLY}`)).toEqual([
      'no `Model: <model> via <tool>` line in the trailers; write `Model: none` for work with no model',
    ])
  })

  it('reads the paragraph before a sign-off that `git commit -s` put in a paragraph of its own', () => {
    expect(messageErrors(`docs: a page\n\nBody.\n\nRefs #157\nChangelog: none (tooling only)\n${MODEL}\n\n${SIGN_OFF_ONLY}\n`)).toEqual([])
  })

  it('counts a lowercase `model:` trailer as a Model line and refuses it as miscased', () => {
    expect(messageErrors(`docs: a page\n\nmodel: Claude Opus 5.5 via Claude Code\n${SIGN_OFF_ONLY}`)).toEqual([
      '`model: Claude Opus 5.5 via Claude Code` is written `Model: Claude Opus 5.5 via Claude Code`',
    ])
    expect(messageErrors(`docs: a page\n\n${MODEL}\nmodel: none\n${SIGN_OFF_ONLY}`)).toEqual([
      '2 `Model:` lines in the trailers; keep exactly one, listing every model with commas',
    ])
  })

  it('refuses two Model lines, and a Model line without its tool or with an empty model', () => {
    expect(messageErrors(`docs: a page\n\n${MODEL}\nModel: none\n${SIGN_OFF_ONLY}`)).toEqual([
      '2 `Model:` lines in the trailers; keep exactly one, listing every model with commas',
    ])
    expect(messageErrors(`docs: a page\n\nModel: Claude Opus 5.5\n${SIGN_OFF_ONLY}`)).toEqual([
      '`Model: Claude Opus 5.5` is not `Model: <model>[, <model>…] via <tool>` or `Model: none`',
    ])
    expect(messageErrors(`docs: a page\n\nModel: Claude, via Claude Code\n${SIGN_OFF_ONLY}`)).toHaveLength(1)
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

  it('refuses a Claude Code link without the session prefix, a ChatGPT shared link, a custom GPT conversation and a Gemini conversation', () => {
    const forms: readonly (readonly [string, string])[] = [
      ['https://claude.ai/code/01ABCdef', 'a Claude Code link'],
      ['https://chatgpt.com/s/t_abc123', 'a ChatGPT conversation link'],
      ['https://chatgpt.com/g/g-abc-helper/c/0123-4567', 'a custom GPT conversation link'],
      ['https://gemini.google.com/app/0a1b2c3d', 'a Gemini conversation link'],
    ]
    for (const [url, what] of forms) {
      expect(messageErrors(`docs: a page\n\nSee ${url}.\n\n${SIGNED}`), url).toEqual([`${what}; a link to a hosted agent session never enters public history`])
    }
  })

  it('passes a link to the repository or its documentation', () => {
    expect(messageErrors(`docs: a page\n\nSee https://github.com/twickas/delorun/issues/157.\n\n${SIGNED}`)).toEqual([])
  })
})

describe('Co-Authored-By', () => {
  /**
   * The refusals of a message whose trailers credit one co-author.
   * @param identity - the text after `Co-Authored-By:`.
   * @param key - the trailer's key as written.
   * @returns the violations.
   */
  function credited(identity: string, key = 'Co-Authored-By'): string[] {
    return messageErrors(`docs: a page\n\n${MODEL}\n${key}: ${identity}\n${SIGN_OFF_ONLY}`)
  }

  it('passes a real person, including GitHub\'s per-user no-reply address and a name that only starts like a model\'s', () => {
    for (const identity of ['Ada Lovelace <ada@example.org>', 'Jane Doe <12345+jane@users.noreply.github.com>', 'Claudette Smith <c@example.org>', 'Ada <ada@google.com>']) {
      expect(credited(identity), identity).toEqual([])
    }
    expect(credited('Ada Lovelace <ada@example.org>', 'co-authored-by')).toEqual([])
  })

  it('refuses each model, agent, bot, no-reply or malformed identity, naming the rule', () => {
    const refused: readonly (readonly [string, string])[] = [
      ['Claude AI <a@b.co>', 'names a model or agent (`Claude`)'],
      ['"Claude" <x@y.z>', 'is not `Name <local@domain>`'],
      ['copilot-swe-agent[bot] <198982749+Copilot@users.noreply.github.com>', 'names a bot (`[bot]`)'],
      ['Devin AI <158243242+devin-ai-integration[bot]@users.noreply.github.com>', 'names a model or agent (`Devin`)'],
      ['o4-mini <x@y.z>', 'names a model or agent (`o4`)'],
      ['GPT-5.5-codex <x@y.z>', 'names a model or agent (`GPT`)'],
      ['Anthropic Claude <x@y.z>', 'names a model or agent (`Anthropic`)'],
      ['Someone <noreply+1@anthropic.com>', 'has a no-reply address (`noreply+1@`)'],
      ['Helper <no-reply.bot@example.org>', 'has a no-reply address (`no-reply.bot@`)'],
      ['Helper <agent@labs.openai.com>', 'has a model vendor\'s address (`openai.com`)'],
      ['Helper <h@x.ai>', 'has a model vendor\'s address (`x.ai`)'],
      ['Claude <noreply@anthropic.com> (via Claude Code)', 'is not `Name <local@domain>`'],
      ['Claude Opus 5.5', 'is not `Name <local@domain>`'],
      ['Claude Monet <claude@example.com>', 'names a model or agent (`Claude`)'],
      ['Someone <gemini@google.com>', 'has a model\'s or agent\'s address (`gemini`)'],
      ['X <claude-code@example.org>', 'has a model\'s or agent\'s address (`claude`)'],
    ]
    for (const [identity, rule] of refused) {
      expect(credited(identity), identity).toEqual([`\`Co-Authored-By: ${identity}\` ${rule}; ${REAL_PEOPLE}`])
    }
    expect(credited('Helper <noreply@deepseek.com>', 'co-authored-by')).toHaveLength(1)
  })

  it('keeps one list of model words and one of vendor domains', () => {
    expect(MODEL_WORDS).toEqual(expect.arrayContaining(['claude', 'gpt', 'codex', 'copilot', 'devin', 'o1', 'o3', 'o4', 'fable']))
    expect(VENDOR_DOMAINS).toEqual(expect.arrayContaining(['anthropic.com', 'openai.com', 'cognition.ai', 'x.ai']))
  })
})

describe('Assisted-by and Generated-by', () => {
  it('refuses a trailer that names a model, an agent, a bot, a no-reply address or a vendor', () => {
    const refused: readonly (readonly [string, string])[] = [
      ['Assisted-by: Claude Opus 5.5', 'names a model or agent (`Claude`)'],
      ['assisted-by: GPT-5.5-codex', 'names a model or agent (`GPT`)'],
      ['Generated-by: renovate[bot]', 'names a bot (`[bot]`)'],
      ['Generated-by: Helper <noreply@example.org>', 'has a no-reply address (`noreply@`)'],
      ['Assisted-by: Helper <h@cognition.ai>', 'has a model vendor\'s address (`cognition.ai`)'],
    ]
    for (const [line, rule] of refused) {
      expect(messageErrors(`docs: a page\n\n${MODEL}\n${line}\n${SIGN_OFF_ONLY}`), line).toEqual([`\`${line}\` ${rule}; the \`Model:\` line names the model`])
    }
  })

  it('passes one that names a person or a tool that is not a model', () => {
    expect(messageErrors(`docs: a page\n\n${MODEL}\nAssisted-by: Ada Lovelace <ada@example.org>\nGenerated-by: prettier\n${SIGN_OFF_ONLY}`)).toEqual([])
  })
})

describe('a push\'s commits', () => {
  it('pass when the push adds a changelog fragment or every commit says why none is needed', () => {
    expect(rangeErrors([commit('a1', `feat: a thing\n\n${SIGNED}`, [`${FRAGMENTS}a-thing.md`]), commit('b2', `fix: it\n\n${SIGNED}`)])).toEqual([])
    expect(rangeErrors([commit('a1', `test: more\n\nChangelog: none (tests only)\n${SIGNED}`)])).toEqual([])
  })

  it('name each commit that breaks a message rule', () => {
    expect(rangeErrors([commit('a1b2c3d4e5f6', `test: more\n\nChangelog: none (tests only)\n${SIGN_OFF_ONLY}`)])).toEqual([
      'a1b2c3d4e5: no `Model: <model> via <tool>` line in the trailers; write `Model: none` for work with no model',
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

  it('exempts a "Merge " message in the hook only while the repository holds MERGE_HEAD, in a linked worktree too', (test) => {
    const repo: Scratch = scratchRepo(test)
    const head = repo.commit({ 'base.txt': 'base\n' })
    const file = join(repo.root, 'MERGE_MSG_FIXTURE')
    writeFileSync(file, `Merge fix\n\nSee https://claude.ai/code/session_01ABC\n\n${SIGN_OFF_ONLY}\n`)
    const refused = runTsx(repo.root, CHECK, ['--message', file])
    expect(refused.status).toBe(1)
    expect(refused.output).toContain('subject "Merge fix" is not')
    expect(refused.output).toContain('no `Model: <model> via <tool>` line')

    writeFileSync(repo.run(['rev-parse', '--absolute-git-dir']) + '/MERGE_HEAD', `${head}\n`)
    expect(runTsx(repo.root, CHECK, ['--message', file]).status).toBe(0)

    const linked = join(repo.root, 'linked')
    repo.run(['worktree', 'add', '-q', '-b', 'side', linked])
    expect(runTsx(linked, CHECK, ['--message', file]).status, 'the main worktree\'s MERGE_HEAD is not the linked one\'s').toBe(1)
    writeFileSync(resolve(linked, repo.run(['-C', linked, 'rev-parse', '--git-path', 'MERGE_HEAD'])), `${head}\n`)
    expect(runTsx(linked, CHECK, ['--message', file]).status).toBe(0)
  }, 60_000)

  it('refuses a commit whose subject starts "Merge " in the range, where real merges are already left out', (test) => {
    const repo: Scratch = scratchRepo(test)
    const base = repo.commit({ 'base.txt': 'base\n' })
    repo.write({ 'x.txt': 'x\n' })
    repo.run(['add', '-A'])
    repo.run(['commit', '-q', '-m', `Merge my feature\n\nSee https://claude.ai/code/session_01ABC\n\nChangelog: none (tooling only)\nCo-Authored-By: Claude <noreply@anthropic.com>\n${SIGN_OFF_ONLY}`])
    const refused = runTsx(repo.root, CHECK, ['--base', base])
    expect(refused.status).toBe(1)
    expect(refused.output).toContain('subject "Merge my feature" is not')
    expect(refused.output).toContain('a Claude Code session link')
    expect(refused.output).toContain('`Co-Authored-By` is for real people')
  }, 60_000)
})
