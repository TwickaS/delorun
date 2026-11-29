import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { REPO } from '../gates/support.ts'

const TEMPLATE_PATH = '.github/pull_request_template.md'
const SKILL_PATH = '.agents/skills/dsh-pr-description/SKILL.md'

const template = readFileSync(join(REPO, TEMPLATE_PATH), 'utf8')
const skill = readFileSync(join(REPO, SKILL_PATH), 'utf8')
const skillProse = skill.replace(/```[\s\S]*?```/gu, '')

const LABELLED_LINES = [
  '- **Model and tool:** ',
  '- **What the agent did:** ',
  '- **What a person decided or checked:** ',
]

const RESPONSIBILITY = 'The person who opens the pull request is responsible for it, whether or not an AI agent wrote it. A pull request written with an agent gets the same checks and review as any other.'

describe('the pull request template', () => {
  it('points to the dsh-pr-description skill and has the six sections in order, with no subsections', () => {
    expect(template.startsWith(`<!-- Fill in this description following ${SKILL_PATH}. -->\n`)).toBe(true)
    expect(template.match(/^## .+$/gmu)).toEqual(['## Problem', '## Change', '## Scope', '## Verification', '## Checklist', '## AI usage'])
    expect(template).not.toMatch(/^### /mu)
  })

  it('prompts for an issue reference, and holds one Proof block', () => {
    expect(template).toMatch(/^## Problem\n\n<!-- [^\n]*Fixes #N[^\n]* -->$/mu)
    expect(template).toMatch(/- <!-- [^\n]+ -->\n\n {2}<details>\n {2}<summary>Proof<\/summary>/u)
    expect(template.match(/<details>/gu)).toHaveLength(1)
    expect(template.match(/<\/details>/gu)).toHaveLength(1)
  })

  it('agrees with the skill on the section names and the language', () => {
    expect([...skill.matchAll(/^### (Problem|Change|Scope|Verification|Checklist)$/gmu)].map(([, heading]) => heading)).toEqual([
      'Problem', 'Change', 'Scope', 'Verification', 'Checklist',
    ])
    expect(skill).toContain('`## Problem`, `## Change`, `## Scope`, `## Verification`, `## Checklist` and `## AI usage`')
    expect(skillProse).toMatch(/Write the description in English, in British English/u)
    expect(skill).not.toMatch(/^### (Motivation|Changes|Testing)$/mu)
    expect(skill).not.toMatch(/Chinese unless/u)
    expect(skillProse).toMatch(/^## AI usage$/mu)
  })

  it('has the same AI usage lines and responsibility statement in the template and in the skill\'s section format', () => {
    const sectionFormat = /^## AI usage\n[\s\S]*?```markdown\n([\s\S]*?)```/mu.exec(skill)?.[1]
    expect(sectionFormat).toBeDefined()
    for (const [label, markdown] of [['template', template.slice(template.indexOf('## AI usage'))], ['skill section format', sectionFormat ?? '']] as const) {
      expect(markdown, label).toMatch(/^## AI usage$/mu)
      const positions = LABELLED_LINES.map(line => markdown.indexOf(line))
      expect(positions.every(position => position >= 0), label).toBe(true)
      expect(positions, label).toEqual([...positions].sort((a, b) => a - b))
      expect(markdown, label).toContain(RESPONSIBILITY)
    }
  })

  it('carries none of the retired headings, declaration blocks or markup', () => {
    for (const [label, text] of [['template', template], ['skill', skill]] as const) {
      expect(text, label).not.toMatch(/^## AI Usage$/mu)
      expect(text, label).not.toMatch(/^## Agent$/mu)
      expect(text, label).not.toMatch(/^## Human and Agent Roles$/mu)
      expect(text, label).not.toMatch(/ai-declaration|AI-DECLARATION|AI declaration/u)
      expect(text, label).not.toMatch(/阶段|AI 参与度/u)
      expect(text, label).not.toMatch(/<ins>/u)
    }
  })
})
