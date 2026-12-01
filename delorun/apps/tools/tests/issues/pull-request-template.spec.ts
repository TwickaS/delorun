import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { REPO } from '../gates/support.ts'

const TEMPLATE_PATH = '.github/pull_request_template.md'
const SKILL_PATH = '.agents/skills/make-a-change/references/pull-request.md'

const template = readFileSync(join(REPO, TEMPLATE_PATH), 'utf8')
const receipt = template.slice(template.indexOf('## Receipt'))
const skill = readFileSync(join(REPO, SKILL_PATH), 'utf8')
const skillProse = skill.replace(/```[\s\S]*?```/gu, '')

const RESPONSIBILITY = 'The accountable person answers for the pull request, whether or not an AI agent wrote it. A pull request written with an agent gets the same checks and review as any other.'

describe('the pull request template', () => {
  it('points to the make-a-change skill\'s pull request guide and has the six sections in order, with no subsections', () => {
    expect(template.startsWith(`<!-- Fill in this description following ${SKILL_PATH}. -->\n`)).toBe(true)
    expect(template.match(/^## .+$/gmu)).toEqual(['## Problem', '## Change', '## Scope', '## Verification', '## Checklist', '## Receipt'])
    expect(template).not.toMatch(/^### /mu)
  })

  it('prompts for an issue reference, and holds one Proof block', () => {
    expect(template).toMatch(/^## Problem\n\n<!-- [^\n]*Refs #N[^\n]* -->$/mu)
    expect(template).toMatch(/- <!-- [^\n]+ -->\n\n {2}<details>\n {2}<summary>Proof<\/summary>/u)
    expect(template.match(/<details>/gu)).toHaveLength(1)
    expect(template.match(/<\/details>/gu)).toHaveLength(1)
  })

  it('asks for the sign-off and the Model line, and no longer for the ledger or upstream files', () => {
    expect(template).toContain('`Signed-off-by` line from `git commit -s`')
    expect(template).toContain('one `Model: <model> via <tool>` line, or `Model: none`')
    expect(template).not.toMatch(/upstream-patches\.json|ledger|generic fix to an upstream file/iu)
  })

  it('ends with a receipt that says it is encouraged, not a gate, and self-reported from another tool', () => {
    expect(receipt).toMatch(/^<!-- Encouraged, not a gate\. [^\n]*self-reported[^\n]* -->$/mu)
  })

  it('has one receipt row per role, with the model, effort and tool columns', () => {
    const rows = receipt.split('\n').filter(line => line.startsWith('|'))
    expect(rows[0]).toBe('| Role | Model | Effort | Tool |')
    expect(rows.slice(2).map(row => row.split('|')[1]?.trim())).toEqual(['Plan', 'Code', 'Tests', 'Review'])
  })

  it('names the accountable person and the task, and states who answers for the pull request', () => {
    expect(receipt).toContain('- **Accountable person:** ')
    expect(receipt).toContain('- **Task:** Fixes #N')
    expect(receipt).toContain(RESPONSIBILITY)
  })

  it('agrees with the skill on the six section names, ending with the Receipt', () => {
    expect([...skill.matchAll(/^### (Problem|Change|Scope|Verification|Checklist)$/gmu)].map(([, heading]) => heading)).toEqual([
      'Problem', 'Change', 'Scope', 'Verification', 'Checklist',
    ])
    expect(skill).toContain('`## Problem`, `## Change`, `## Scope`, `## Verification`, `## Checklist` and `## Receipt`')
    expect(skillProse).toMatch(/Write the description in English, in British English/u)
    expect(skillProse).toMatch(/^## Receipt$/mu)
    expect(skillProse).not.toMatch(/^## AI usage$/mu)
  })

  it('has the same receipt rows, lines and responsibility statement in the template and in the skill\'s format block', () => {
    const format = /^## Receipt\n[\s\S]*?```markdown\n([\s\S]*?)```/mu.exec(skill)?.[1]
    expect(format).toBeDefined()
    const table = (markdown: string) => markdown.split('\n').filter(line => line.startsWith('|'))
    const skillReceipt = format ?? ''
    expect(skillReceipt).toMatch(/^## Receipt$/mu)
    expect(table(skillReceipt)).toEqual(table(receipt))
    expect(skillReceipt).toContain('- **Accountable person:** ')
    expect(skillReceipt).toContain('- **Task:** Fixes #N')
    expect(skillReceipt).toContain(RESPONSIBILITY)
  })

  it('carries none of the retired headings, declaration blocks or markup', () => {
    for (const heading of ['## AI usage', '## AI Usage', '## Agent', '## Human and Agent Roles']) expect(template).not.toContain(`\n${heading}\n`)
    expect(template).not.toMatch(/ai-declaration|AI-DECLARATION|AI declaration/u)
    expect(template).not.toMatch(/阶段|AI 参与度/u)
    expect(template).not.toMatch(/<ins>/u)
    for (const heading of ['## AI Usage', '## Agent', '## Human and Agent Roles']) expect(skillProse).not.toContain(`\n${heading}\n`)
    expect(skill).not.toMatch(/ai-declaration|AI-DECLARATION|AI declaration|\*\*Model and tool:\*\*/u)
  })

  it('is what the contributing guide describes, in both languages: the Receipt, not an AI usage section', () => {
    for (const path of ['CONTRIBUTING.md', 'CONTRIBUTING.zh.md']) {
      const guide = readFileSync(join(REPO, path), 'utf8')
      expect(guide, path).toMatch(/Receipt/u)
      expect(guide, path).not.toMatch(/AI usage|AI Usage|AI 使用情况|Model used/u)
    }
  })
})
