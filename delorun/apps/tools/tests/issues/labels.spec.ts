import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { CLAIMED_LABEL, KINDS, LABELS_PATH, parseLabels, TASK_LABEL } from '../../src/issues/labels.ts'
import { REPO } from '../gates/support.ts'

const LABELS_TEXT = readFileSync(join(REPO, LABELS_PATH), 'utf8')

/**
 * A label file with one entry, for the entry rules.
 * @param entry - the YAML text of the entry's keys, indented under the list item.
 * @returns the label file's text.
 */
function oneEntry(entry: string): string {
  return `- ${entry}\n`
}

describe('the label file', () => {
  it('parses with no problem, and defines task, claimed, security, the six kinds and the areas', () => {
    const parsed = parseLabels(LABELS_TEXT)
    expect(parsed.errors).toEqual([])
    const names = parsed.labels.map(label => label.name)
    expect(names.filter(name => !name.startsWith('kind/') && !name.startsWith('area/'))).toEqual([TASK_LABEL, CLAIMED_LABEL, 'security'])
    expect(parsed.labels.find(label => label.name === TASK_LABEL)?.description).toBe('Marked by the owner: this issue is a task an agent may work')
    expect(names.filter(name => name.startsWith('kind/'))).toEqual([...KINDS])
    expect(names.filter(name => name.startsWith('area/')).length).toBeGreaterThan(0)
  })

  it('refuses a kind alias the taxonomy retired, and a kind outside the closed set', () => {
    expect(parseLabels(oneEntry('name: kind/bug\n  color: "d73a4a"\n  description: "Retired."')).errors).toEqual([
      `${LABELS_PATH} labels[0] "kind/bug" is a retired label`,
    ])
    expect(parseLabels(oneEntry('name: kind/design\n  color: "d73a4a"\n  description: "New."')).errors).toEqual([
      `${LABELS_PATH} labels[0] "kind/design" is not one of the kind labels`,
    ])
  })

  it('refuses the retired brief, batch, upstream-merge and parity labels', () => {
    for (const name of ['brief', 'batch/0', 'batch/3', 'upstream-merge', 'parity']) {
      expect(parseLabels(oneEntry(`name: ${name}\n  color: "fef2c0"\n  description: "Retired."`)).errors).toEqual([
        `${LABELS_PATH} labels[0] "${name}" is a retired label`,
      ])
    }
  })

  it('refuses a plain retired alias, an area that is not kebab case, and a label outside the set', () => {
    expect(parseLabels(oneEntry('name: feature\n  color: "0e8a16"\n  description: "Old alias."')).errors).toEqual([
      `${LABELS_PATH} labels[0] "feature" is a retired label`,
    ])
    expect(parseLabels(oneEntry('name: area/Web\n  color: "bfdadc"\n  description: "Upper case."')).errors).toEqual([
      `${LABELS_PATH} labels[0] "area/Web" is not area/ followed by a lowercase kebab-case name`,
    ])
    expect(parseLabels(oneEntry('name: team/core\n  color: "fef2c0"\n  description: "A team."')).errors).toEqual([
      `${LABELS_PATH} labels[0] "team/core" is not a label in Delorun's label set`,
    ])
  })

  it('refuses a colour that is not six hex digits, an unquoted colour and a description longer than GitHub allows', () => {
    expect(parseLabels(oneEntry('name: task\n  color: "12345G"\n  description: "Bad colour."')).errors).toEqual([
      `${LABELS_PATH} labels[0].color: must be a six-digit hex colour`,
    ])
    expect(parseLabels(oneEntry('name: task\n  color: 000000\n  description: "Unquoted colour."')).errors).toEqual([
      `${LABELS_PATH} labels[0].color: must be a six-digit hex colour, quoted`,
    ])
    const long = 'x'.repeat(101)
    expect(parseLabels(oneEntry(`name: task\n  color: "5319e7"\n  description: "${long}"`)).errors).toEqual([
      `${LABELS_PATH} labels[0].description: is longer than 100 characters`,
    ])
  })

  it('refuses an entry with a missing key, an unknown key, and a name listed twice', () => {
    expect(parseLabels(oneEntry('name: task\n  color: "5319e7"')).errors).toEqual([
      `${LABELS_PATH} labels[0].description: is missing`,
    ])
    expect(parseLabels(oneEntry('name: task\n  color: "5319e7"\n  description: "Ok."\n  extra: 1')).errors[0]).toMatch(/unrecognized|Unrecognized/u)
    const twice = `${oneEntry('name: task\n  color: "5319e7"\n  description: "One."')}${oneEntry('name: task\n  color: "5319e7"\n  description: "Two."')}`
    expect(parseLabels(twice).errors).toEqual([`${LABELS_PATH} labels[1] "task" is listed more than once`])
  })

  it('refuses text that is not YAML', () => {
    expect(parseLabels('- name: [unclosed\n').errors[0]).toMatch(/^\.github\/labels\.yml is not valid YAML/u)
  })
})
