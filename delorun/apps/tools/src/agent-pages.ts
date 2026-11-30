/**
 * The agent pages: one page per coding tool under `.agents/tools/`, rendered from `.agents/tools/tools.json` and the
 * role cards in `.agents/roles/`. Model names live only in `tools.json`; the cards are in neutral words. Run from
 * anywhere:
 *
 * - `node_modules/.bin/tsx delorun/apps/tools/src/agent-pages.ts` writes the pages.
 * - `node_modules/.bin/tsx delorun/apps/tools/src/agent-pages.ts --check` prints one line per problem and exits 1 on a
 *   problem. It is the `gates:agent-pages` gate.
 *
 * The rules `--check` holds:
 *
 * 1. `tools.json` parses and has the fields {@link toolsFileSchema} names, with no tool id repeated.
 * 2. Every role card of {@link ROLES} exists, opens with a `# ` title and a one-line summary paragraph without a `|`
 *    (it fills a table cell), holds at most {@link CARD_WORD_LIMIT} words, counted as `wc -w` counts them, and names no
 *    tool and no model of `tools.json`. Names match as case-sensitive substrings, so with Delorun a tool, no card says
 *    "Delorun": the cards speak of the repository, not the product, and a lower-case path such as `delorun/apps` passes.
 * 3. Each tool's page is exactly what {@link renderPage} writes, and the folder holds no other Markdown page.
 *
 * @module @delorun/tools/agent-pages
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { z } from 'zod'

/** The repository root, four folders above this module. */
export const REPOSITORY_ROOT = fileURLToPath(new URL('../../../../', import.meta.url))

/** The folder of the tool pages and their source, relative to the repository root. */
export const TOOLS_DIR = '.agents/tools'

/** The source of the tool pages, relative to the repository root. */
export const TOOLS_FILE = `${TOOLS_DIR}/tools.json`

/** The folder of the role cards, relative to the repository root. */
export const ROLES_DIR = '.agents/roles'

/** This module, relative to the repository root, as the pages and the messages name it. */
export const AGENT_PAGES_TOOL = 'delorun/apps/tools/src/agent-pages.ts'

/** The gate's id in the check runner. */
export const AGENT_PAGES_GATE_ID = 'gates:agent-pages'

/** The role cards, in the order the pages list them; each is `.agents/roles/<role>.md`. */
export const ROLES = ['worker', 'reviewer', 'planner', 'steward'] as const

/** The model tiers, in the order the pages list them. */
export const TIERS = ['strong', 'standard', 'fast'] as const

/** The most words a role card may hold. */
export const CARD_WORD_LIMIT = 200

/** One line of text: a paragraph of a page or a table cell, which a newline would break. */
const line = z.string().min(1).refine(text => !text.includes('\n'), 'holds a newline')
/** A table cell, which a `|` would split. */
const cell = line.refine(text => !text.includes('|'), 'holds a `|`')
const paragraphs = z.array(line).min(1)
/** A command or command pattern, which the pages set in code spans. */
const command = cell.refine(text => !text.includes('`'), 'holds a backtick')
const tier = z.strictObject({ model: cell, id: cell.regex(/^[^/\s]+(?:\/[^/\s]+)?$/, 'is not a model id or a provider/model id'), effort: cell, set: cell })
const source = z.union([
  z.strictObject({ title: cell, url: line.regex(/^https:\/\/\S+$/, 'is not an https address') }),
  z.strictObject({ title: cell, path: line.regex(/^[\w@.+-]+(?:\/[\w@.+-]+)*$/, 'is not a repository path') }),
])
const tool = z.strictObject({
  id: z.string().regex(/^[a-z][a-z0-9-]*$/, 'is not a lower-case page name'),
  name: cell,
  instructions: paragraphs,
  skills: paragraphs,
  helpers: paragraphs,
  tiers: z.strictObject({ strong: tier, standard: tier, fast: tier }),
  tierNotes: z.array(line),
  bypass: line,
  permissions: paragraphs,
  headless: paragraphs,
  sources: z.array(source).min(1),
})

/**
 * The fields of `tools.json`: what each tier is for; the commands the loop needs, the command patterns to deny and those
 * left to ask a person, each tool writing them in its own rule syntax; what stays forbidden in every tool (each tool
 * adds its own `bypass` line); the loop every page lists; and the tools.
 */
export const toolsFileSchema = z.strictObject({
  tiers: z.strictObject({ strong: cell, standard: cell, fast: cell }),
  allow: z.array(command).min(1),
  deny: z.array(command).min(1),
  ask: z.array(command).min(1),
  forbidden: paragraphs,
  loop: paragraphs,
  tools: z.array(tool).min(1),
})

/** The parsed `tools.json`. */
export type ToolsFile = z.infer<typeof toolsFileSchema>

/** One tool of `tools.json`. */
export type Tool = ToolsFile['tools'][number]

/** A role card as the pages list it. */
export interface RoleCard {
  /** The role, which names its file. */
  readonly role: (typeof ROLES)[number]
  /** The card's title, such as `Worker`. */
  readonly title: string
  /** The card's first paragraph. */
  readonly summary: string
}

/** What the check reads from a repository. */
export interface AgentSources {
  /** The text of `tools.json`, or undefined when it is not there. */
  readonly tools: string | undefined
  /** The text of each role card, by role; undefined when the card is not there. */
  readonly cards: Readonly<Record<(typeof ROLES)[number], string | undefined>>
  /** The Markdown files in the tools folder, by file name, with their text. */
  readonly pages: ReadonlyMap<string, string>
}

/**
 * Parse `tools.json`.
 * @param text - its text.
 * @returns the parsed file, or undefined with the problems.
 */
export function parseTools(text: string): { readonly tools?: ToolsFile; readonly errors: readonly string[] } {
  let json: unknown
  try {
    json = JSON.parse(text)
  }
  catch (error) {
    return { errors: [`${TOOLS_FILE} is not JSON: ${error instanceof Error ? error.message : String(error)}`] }
  }
  const parsed = toolsFileSchema.safeParse(json)
  if (!parsed.success) return { errors: parsed.error.issues.map(issue => `${TOOLS_FILE}: ${issue.path.join('.') || '(root)'} ${issue.message}`) }
  const ids = parsed.data.tools.map(entry => entry.id)
  const repeated = ids.filter((id, index) => ids.indexOf(id) !== index)
  if (repeated.length > 0) return { errors: [...new Set(repeated)].map(id => `${TOOLS_FILE}: the tool id ${id} repeats`) }
  return { tools: parsed.data, errors: [] }
}

/**
 * The names a role card may not hold: each tool's name and each tier's model and id, with a provider-prefixed id's
 * bare id too, and never an empty name, which every text holds. Matching is case-sensitive, so a lower-case path such as
 * `delorun/apps` is not a tool's name.
 * @param tools - the parsed `tools.json`.
 * @returns the names, without repeats.
 */
export function forbiddenNames(tools: ToolsFile): string[] {
  const names = tools.tools.flatMap(entry => [entry.name, ...TIERS.flatMap((name) => {
    const { model, id } = entry.tiers[name]
    return [model, id, id.slice(id.lastIndexOf('/') + 1)]
  })])
  return [...new Set(names)].filter(name => name !== '')
}

/**
 * Read a role card and check rule 2.
 * @param role - the card's role.
 * @param text - its text, or undefined when it is not there.
 * @param forbidden - the names it may not hold, from {@link forbiddenNames}.
 * @returns the card, or undefined, with the problems.
 */
export function parseCard(role: (typeof ROLES)[number], text: string | undefined, forbidden: readonly string[]): { readonly card?: RoleCard; readonly errors: readonly string[] } {
  const path = `${ROLES_DIR}/${role}.md`
  if (text === undefined) return { errors: [`${path} does not exist`] }
  const blocks = text.split(/\n\s*\n/).map(block => block.trim()).filter(block => block !== '')
  const title = /^# (\S.*)$/.exec(blocks[0] ?? '')?.[1]
  const summary = blocks[1]
  const errors: string[] = []
  if (title === undefined || summary === undefined || summary.includes('\n') || summary.startsWith('#')) errors.push(`${path} does not open with a "# " title line and a one-line summary paragraph`)
  else if (summary.includes('|')) errors.push(`${path}: the summary holds a \`|\`, which would split its cell in the pages' role table`)
  const words = text.split(/\s+/).filter(word => word !== '').length
  if (words > CARD_WORD_LIMIT) errors.push(`${path} holds ${String(words)} words; a role card holds at most ${String(CARD_WORD_LIMIT)}`)
  for (const name of forbidden) {
    if (text.includes(name)) errors.push(`${path} names ${name}; a role card names no tool and no model (model names live only in ${TOOLS_FILE})`)
  }
  if (title === undefined || summary === undefined || errors.length > 0) return { errors }
  return { card: { role, title, summary }, errors }
}

/**
 * Render one tool's page.
 * @param tools - the parsed `tools.json`.
 * @param entry - the tool, one of `tools.tools`.
 * @param cards - the role cards, in {@link ROLES} order.
 * @returns the page's text.
 */
export function renderPage(tools: ToolsFile, entry: Tool, cards: readonly RoleCard[]): string {
  const others = tools.tools.filter(other => other.id !== entry.id).map(other => `[${other.name}](${other.id}.md)`)
  const section = (heading: string, body: readonly string[]): string[] => [`## ${heading}`, ...body]
  const code = (items: readonly string[]): string => items.map(item => `\`${item}\``).join(', ')
  const blocks = [
    `<!-- Generated by ${AGENT_PAGES_TOOL} from ${TOOLS_FILE} and the role cards in ${ROLES_DIR}/. Edit those and run the tool; do not edit this file. -->`,
    `# Working here with ${entry.name}`,
    `This page tells an agent in ${entry.name} how to take a task in this repository to a merged pull request: how ${entry.name} finds the guidance, the skills and the role cards, how it starts a helper agent, and which of its models fill each tier. The same page exists for ${others.join(', ')}.`,
    ...section('The guidance', entry.instructions),
    ...section('Skills', entry.skills),
    ...section('Role cards', [
      `Each role has a card in [\`${ROLES_DIR}/\`](../roles/), in words that hold in every tool. Read the card for your work before you start.`,
      ['| Role | What it does |', '|---|---|', ...cards.map(card => `| [${card.title}](../roles/${card.role}.md) | ${card.summary} |`)].join('\n'),
    ]),
    ...section('Helper agents', entry.helpers),
    ...section('Model tiers', [
      ['| Tier | For | Model | Effort | How to set it |', '|---|---|---|---|---|', ...TIERS.map((name) => {
        const { model, id, effort, set } = entry.tiers[name]
        return `| ${name} | ${tools.tiers[name]} | ${model} (\`${id}\`) | ${effort} | ${set} |`
      })].join('\n'),
      ...entry.tierNotes,
    ]),
    ...section('What stays forbidden', [[entry.bypass, ...tools.forbidden].map(item => `- ${item}`).join('\n')]),
    ...section('Permissions', [
      `The loop needs only these commands: ${code(tools.allow)}. Allow each of them, never a whole program such as every \`git\` or \`gh\` command.`,
      `Deny these patterns, where \`*\` stands for any text: ${code(tools.deny)}. Make these ask a person, so that no allow rule passes them and a run with no person refuses them: ${code(tools.ask)}.`,
      ...entry.permissions,
    ]),
    ...section('From a task to a merged pull request', [tools.loop.map((step, index) => `${String(index + 1)}. ${step}`).join('\n')]),
    ...section('Running with no person', entry.headless),
    ...section('Sources', [entry.sources.map(item => 'url' in item ? `- [${item.title}](${item.url})` : `- [${item.title}](../../${item.path})`).join('\n')]),
  ]
  return `${blocks.join('\n\n')}\n`
}

/**
 * Render every page from a repository's sources.
 * @param sources - what the repository holds.
 * @returns the pages by file name, or none with the problems.
 */
export function renderAgentPages(sources: AgentSources): { readonly pages: ReadonlyMap<string, string>; readonly errors: readonly string[] } {
  if (sources.tools === undefined) return { pages: new Map(), errors: [`${TOOLS_FILE} does not exist`] }
  const parsed = parseTools(sources.tools)
  if (parsed.tools === undefined) return { pages: new Map(), errors: parsed.errors }
  const tools = parsed.tools
  const forbidden = forbiddenNames(tools)
  const read = ROLES.map(role => parseCard(role, sources.cards[role], forbidden))
  const errors = read.flatMap(result => result.errors)
  const cards = read.flatMap(result => result.card === undefined ? [] : [result.card])
  if (errors.length > 0) return { pages: new Map(), errors }
  return { pages: new Map(tools.tools.map(entry => [`${entry.id}.md`, renderPage(tools, entry, cards)])), errors: [] }
}

/**
 * Check a repository's pages against what its sources render (`--check`).
 * @param sources - what the repository holds.
 * @returns the problems, each naming its file; empty when every page matches.
 */
export function agentPagesErrors(sources: AgentSources): string[] {
  const rendered = renderAgentPages(sources)
  if (rendered.errors.length > 0) return [...rendered.errors]
  const run = `run node_modules/.bin/tsx ${AGENT_PAGES_TOOL}`
  const errors: string[] = []
  for (const [name, text] of rendered.pages) {
    const committed = sources.pages.get(name)
    if (committed === undefined) errors.push(`${TOOLS_DIR}/${name} is missing; ${run}`)
    else if (committed !== text) errors.push(`${TOOLS_DIR}/${name} differs from what ${TOOLS_FILE} and the role cards render; ${run}`)
  }
  for (const name of sources.pages.keys()) {
    if (!rendered.pages.has(name)) errors.push(`${TOOLS_DIR}/${name} is not a page of a tool in ${TOOLS_FILE}; remove it or add the tool`)
  }
  return errors
}

/**
 * Read the sources and pages of a repository.
 * @param root - the repository root.
 * @returns what {@link agentPagesErrors} reads.
 */
export function readAgentSources(root: string): AgentSources {
  const read = (path: string): string | undefined => existsSync(join(root, path)) ? readFileSync(join(root, path), 'utf8') : undefined
  const dir = join(root, TOOLS_DIR)
  const names = existsSync(dir) ? readdirSync(dir).filter(name => name.endsWith('.md')).sort() : []
  return {
    tools: read(TOOLS_FILE),
    cards: { worker: read(`${ROLES_DIR}/worker.md`), reviewer: read(`${ROLES_DIR}/reviewer.md`), planner: read(`${ROLES_DIR}/planner.md`), steward: read(`${ROLES_DIR}/steward.md`) },
    pages: new Map(names.map(name => [name, readFileSync(join(dir, name), 'utf8')])),
  }
}

/**
 * Write a repository's pages from its sources. Sources that break rule 1 or 2 write nothing.
 * @param root - the repository root.
 * @returns the pages written and the problems.
 */
export function writeAgentPages(root: string): { readonly written: readonly string[]; readonly errors: readonly string[] } {
  const sources = readAgentSources(root)
  const rendered = renderAgentPages(sources)
  if (rendered.errors.length > 0) return { written: [], errors: rendered.errors }
  const written = [...rendered.pages].filter(([name, text]) => sources.pages.get(name) !== text).map(([name, text]) => {
    writeFileSync(join(root, TOOLS_DIR, name), text)
    return `${TOOLS_DIR}/${name}`
  })
  return { written, errors: [] }
}

/* v8 ignore start -- the entry-point guard runs only when the module is the command */
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2)
  if (args.length > 1 || (args.length === 1 && args[0] !== '--check')) {
    console.error(`usage: tsx ${AGENT_PAGES_TOOL} [--check]`)
    process.exitCode = 2
  }
  else if (args[0] === '--check') {
    const errors = agentPagesErrors(readAgentSources(REPOSITORY_ROOT))
    for (const error of errors) console.error(`${AGENT_PAGES_GATE_ID}: ${error}`)
    if (errors.length === 0) console.log(`${AGENT_PAGES_GATE_ID}: every tool page matches ${TOOLS_FILE} and the role cards`)
    process.exitCode = errors.length === 0 ? 0 : 1
  }
  else {
    const result = writeAgentPages(REPOSITORY_ROOT)
    for (const error of result.errors) console.error(`${AGENT_PAGES_GATE_ID}: ${error}`)
    for (const path of result.written) console.log(`${AGENT_PAGES_GATE_ID}: wrote ${path}`)
    if (result.errors.length === 0 && result.written.length === 0) console.log(`${AGENT_PAGES_GATE_ID}: every tool page already matches`)
    process.exitCode = result.errors.length === 0 ? 0 : 1
  }
}
/* v8 ignore stop */
