/**
 * The fork's commit standard, run by the `commit-msg` hook on one message and by the gates on every commit a push adds:
 * a Conventional Commits subject, a DCO sign-off, exactly one `Model:` line, no link to a hosted agent session, a
 * `Co-Authored-By` line only for a real person, and for each change people can perceive a changelog fragment under
 * `delorun/changelog/unreleased/`, otherwise a `Changelog: none` trailer that gives its reason. A merge commit is exempt
 * from the subject, `Model:`, session-link and co-author rules.
 *
 * `node_modules/.bin/tsx delorun/apps/tools/src/check-commits.ts --message <file>` checks one message;
 * `--base <rev>` checks each commit from `rev` to `HEAD`. Exits nonzero with one line per violation.
 *
 * @module @delorun/tools/check-commits
 */
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { rangeCommits } from './checks/gates/commit-range.ts'
import { repositoryRoot } from './git.ts'

/** The Conventional Commits types the fork uses. */
export const COMMIT_TYPES = ['feat', 'fix', 'docs', 'refactor', 'perf', 'test', 'build', 'ci', 'chore', 'revert', 'style'] as const

const SUBJECT = new RegExp(`^(?:${COMMIT_TYPES.join('|')})(?:\\([a-z0-9][a-z0-9.,/ -]*\\))?!?: \\S`)
const SIGN_OFF = /^Signed-off-by: .+ <[^<>@\s]+@[^<>\s]+>$/m
/** The `Changelog: none` trailer; group 1 is the text after `none`, which must name the reason. */
export const CHANGELOG_NONE = /^Changelog: none\b(.*)$/m

/**
 * The `Model:` line: `Model: none` for work with no model, or one or more models, separated by commas, then `via` and
 * the tool, such as `Model: Claude Opus 5.5 (high) via Claude Code`.
 */
const MODEL_LINE = /^Model:(.*)$/gmu
const MODEL_VIA = /^(.+) via (\S.*)$/u

/**
 * Whether the text after `Model:` is `none`, or models separated by commas, then `via` and the tool.
 * @param value - the text after `Model:`, trimmed.
 * @returns true when the value has that form.
 */
function modelValueValid(value: string): boolean {
  if (value === 'none') return true
  const match = MODEL_VIA.exec(value)
  return match !== null && (match[1] ?? '').split(',').every(model => model.trim() !== '')
}

/**
 * The links to hosted agent sessions that never enter public history: such a link dies, and can expose a private
 * conversation. Each entry names what it refuses.
 */
export const SESSION_LINKS: readonly { readonly what: string; readonly pattern: RegExp }[] = [
  { what: 'a `Claude-Session:` trailer', pattern: /^Claude-Session:/imu },
  { what: 'a Claude Code session link', pattern: /claude\.ai\/code\/session_/iu },
  { what: 'a Claude conversation link', pattern: /claude\.ai\/(?:chat|share)\//iu },
  { what: 'a Codex task link', pattern: /chatgpt\.com\/codex\/tasks\//iu },
  { what: 'a ChatGPT conversation link', pattern: /(?:chatgpt\.com|chat\.openai\.com)\/(?:c|share)\//iu },
]

/**
 * The co-author identities that name a model rather than a person, matched against the text after `Co-Authored-By:`.
 * A model vendor's no-reply address can belong to a real GitHub account, so crediting it credits a stranger.
 */
export const MODEL_CO_AUTHORS: readonly { readonly what: string; readonly pattern: RegExp }[] = [
  { what: 'a model vendor\'s no-reply address', pattern: /<(?:noreply@anthropic\.com|noreply@openai\.com|codex@openai\.com|noreply@deepseek\.com|cursoragent@cursor\.com)>\s*$/iu },
  {
    what: 'a model\'s name',
    pattern: /^(?:claude|chatgpt|gpt|codex|gemini|deepseek|copilot|grok|qwen|kimi|llama|mistral|opus|sonnet|haiku|fable)(?:[\s-]+(?:opus|sonnet|haiku|fable|code|pro|flash|ultra|mini|max|coder|chat|turbo|r\d+|v\d[\w.]*|\d[\w.]*|\([^()]*\)))*\s*(?:<[^<>]*>)?\s*$/iu,
  },
]

const CO_AUTHOR = /^Co-Authored-By:\s*(.*)$/gimu

/** Where changelog fragments live, one Markdown file per perceptible change. */
export const FRAGMENTS = 'delorun/changelog/unreleased/'

/** One commit as the range check reads it. */
export interface Commit {
  /** The full commit id. */
  readonly sha: string
  /** The full commit message. */
  readonly message: string
  /** Paths the commit adds. */
  readonly added: readonly string[]
}

/**
 * The violations of the `Model:` rule: exactly one line, naming the models and the tool, or `none`.
 * @param text - the commit message without comment lines.
 * @returns one line per violation.
 */
function modelErrors(text: string): string[] {
  const lines = [...text.matchAll(MODEL_LINE)].map(match => (match[1] ?? '').trim())
  if (lines.length === 0) return ['no `Model: <model> via <tool>` line; write `Model: none` for work with no model']
  if (lines.length > 1) return [`${String(lines.length)} \`Model:\` lines; keep exactly one, listing every model with commas`]
  const [value = ''] = lines
  return modelValueValid(value) ? [] : [`\`Model: ${value}\` is not \`Model: <model>[, <model>…] via <tool>\` or \`Model: none\``]
}

/**
 * The violations of the session-link and co-author rules.
 * @param text - the commit message without comment lines.
 * @returns one line per session link and per co-author line that names a model.
 */
function disclosureErrors(text: string): string[] {
  const errors: string[] = []
  for (const link of SESSION_LINKS) {
    if (link.pattern.test(text)) errors.push(`${link.what}; a link to a hosted agent session never enters public history`)
  }
  for (const match of text.matchAll(CO_AUTHOR)) {
    const identity = (match[1] ?? '').trim()
    const model = MODEL_CO_AUTHORS.find(entry => entry.pattern.test(identity))
    if (model !== undefined) errors.push(`\`Co-Authored-By: ${identity}\` names ${model.what}; \`Co-Authored-By\` is for real people, and the \`Model:\` line names the model`)
  }
  return errors
}

/**
 * The violations of one commit message, without the range's changelog rule.
 * Comment lines (`#`), which git strips, are ignored; a merge or a
 * `Revert "…"` subject is exempt from the subject rule, and a merge also from
 * the `Model:`, session-link and co-author rules.
 * @param message - the full commit message.
 * @returns one line per violation, empty when the message conforms.
 */
export function messageErrors(message: string): string[] {
  const text = message.split('\n').filter(line => !line.startsWith('#')).join('\n').trim()
  const subject = text.split('\n')[0] ?? ''
  const merge = subject.startsWith('Merge ')
  const errors: string[] = []
  if (!merge && !subject.startsWith('Revert "')) {
    if (!SUBJECT.test(subject)) errors.push(`subject "${subject}" is not \`type(scope): summary\` with a type of ${COMMIT_TYPES.join(', ')}`)
    else if (subject.length > 100) errors.push(`subject is ${String(subject.length)} characters; keep it within 100`)
  }
  if (!SIGN_OFF.test(text)) errors.push('no DCO `Signed-off-by: Name <email>` line (commit with -s)')
  const none = CHANGELOG_NONE.exec(text)
  if (none !== null && !/[A-Za-z]/.test(none[1] ?? '')) errors.push('`Changelog: none` needs its reason, such as `Changelog: none (tests only)`')
  if (!merge) errors.push(...modelErrors(text), ...disclosureErrors(text))
  return errors
}

/**
 * The violations of a range of commits: each message's, and the changelog
 * rule, which a commit meets with a `Changelog: none` trailer or the range
 * meets by adding a fragment.
 * @param commits - the commits a push adds, oldest first.
 * @returns one line per violation, each naming its commit.
 */
export function rangeErrors(commits: readonly Commit[]): string[] {
  const fragment = commits.some(commit => commit.added.some(path => path.startsWith(FRAGMENTS) && path.endsWith('.md') && !path.endsWith('/README.md')))
  const errors: string[] = []
  for (const commit of commits) {
    const short = commit.sha.slice(0, 10)
    errors.push(...messageErrors(commit.message).map(error => `${short}: ${error}`))
    if (!fragment && !CHANGELOG_NONE.test(commit.message) && !/^Merge /.test(commit.message)) errors.push(`${short}: no changelog fragment under ${FRAGMENTS} in this push and no \`Changelog: none\` trailer`)
  }
  return errors
}

function main(): number {
  const { values } = parseArgs({ options: { message: { type: 'string' }, base: { type: 'string' } } })
  const errors = values.message !== undefined
    ? messageErrors(readFileSync(values.message, 'utf8'))
    : values.base !== undefined
      ? rangeErrors(rangeCommits(repositoryRoot(process.cwd()), values.base).map(({ sha, message, added }) => ({ sha, message, added })))
      : ['gates:commits: pass --message <file> or --base <rev>']
  for (const error of errors) console.error(error)
  if (errors.length > 0) console.error(`gates:commits: ${String(errors.length)} problem(s); see AGENTS.md (Conventions, Commits)`)
  return errors.length === 0 ? 0 : 1
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) process.exitCode = main()
