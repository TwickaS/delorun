import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, normalize } from 'node:path'
import { describe, expect, it } from 'vitest'
import { GATES } from '../src/checks/gates/index.ts'
import {
  AGENT_PAGES_GATE_ID,
  AGENT_PAGES_TOOL,
  agentPagesErrors,
  CARD_WORD_LIMIT,
  forbiddenNames,
  parseCard,
  parseTools,
  readAgentSources,
  renderAgentPages,
  REPOSITORY_ROOT,
  ROLES,
  ROLES_DIR,
  TOOLS_DIR,
  TOOLS_FILE,
  writeAgentPages,
  type AgentSources,
  type ToolsFile,
} from '../src/agent-pages.ts'

/** The repository's own sources and pages, as committed in this tree. */
const real = readAgentSources(REPOSITORY_ROOT)

/**
 * The real sources with `tools.json` changed.
 * @param change - edits the parsed file in place.
 * @returns the sources, with the committed pages left as they are.
 */
function withTools(change: (tools: ToolsFile) => void): AgentSources {
  const tools = parseTools(real.tools ?? '').tools
  if (tools === undefined) throw new Error(`${TOOLS_FILE} does not parse`)
  change(tools)
  return { ...real, tools: JSON.stringify(tools) }
}

describe('the committed agent pages', () => {
  it('match what tools.json and the role cards render', () => {
    expect(agentPagesErrors(real)).toEqual([])
    expect([...real.pages.keys()].sort()).toEqual(['claude-code.md', 'codex.md', 'delorun.md', 'opencode.md'])
  })

  it('each say what stays forbidden: the shared list and the tool\'s own bypass line', () => {
    const tools = parseTools(real.tools ?? '').tools as ToolsFile
    for (const entry of tools.tools) {
      const page = real.pages.get(`${entry.id}.md`) ?? ''
      for (const item of [entry.bypass, ...tools.forbidden]) expect(page, entry.id).toContain(`- ${item}`)
    }
  })

  it('deny every forbidden push and commit form, and leave the lease push to ask a person', () => {
    const tools = parseTools(real.tools ?? '').tools as ToolsFile
    // Whole-command glob matching as the tools document it: `*` is any text, and a pattern ending in ` *` also matches the bare command.
    const matches = (pattern: string, command: string): boolean => {
      const glob = (text: string): string => text.split('*').map(part => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')
      return new RegExp(`^${glob(pattern)}$`).test(command) || (pattern.endsWith(' *') && new RegExp(`^${glob(pattern.slice(0, -2))}$`).test(command))
    }
    const denied = (command: string): boolean => tools.deny.some(pattern => matches(pattern, command))
    for (const command of ['git commit -n -m fix', 'git commit -s -n -m fix', 'git commit --no-verify -m fix', 'git push --no-verify origin docs/x', 'git push origin docs/x --force', 'git push --force origin docs/x', 'git push -f origin docs/x', 'git push origin docs/x -f', 'git push origin +docs/x', 'git push origin :docs/x', 'git push origin main', 'git push origin main --tags', 'git push origin HEAD:main', 'git push --delete origin docs/x', 'git push origin --delete docs/x', 'git push -d origin docs/x', 'git push origin -d docs/x', 'git push -u origin main', 'git push --tags origin main --dry-run', 'gh pr merge 154']) {
      expect(denied(command), command).toBe(true)
    }
    const lease = 'git push --force-with-lease=docs/x:0123abcd origin docs/x'
    for (const command of [lease, 'git push origin docs/x', 'git push origin main-green', 'git commit -s -m fix']) expect(denied(command), command).toBe(false)
    expect(tools.ask.some(pattern => matches(pattern, lease))).toBe(true)
  })

  it('link only to files and folders that exist', () => {
    for (const [name, text] of real.pages) {
      const targets = [...text.matchAll(/\]\(([^)]+)\)/g)].map(match => match[1] ?? '').filter(target => !target.startsWith('https://'))
      expect(targets.length, name).toBeGreaterThan(0)
      for (const target of targets) expect(existsSync(normalize(join(REPOSITORY_ROOT, TOOLS_DIR, target))), `${name} links to ${target}`).toBe(true)
    }
  })

  it('keep each role card within its word limit and free of tool and model names', () => {
    const tools = parseTools(real.tools ?? '').tools
    expect(tools).toBeDefined()
    const forbidden = forbiddenNames(tools as ToolsFile)
    expect(forbidden).toEqual(expect.arrayContaining(['Claude Code', 'Codex', 'OpenCode', 'Delorun', 'gpt-6.2-astra']))
    for (const role of ROLES) expect(parseCard(role, real.cards[role], forbidden).errors, role).toEqual([])
  })

  it('are checked by gates:agent-pages, which reruns when a source, a page or the tool changes', () => {
    const gate = GATES.find(check => check.id === AGENT_PAGES_GATE_ID)
    expect(gate?.command.slice(1)).toEqual([AGENT_PAGES_TOOL, '--check'])
    expect(gate?.inputs).toEqual([`${ROLES_DIR}/**`, `${TOOLS_DIR}/**`, AGENT_PAGES_TOOL])
  })
})

describe('agentPagesErrors', () => {
  it('names the page whose tier changed in tools.json without regenerating', () => {
    const errors = agentPagesErrors(withTools((tools) => {
      const codex = tools.tools.find(entry => entry.id === 'codex')
      if (codex !== undefined) codex.tiers.fast.effort = 'low'
    }))
    expect(errors).toEqual([`${TOOLS_DIR}/codex.md differs from what ${TOOLS_FILE} and the role cards render; run node_modules/.bin/tsx ${AGENT_PAGES_TOOL}`])
  })

  it('names every page when a role card summary changes, because each page lists the cards', () => {
    const worker = (real.cards.worker ?? '').replace('takes one task to one pull request', 'takes one task to one change')
    const errors = agentPagesErrors({ ...real, cards: { ...real.cards, worker } })
    expect(errors).toHaveLength(real.pages.size)
  })

  it('names a missing page and a page no tool renders', () => {
    const pages = new Map(real.pages)
    pages.delete('opencode.md')
    pages.set('old-tool.md', '# Old\n')
    expect(agentPagesErrors({ ...real, pages })).toEqual([
      `${TOOLS_DIR}/opencode.md is missing; run node_modules/.bin/tsx ${AGENT_PAGES_TOOL}`,
      `${TOOLS_DIR}/old-tool.md is not a page of a tool in ${TOOLS_FILE}; remove it or add the tool`,
    ])
  })

  it('refuses a tools.json that is not JSON, misses a tier or repeats a tool id', () => {
    expect(agentPagesErrors({ ...real, tools: '{' })[0]).toMatch(new RegExp(`^${TOOLS_FILE} is not JSON`))
    expect(agentPagesErrors({ ...real, tools: undefined })).toEqual([`${TOOLS_FILE} does not exist`])
    const missingTier = withTools((tools) => {
      const first = tools.tools[0]
      if (first !== undefined) Reflect.deleteProperty(first.tiers, 'fast')
    })
    expect(agentPagesErrors(missingTier)).toEqual([expect.stringMatching(new RegExp(`^${TOOLS_FILE}: tools\\.0\\.tiers\\.fast `))])
    const repeated = withTools((tools) => {
      const first = tools.tools[0]
      if (first !== undefined) tools.tools.push(first)
    })
    expect(agentPagesErrors(repeated)).toEqual([`${TOOLS_FILE}: the tool id claude-code repeats`])
  })

  it('refuses a table cell that would break the tier table', () => {
    const errors = agentPagesErrors(withTools((tools) => {
      const first = tools.tools[0]
      if (first !== undefined) first.tiers.strong.set = 'a | b'
    }))
    expect(errors).toEqual([expect.stringContaining('tools.0.tiers.strong.set holds a `|`')])
  })
})

describe('forbiddenNames', () => {
  it('never holds an empty name, which every card would contain', () => {
    const tools = parseTools(real.tools ?? '').tools as ToolsFile
    const first = tools.tools[0]
    if (first !== undefined) first.tiers.fast.id = 'provider/'
    expect(forbiddenNames(tools)).not.toContain('')
    expect(parseCard('worker', real.cards.worker, forbiddenNames(tools)).errors).toEqual([])
  })

  it('comes from a tools.json whose ids cannot end in a slash', () => {
    const errors = agentPagesErrors(withTools((tools) => {
      const first = tools.tools[0]
      if (first !== undefined) first.tiers.fast.id = 'provider/'
    }))
    expect(errors).toEqual([`${TOOLS_FILE}: tools.0.tiers.fast.id is not a model id or a provider/model id`])
  })
})

describe('parseCard', () => {
  const card = '# Worker\n\nThe worker takes one task to one pull request.\n\n**Never:** merges.\n'

  it('reads the title and the summary paragraph', () => {
    expect(parseCard('worker', card, [])).toEqual({ card: { role: 'worker', title: 'Worker', summary: 'The worker takes one task to one pull request.' }, errors: [] })
  })

  it('refuses a card over the word limit, counting words as wc -w does', () => {
    const long = `${card}${'word '.repeat(CARD_WORD_LIMIT)}\n`
    expect(parseCard('worker', long, []).errors).toEqual([`${ROLES_DIR}/worker.md holds ${String(CARD_WORD_LIMIT + 13)} words; a role card holds at most ${String(CARD_WORD_LIMIT)}`])
  })

  it('refuses a card that names a tool or a model, case-sensitively', () => {
    const named = `${card}Run it in Codex on gpt-6.2-sol. Paths under codex/ are fine.\n`
    expect(parseCard('worker', named, ['Codex', 'gpt-6.2-sol']).errors).toEqual([
      `${ROLES_DIR}/worker.md names Codex; a role card names no tool and no model (model names live only in ${TOOLS_FILE})`,
      `${ROLES_DIR}/worker.md names gpt-6.2-sol; a role card names no tool and no model (model names live only in ${TOOLS_FILE})`,
    ])
  })

  it('refuses a summary with a `|`, which would split its cell in the role table', () => {
    const piped = card.replace('one task to one pull request', 'one task | one pull request')
    expect(parseCard('worker', piped, []).errors).toEqual([`${ROLES_DIR}/worker.md: the summary holds a \`|\`, which would split its cell in the pages' role table`])
  })

  it('refuses a missing card and one without a title and summary', () => {
    expect(parseCard('planner', undefined, []).errors).toEqual([`${ROLES_DIR}/planner.md does not exist`])
    expect(parseCard('planner', 'Plans things.\n', []).errors).toEqual([`${ROLES_DIR}/planner.md does not open with a "# " title line and a one-line summary paragraph`])
  })
})

describe('writeAgentPages', () => {
  it('writes the pages a check then accepts, and writes nothing from a broken card', () => {
    const root = mkdtempSync(join(tmpdir(), 'agent-pages-'))
    try {
      for (const role of ROLES) {
        mkdirSync(join(root, ROLES_DIR), { recursive: true })
        writeFileSync(join(root, ROLES_DIR, `${role}.md`), real.cards[role] ?? '')
      }
      mkdirSync(dirname(join(root, TOOLS_FILE)), { recursive: true })
      writeFileSync(join(root, TOOLS_FILE), real.tools ?? '')
      expect(writeAgentPages(root)).toEqual({ written: [...renderAgentPages(real).pages.keys()].map(name => `${TOOLS_DIR}/${name}`), errors: [] })
      expect(agentPagesErrors(readAgentSources(root))).toEqual([])
      expect(writeAgentPages(root).written).toEqual([])
      writeFileSync(join(root, ROLES_DIR, 'steward.md'), `${real.cards.steward ?? ''}Use Codex.\n`)
      expect(writeAgentPages(root)).toEqual({ written: [], errors: [expect.stringContaining('steward.md names Codex')] })
    }
    finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
