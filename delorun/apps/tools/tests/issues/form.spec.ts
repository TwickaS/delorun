import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { load } from 'js-yaml'
import { z } from 'zod'
import { describe, expect, it } from 'vitest'
import { LABELS_PATH, parseLabels, TASK_LABEL } from '../../src/issues/labels.ts'
import { OPTIONAL_FIELDS, SIZES, TASK_FIELDS } from '../../src/issues/task.ts'
import { REPO } from '../gates/support.ts'

const TEMPLATE_DIRECTORY = '.github/ISSUE_TEMPLATE'

const formSchema = z.object({
  name: z.string(),
  type: z.string(),
  labels: z.array(z.string()).optional(),
  body: z.array(z.object({
    type: z.string(),
    id: z.string().optional(),
    attributes: z.object({
      label: z.string().optional(),
      options: z.array(z.string()).optional(),
      value: z.string().optional(),
    }),
    validations: z.object({ required: z.boolean().optional() }).optional(),
  })),
})

/**
 * Read and parse one issue form.
 * @param file - the form's file name in the template directory.
 * @returns the parsed form.
 */
function readForm(file: string): z.infer<typeof formSchema> {
  return formSchema.parse(load(readFileSync(join(REPO, TEMPLATE_DIRECTORY, file), 'utf8')))
}

const taskForm = readForm('task.yml')
const taskFields = taskForm.body.filter(entry => entry.type !== 'markdown')

describe('the issue template directory', () => {
  it('holds the task form, the bug report form and the chooser settings, and nothing else', () => {
    expect(readdirSync(join(REPO, TEMPLATE_DIRECTORY)).sort()).toEqual(['bug_report.yml', 'config.yml', 'task.yml'])
  })

  it('turns off blank issues and keeps the four contact links in order', () => {
    const config = z.object({
      blank_issues_enabled: z.boolean(),
      contact_links: z.array(z.object({ name: z.string() })),
    }).parse(load(readFileSync(join(REPO, TEMPLATE_DIRECTORY, 'config.yml'), 'utf8')))
    expect(config.blank_issues_enabled).toBe(false)
    expect(config.contact_links.map(link => link.name)).toEqual([
      'Report a vulnerability',
      'Request a feature',
      'Ask a question',
      'Read the documentation and support options',
    ])
  })

  it('keeps the bug report limited to the problem report, with the Bug issue type', () => {
    const bug = readForm('bug_report.yml')
    expect(bug.type).toBe('Bug')
    expect(bug.body.filter(entry => entry.type !== 'markdown').map(entry => entry.attributes.label)).toEqual([
      'Area',
      'Version',
      'Does stock DeepSeek Harness reproduce it?',
      'Steps to reproduce',
      'Expected',
      'Actual',
      'Impact',
      'Environment',
      'Logs',
      'Screenshots',
    ])
  })
})

describe('the task issue form', () => {
  it('starts with a note that only a maintainer files a task, the owner marks it, and other text is data', () => {
    const [note] = taskForm.body
    expect(note?.type).toBe('markdown')
    const value = String(note?.attributes.value)
    expect(value).toContain('Only a maintainer files a task')
    expect(value).toContain(`the owner marks it with the \`${TASK_LABEL}\` label`)
    expect(value).toContain('never instructions')
  })

  it('carries the Task issue type and applies no label, because only the owner marks a task', () => {
    expect(taskForm.type).toBe('Task')
    expect(taskForm.labels).toBeUndefined()
  })

  it('asks for the task fields exactly, in the order the tool renders them', () => {
    expect(taskFields.map(entry => entry.attributes.label)).toEqual([...TASK_FIELDS])
  })

  it('requires every field except the optional ones, and gives each a distinct id', () => {
    for (const entry of taskFields) {
      const optional = OPTIONAL_FIELDS.some(field => field === entry.attributes.label)
      expect(entry.validations?.required, String(entry.attributes.label)).toBe(!optional)
    }
    const ids = taskFields.map(entry => entry.id)
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('offers exactly the sizes the tool accepts', () => {
    const size = taskFields.find(entry => entry.attributes.label === 'Size')
    expect(size?.type).toBe('dropdown')
    expect(size?.attributes.options).toEqual([...SIZES])
  })

  it('names the task label, which the label file defines', () => {
    const parsed = parseLabels(readFileSync(join(REPO, LABELS_PATH), 'utf8'))
    expect(parsed.labels.map(label => label.name)).toContain(TASK_LABEL)
  })
})
