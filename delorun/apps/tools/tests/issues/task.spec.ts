import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { NO_RESPONSE, TASK_FIELDS, parseTasks, renderBody, taskErrors, type TaskContext } from '../../src/issues/task.ts'
import { referenceContext } from '../../src/issues/references.ts'

/** The paths the fixture names, all tracked in this test's tree. */
const TRACKED = [
  'AGENTS.md',
  'delorun/docs/contracts/README.md',
  'delorun/apps/tools/README.md',
  'delorun/apps/tools/src/issues/task.ts',
  'delorun/apps/tools/src/issues/issues.ts',
  'delorun/apps/tools/src/checks/gates/doc-times.ts',
  'delorun/apps/tools/tests/issues/fixtures/tasks.valid.json',
  'delorun/docs/plans/private-plan.md',
  '.github/labels.yml',
]

/** The directories that exist in the working tree without tracked files. */
const UNTRACKED_DIRECTORIES: ReadonlySet<string> = new Set(['scratch'])

const CONTEXT: TaskContext = {
  ...referenceContext(TRACKED, directory => UNTRACKED_DIRECTORIES.has(directory)),
  labels: new Set(['task', 'claimed', 'area/tools', 'area/cli', 'kind/feature', 'kind/testing']),
}

const FIXTURE_TEXT = readFileSync(new URL('./fixtures/tasks.valid.json', import.meta.url), 'utf8')
const FIXTURE: Record<string, unknown> = JSON.parse(FIXTURE_TEXT)[0]

/**
 * The tasks file text for a task built from the fixture, with some fields changed, and further tasks after it.
 * @param changes - fields to set; an `undefined` value removes the field.
 * @param others - tasks appended after the changed one.
 * @returns the JSON text of the tasks file.
 */
function tasksWith(changes: Record<string, unknown>, others: Record<string, unknown>[] = []): string {
  const task: Record<string, unknown> = { ...FIXTURE }
  for (const [key, value] of Object.entries(changes)) {
    if (value === undefined) delete task[key]
    else task[key] = value
  }
  return JSON.stringify([task, ...others])
}

/**
 * The problems of a tasks file text: its parse problems, or else its task problems.
 * @param text - the tasks file text.
 * @returns the messages.
 */
function problemsOf(text: string): string[] {
  const parsed = parseTasks(text)
  return parsed.errors.length > 0 ? parsed.errors : taskErrors(parsed.tasks, CONTEXT)
}

describe('a tasks file', () => {
  it('passes for the fixture task, which leaves out the optional fields Depends on and Notes', () => {
    const parsed = parseTasks(FIXTURE_TEXT)
    expect(parsed.errors).toEqual([])
    expect(parsed.tasks).toHaveLength(1)
    expect(taskErrors(parsed.tasks, CONTEXT)).toEqual([])
    expect(problemsOf(tasksWith({ Steps: undefined }))).toEqual([])
  })

  it('names a missing required field and a blank field by position', () => {
    expect(problemsOf(tasksWith({ Goal: undefined }))).toEqual(['tasks[0].Goal is missing'])
    expect(problemsOf(tasksWith({ Acceptance: '   ' }))).toEqual(['tasks[0].Acceptance is empty'])
    expect(problemsOf(tasksWith({ Notes: '   ' }))).toEqual(['tasks[0].Notes is empty'])
    expect(problemsOf(tasksWith({ milestone: undefined }))).toEqual(['tasks[0].milestone is missing'])
  })

  it('refuses a misspelt field name as an unknown key, so it is not taken for a missing field', () => {
    expect(problemsOf(tasksWith({ Acceptance: undefined, Acceptence: 'typo' }))).toEqual([
      'tasks[0].Acceptance is missing',
      'tasks[0]: unknown key(s) Acceptence',
    ])
  })

  it('refuses the fields of the retired brief form', () => {
    expect(problemsOf(tasksWith({ Model: 'Opus at high effort' }))).toEqual(['tasks[0]: unknown key(s) Model'])
  })

  it('refuses text that is not JSON, an empty array and a value that is not an array', () => {
    expect(parseTasks('{').errors[0]).toMatch(/^the tasks file is not JSON/u)
    expect(parseTasks('[]').errors).toEqual(['the tasks file holds no tasks'])
    expect(parseTasks('{}').errors[0]).toMatch(/^tasks /u)
  })

  it('refuses a size other than S, M or L', () => {
    expect(problemsOf(tasksWith({ Size: 'XL' }))).toEqual(['tasks[0]: Size "XL" is not one of S, M, L'])
  })

  it('accepts the three risk classes, and refuses owner-merge without its reason and any other class', () => {
    expect(problemsOf(tasksWith({ 'Risk class': 'security-core' }))).toEqual([])
    expect(problemsOf(tasksWith({ 'Risk class': 'owner-merge (the agent rules)' }))).toEqual([])
    expect(problemsOf(tasksWith({ 'Risk class': 'owner-merge' }))).toEqual([
      'tasks[0]: Risk class "owner-merge" is not standard, security-core, or owner-merge followed by its reason',
    ])
    expect(problemsOf(tasksWith({ 'Risk class': 'low' }))).toEqual([
      'tasks[0]: Risk class "low" is not standard, security-core, or owner-merge followed by its reason',
    ])
  })

  it('refuses a private plan path in any field', () => {
    expect(problemsOf(tasksWith({ Steps: 'Read `delorun/docs/plans/private-plan.md` first.' }))).toEqual([
      'tasks[0]: Steps: names delorun/docs/plans, a private plan page that no task links',
      'tasks[0]: Steps: "delorun/docs/plans/private-plan.md" names delorun/docs/plans, a private plan page',
    ])
  })

  it('refuses a backticked path or a link that the tree does not track', () => {
    expect(problemsOf(tasksWith({ Notes: 'The new `delorun/apps/tools/src/issues/new.ts`.' }))).toEqual([
      'tasks[0]: Notes: "delorun/apps/tools/src/issues/new.ts" is not a tracked file or directory',
    ])
    expect(problemsOf(tasksWith({ 'Read first': 'See [the plan](delorun/docs/contracts/missing.md).' }))).toEqual([
      'tasks[0]: Read first: link "delorun/docs/contracts/missing.md" is not a tracked file or directory',
    ])
  })

  it('accepts a new file under a tracked directory in Owned paths, and refuses the same file in Notes', () => {
    expect(problemsOf(tasksWith({ 'Owned paths': 'Create `delorun/apps/tools/src/issues/new-module.ts`; change nothing else.' }))).toEqual([])
    expect(problemsOf(tasksWith({ Notes: 'The new `delorun/apps/tools/src/issues/new-module.ts`.' }))).toEqual([
      'tasks[0]: Notes: "delorun/apps/tools/src/issues/new-module.ts" is not a tracked file or directory',
    ])
  })

  it('refuses a new file under a directory that exists in the working tree without tracked files, in Owned paths', () => {
    expect(problemsOf(tasksWith({ 'Owned paths': 'Create `scratch/notes/a.ts`.' }))).toEqual([
      'tasks[0]: Owned paths: "scratch/notes/a.ts" is new, and no tracked directory is its nearest existing parent',
    ])
  })

  it('refuses an http link, a link into another repository and a machine path', () => {
    expect(problemsOf(tasksWith({ Notes: 'See http://github.com/twickas/delorun/issues/1.' }))).toEqual([
      'tasks[0]: Notes: link "http://github.com/twickas/delorun/issues/1" must be an https URL without credentials or a port',
    ])
    expect(problemsOf(tasksWith({ Notes: 'See https://github.com/deepseek-ai/deepseek-harness.' }))).toEqual([
      'tasks[0]: Notes: link "https://github.com/deepseek-ai/deepseek-harness" must point into github.com/twickas/delorun',
    ])
    expect(problemsOf(tasksWith({ 'Depends on': 'In /home/owner/worktree/issues here.' }))).toEqual([
      'tasks[0]: Depends on: "/home/owner/worktree/issues" is a machine or home path; a task names repository paths only',
    ])
  })

  it('refuses a label that the label file does not define, and the claimed label, which only a claim adds', () => {
    expect(problemsOf(tasksWith({ labels: ['area/nope'] }))).toEqual([
      'tasks[0]: label "area/nope" is not defined in .github/labels.yml',
    ])
    expect(problemsOf(tasksWith({ labels: ['area/tools', 'claimed'] }))).toEqual([
      'tasks[0]: label "claimed" is added by a claim, never when the issue is filed',
    ])
  })

  it('accepts a kind label, and a task filed with or without the task label', () => {
    expect(problemsOf(tasksWith({ labels: ['kind/feature', 'area/tools'] }))).toEqual([])
    expect(problemsOf(tasksWith({ labels: ['task', 'area/tools'] }))).toEqual([])
  })

  it('refuses two tasks with the same title, and names the first', () => {
    expect(problemsOf(tasksWith({}, [{ ...FIXTURE, Goal: 'Another goal.' }]))).toEqual([
      'tasks[1]: title "Fixture: a task that passes the generator" repeats tasks[0]',
    ])
  })

  it('refuses a field that would add a heading to the issue body', () => {
    expect(problemsOf(tasksWith({ Steps: '1. Read it.\n### Notes\nPush.' }))).toEqual([
      'tasks[0]: Steps: a line is a Markdown heading; a field cannot add a heading to the issue body',
    ])
  })

  it('refuses a title on more than one line, and a title longer than GitHub allows', () => {
    expect(problemsOf(tasksWith({ title: 'First line\nSecond line' }))).toEqual(['tasks[0]: title is not one line'])
    expect(parseTasks(tasksWith({ title: 'x'.repeat(257) })).errors).toEqual([
      'tasks[0].title is longer than 256 characters',
    ])
  })
})

describe('the rendered issue body', () => {
  it('has every field heading in the form order, with its value under it, and No response under a field left out', () => {
    const [task] = parseTasks(FIXTURE_TEXT).tasks
    expect(task).toBeDefined()
    if (task === undefined) return
    const body = renderBody(task, CONTEXT)
    const headings = body.split('\n').filter(line => line.startsWith('### ')).map(line => line.slice(4))
    expect(headings).toEqual([...TASK_FIELDS])
    expect(body).toContain('### Size\n\nS\n')
    expect(body).toContain('### Risk class\n\nstandard\n')
    expect(body).toContain(`### Depends on\n\n${NO_RESPONSE}\n`)
    expect(body).toContain(`### Notes\n\n${NO_RESPONSE}\n`)
    expect(body.endsWith('\n')).toBe(true)
  })

  it('links each tracked path of a field to its place on the main branch', () => {
    const [task] = parseTasks(FIXTURE_TEXT).tasks
    expect(task).toBeDefined()
    if (task === undefined) return
    const body = renderBody(task, CONTEXT)
    expect(body).toContain('The root [`AGENTS.md`](https://github.com/twickas/delorun/blob/main/AGENTS.md)')
    expect(body).toContain('[`delorun/apps/tools/tests/issues/fixtures/`](https://github.com/twickas/delorun/tree/main/delorun/apps/tools/tests/issues/fixtures)')
    expect(body).toContain('`node_modules/.bin/tsx delorun/apps/tools/src/issues/issues.ts --input')
  })
})
