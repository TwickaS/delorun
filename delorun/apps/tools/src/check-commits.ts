/**
 * The fork's commit standard, run by the `commit-msg` hook on one message and by the gates on every commit a push adds:
 * a Conventional Commits subject, a DCO sign-off, exactly one `Model:` line in the trailer block, no link to a hosted
 * agent session, a `Co-Authored-By` line only for a real person, no `Assisted-by:` or `Generated-by:` trailer that names
 * a model, and for each change people can perceive a changelog fragment under `delorun/changelog/unreleased/`, otherwise
 * a `Changelog: none` trailer that gives its reason. Only the hook strips git's comment lines and the part from the
 * scissors line on, because a message given with `git commit -m` keeps its `#` lines in history; for the same reason
 * the hook still refuses a session link or a model's identity on a comment line. Only the hook exempts a
 * merge, and only while git is concluding one (`MERGE_HEAD` exists): the exempt message keeps the sign-off rule and is
 * free of the subject, `Model:`, session-link and co-author rules. The range has no merge exemption, because it leaves
 * real merges out.
 *
 * `node_modules/.bin/tsx delorun/apps/tools/src/check-commits.ts --message <file>` checks one message;
 * `--base <rev>` checks each commit from `rev` to `HEAD`. Exits nonzero with one line per violation.
 *
 * @module @delorun/tools/check-commits
 */
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { rangeCommits } from './checks/gates/commit-range.ts'
import { repositoryRoot, runGit } from './git.ts'

/** The Conventional Commits types the fork uses. */
export const COMMIT_TYPES = ['feat', 'fix', 'docs', 'refactor', 'perf', 'test', 'build', 'ci', 'chore', 'revert', 'style'] as const

const SUBJECT = new RegExp(`^(?:${COMMIT_TYPES.join('|')})(?:\\([a-z0-9][a-z0-9.,/ -]*\\))?!?: \\S`)
const SIGN_OFF = /^Signed-off-by: .+ <[^<>@\s]+@[^<>\s]+>$/m
/** The `Changelog: none` trailer; group 1 is the text after `none`, which must name the reason. */
export const CHANGELOG_NONE = /^Changelog: none\b(.*)$/m

/** The line from which git drops the rest of an edited message, such as the diff `git commit -v` shows. */
export const SCISSORS = '# ------------------------ >8 ------------------------'

/**
 * The `Model:` line: `Model: none` for work with no model, or one or more models, separated by commas, then `via` and
 * the tool, such as `Model: Claude Opus 5.5 (high) via Claude Code`. The key is matched in any case so that a
 * miscased line is counted and refused rather than missed.
 */
const MODEL_LINE = /^(model):(.*)$/gimu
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
  { what: 'a Claude Code link', pattern: /claude\.ai\/code\/(?!session_)[^\s/?#]/iu },
  { what: 'a Claude conversation link', pattern: /claude\.ai\/(?:chat|share)\//iu },
  { what: 'a Codex task link', pattern: /chatgpt\.com\/codex\/tasks\//iu },
  { what: 'a ChatGPT conversation link', pattern: /(?:chatgpt\.com|chat\.openai\.com)\/(?:c|share|s)\//iu },
  { what: 'a custom GPT conversation link', pattern: /chatgpt\.com\/g\/[^\s/]+\/c\//iu },
  { what: 'a Gemini conversation link', pattern: /gemini\.google\.com\/app\//iu },
]

/**
 * The words that name a model or an agent rather than a person, matched against each word of a co-author's name and
 * of an address's local part, and anywhere in an `Assisted-by:` or `Generated-by:` trailer, in any case. A word ends at anything that is not a
 * letter or a digit, so `GPT-5.5-codex` holds `gpt` and `o4-mini` holds `o4`, while `Claudette` holds no listed word.
 */
export const MODEL_WORDS: readonly string[] = [
  'claude', 'anthropic', 'gpt', 'chatgpt', 'openai', 'codex', 'copilot', 'gemini', 'bard', 'devin', 'deepseek', 'grok',
  'qwen', 'kimi', 'llama', 'mistral', 'cursor', 'aider', 'jules', 'opus', 'sonnet', 'haiku', 'fable', 'o1', 'o3', 'o4',
]

/**
 * The model vendors' mail domains; an address at one of them, or at a subdomain, belongs to a vendor, not a
 * contributor. A vendor's no-reply address can belong to a real GitHub account, so crediting it credits a stranger.
 */
export const VENDOR_DOMAINS: readonly string[] = ['anthropic.com', 'openai.com', 'deepseek.com', 'cursor.com', 'cognition.ai', 'x.ai', 'mistral.ai']

const MODEL_WORD = new RegExp(`(?<![\\p{L}\\p{N}])(?:${MODEL_WORDS.join('|')})(?![\\p{L}\\p{N}])`, 'iu')
/** A no-reply local part; GitHub's per-user form `12345+login@users.noreply.github.com` has another local part. */
const NO_REPLY = /^no-?reply(?:[+.].+)?$/iu
/** `Name <local@domain>`: a name without `<`, `>` or `"`, then one address in angle brackets, then nothing. */
const IDENTITY = /^([^<>"]+?)\s*<([^<>\s@]+)@([^<>\s@]+)>$/u
const ADDRESS = /([^<>\s@"(),;]+)@([^<>\s@"(),;]+)/gu
const CO_AUTHOR = /^Co-Authored-By:(.*)$/gimu
const ASSISTED = /^((?:Assisted|Generated)-by):(.*)$/gimu
const MODEL_NAMES = 'the `Model:` line names the model'
const REAL_PEOPLE = `\`Co-Authored-By\` is for real people, and ${MODEL_NAMES}`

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
 * The violations of the `Model:` rule: exactly one line in the trailer block, naming the models and the tool, or
 * `none`. A `Model:` line in the body is prose, not the trailer.
 * @param trailers - the message's last paragraph.
 * @returns one line per violation.
 */
function modelErrors(trailers: string): string[] {
  const lines = [...trailers.matchAll(MODEL_LINE)].map(match => ({ key: match[1] ?? '', value: (match[2] ?? '').trim() }))
  if (lines.length === 0) return ['no `Model: <model> via <tool>` line in the trailers; write `Model: none` for work with no model']
  if (lines.length > 1) return [`${String(lines.length)} \`Model:\` lines in the trailers; keep exactly one, listing every model with commas`]
  const [{ key, value } = { key: '', value: '' }] = lines
  if (key !== 'Model') return [`\`${key}: ${value}\` is written \`Model: ${value}\``]
  return modelValueValid(value) ? [] : [`\`Model: ${value}\` is not \`Model: <model>[, <model>…] via <tool>\` or \`Model: none\``]
}

/**
 * Why an address belongs to a bot, a no-reply mailbox, a model vendor, or a model or agent rather than a person: a
 * local part that holds a model word, such as `claude-code@`, is a model's.
 * @param local - the part before `@`.
 * @param domain - the part after `@`.
 * @returns the rule the address breaks, or undefined when it may be a person's.
 */
function addressRule(local: string, domain: string): string | undefined {
  if (`${local}@${domain}`.toLowerCase().includes('[bot]')) return 'names a bot (`[bot]`)'
  if (NO_REPLY.test(local)) return `has a no-reply address (\`${local}@\`)`
  const host = domain.toLowerCase()
  const vendor = VENDOR_DOMAINS.find(name => host === name || host.endsWith(`.${name}`))
  if (vendor !== undefined) return `has a model vendor's address (\`${vendor}\`)`
  const word = MODEL_WORD.exec(local)
  return word === null ? undefined : `has a model's or agent's address (\`${word[0]}\`)`
}

/**
 * Why a name is a bot's, a model's or an agent's rather than a person's.
 * @param name - the name, or the whole text of a trailer.
 * @returns the rule the name breaks, or undefined when it may be a person's.
 */
function nameRule(name: string): string | undefined {
  if (name.toLowerCase().includes('[bot]')) return 'names a bot (`[bot]`)'
  const word = MODEL_WORD.exec(name)
  return word === null ? undefined : `names a model or agent (\`${word[0]}\`)`
}

/**
 * The rule a `Co-Authored-By` identity breaks: it must be `Name <local@domain>`, and neither part may name a bot, a
 * model or an agent, nor the address be a no-reply mailbox, a model vendor's, or one whose local part holds a model word.
 * @param identity - the text after `Co-Authored-By:`, trimmed.
 * @returns the rule it breaks, or undefined when it may be a person.
 */
function coAuthorRule(identity: string): string | undefined {
  const match = IDENTITY.exec(identity)
  if (match === null) return 'is not `Name <local@domain>`'
  const [, name = '', local = '', domain = ''] = match
  return nameRule(name) ?? addressRule(local, domain)
}

/**
 * The rule an `Assisted-by:` or `Generated-by:` trailer breaks: it may not name a model, an agent or a bot, nor hold a
 * no-reply or model vendor's address.
 * @param value - the text after the key, trimmed.
 * @returns the rule it breaks, or undefined when it names neither.
 */
function assistedRule(value: string): string | undefined {
  const named = nameRule(value)
  if (named !== undefined) return named
  for (const address of value.matchAll(ADDRESS)) {
    const rule = addressRule(address[1] ?? '', address[2] ?? '')
    if (rule !== undefined) return rule
  }
  return undefined
}

/**
 * The violations of the session-link, co-author and assistance-trailer rules.
 * @param text - the commit message as the check reads it.
 * @returns one line per session link and per trailer that names a model, an agent, a bot or a vendor.
 */
function disclosureErrors(text: string): string[] {
  const errors: string[] = []
  for (const link of SESSION_LINKS) {
    if (link.pattern.test(text)) errors.push(`${link.what}; a link to a hosted agent session never enters public history`)
  }
  for (const match of text.matchAll(CO_AUTHOR)) {
    const identity = (match[1] ?? '').trim()
    const rule = coAuthorRule(identity)
    if (rule !== undefined) errors.push(`\`Co-Authored-By: ${identity}\` ${rule}; ${REAL_PEOPLE}`)
  }
  for (const match of text.matchAll(ASSISTED)) {
    const value = (match[2] ?? '').trim()
    const rule = assistedRule(value)
    if (rule !== undefined) errors.push(`\`${match[1] ?? ''}: ${value}\` ${rule}; ${MODEL_NAMES}`)
  }
  return errors
}

/** How the caller read the message, which only it can know. */
export interface MessageSource {
  /**
   * True for the message the `commit-msg` hook receives: git has not yet stripped its comment lines or the part from
   * the scissors line on, so the check does. False for a commit already in history, whose `#` lines are kept.
   */
  readonly hook: boolean
  /** True only in the hook while git concludes a merge (`MERGE_HEAD` exists); the range never sets it. */
  readonly merge: boolean
}

/**
 * The message as git will record it: in the hook, without the part from the scissors line on and without comment
 * lines; from history, as it is.
 * @param message - the full commit message.
 * @param hook - whether the message is the one the `commit-msg` hook receives.
 * @returns the text, trimmed.
 */
function recordedText(message: string, hook: boolean): string {
  if (!hook) return message.trim()
  return beforeScissors(message).split('\n').filter(line => !line.startsWith('#')).join('\n').trim()
}

/**
 * The message up to git's scissors line, comment lines kept.
 * @param message - the full commit message.
 * @returns the text before the scissors line, or the whole message when it has none.
 */
function beforeScissors(message: string): string {
  const lines = message.split('\n')
  const scissors = lines.indexOf(SCISSORS)
  return (scissors === -1 ? lines : lines.slice(0, scissors)).join('\n')
}

/**
 * The message's trailer block: its last paragraph, joined to the paragraph before when the last holds only
 * `Signed-off-by:` lines, because `git commit -s` starts a paragraph of its own after trailers it does not recognise,
 * such as a `Refs #157` line.
 * @param text - the message as the check reads it.
 * @returns the trailer block.
 */
function trailerBlock(text: string): string {
  const paragraphs = text.split(/\n[ \t]*\n/u)
  const last = paragraphs.at(-1) ?? ''
  const signOffs = paragraphs.length > 2 && last.split('\n').every(line => line.startsWith('Signed-off-by:'))
  return signOffs ? `${paragraphs.at(-2) ?? ''}\n${last}` : last
}

/**
 * The violations of one commit message, without the range's changelog rule.
 * A `Revert "…"` subject is exempt from the subject rule; a merge the hook
 * sees while git concludes it is exempt from the subject, `Model:`,
 * session-link and co-author rules, and keeps the sign-off rule.
 * @param message - the full commit message.
 * @param source - how the caller read it; omitted for a commit in history.
 * @returns one line per violation, empty when the message conforms.
 */
export function messageErrors(message: string, source: MessageSource = { hook: false, merge: false }): string[] {
  const text = recordedText(message, source.hook)
  const subject = text.split('\n')[0] ?? ''
  const merge = source.hook && source.merge
  const errors: string[] = []
  if (!merge && !subject.startsWith('Revert "')) {
    if (!SUBJECT.test(subject)) errors.push(`subject "${subject}" is not \`type(scope): summary\` with a type of ${COMMIT_TYPES.join(', ')}`)
    else if (subject.length > 100) errors.push(`subject is ${String(subject.length)} characters; keep it within 100`)
  }
  if (!SIGN_OFF.test(text)) errors.push('no DCO `Signed-off-by: Name <email>` line (commit with -s)')
  const none = CHANGELOG_NONE.exec(text)
  if (none !== null && !/[A-Za-z]/.test(none[1] ?? '')) errors.push('`Changelog: none` needs its reason, such as `Changelog: none (tests only)`')
  if (!merge) {
    // The hook cannot tell whether git will strip `#` lines (`git commit -m` keeps them), so links and identities on
    // comment lines are refused there too.
    errors.push(...modelErrors(trailerBlock(text)), ...disclosureErrors(source.hook ? beforeScissors(message) : text))
  }
  return errors
}

/**
 * The violations of a range of commits: each message's, and the changelog
 * rule, which a commit meets with a `Changelog: none` trailer or the range
 * meets by adding a fragment. No commit is exempt as a merge: the range
 * leaves real merges out, so a subject that starts `Merge ` is an ordinary one.
 * @param commits - the commits a push adds, oldest first.
 * @returns one line per violation, each naming its commit.
 */
export function rangeErrors(commits: readonly Commit[]): string[] {
  const fragment = commits.some(commit => commit.added.some(path => path.startsWith(FRAGMENTS) && path.endsWith('.md') && !path.endsWith('/README.md')))
  const errors: string[] = []
  for (const commit of commits) {
    const short = commit.sha.slice(0, 10)
    errors.push(...messageErrors(commit.message).map(error => `${short}: ${error}`))
    if (!fragment && !CHANGELOG_NONE.test(commit.message)) errors.push(`${short}: no changelog fragment under ${FRAGMENTS} in this push and no \`Changelog: none\` trailer`)
  }
  return errors
}

/**
 * Whether git is concluding a merge in the repository a directory lies in: its `MERGE_HEAD` exists. The path comes
 * from `git rev-parse --git-path`, which names the worktree's own git directory in a linked worktree.
 * @param cwd - the directory the hook runs in.
 * @returns true when `MERGE_HEAD` exists; false outside a repository.
 */
export function concludingMerge(cwd: string): boolean {
  const run = runGit(cwd, ['rev-parse', '--git-path', 'MERGE_HEAD'])
  return run.status === 0 && existsSync(resolve(cwd, run.stdout.trim()))
}

function main(): number {
  const { values } = parseArgs({ options: { message: { type: 'string' }, base: { type: 'string' } } })
  const errors = values.message !== undefined
    ? messageErrors(readFileSync(values.message, 'utf8'), { hook: true, merge: concludingMerge(process.cwd()) })
    : values.base !== undefined
      ? rangeErrors(rangeCommits(repositoryRoot(process.cwd()), values.base).map(({ sha, message, added }) => ({ sha, message, added })))
      : ['gates:commits: pass --message <file> or --base <rev>']
  for (const error of errors) console.error(error)
  if (errors.length > 0) console.error(`gates:commits: ${String(errors.length)} problem(s); see AGENTS.md (Conventions, Commits)`)
  return errors.length === 0 ? 0 : 1
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) process.exitCode = main()
