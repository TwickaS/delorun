/**
 * The task: the fields of Delorun's task issue form, the rules a tasks file meets before an issue is created from it,
 * and the Markdown body a GitHub issue form submission would produce.
 *
 * A tasks file is a JSON array of objects. Each object holds the form's fields under their labels, and also a `title`,
 * the `labels` the issue carries and its `milestone`. The optional fields may be left out.
 *
 * @module @delorun/tools/issues/task
 */
import { z } from 'zod'
import { CLAIMED_LABEL, LABELS_PATH } from './labels.ts'
import { linkReferences, referenceErrors, type ReferenceContext } from './references.ts'

/** The fields of the task form, in the order that the issue body and the issue form present them. */
export const TASK_FIELDS = [
  'Goal',
  'Read first',
  'Owned paths',
  'Steps',
  'Acceptance',
  'Size',
  'Risk class',
  'Depends on',
  'Notes',
] as const

/** A task field's label, which is also its heading in the issue body. */
export type TaskField = (typeof TASK_FIELDS)[number]

/** The fields a task may leave out; the body shows `_No response_` under each, as GitHub does for an empty field. */
export const OPTIONAL_FIELDS = ['Steps', 'Depends on', 'Notes'] as const satisfies readonly TaskField[]

/** A field that every task fills in. */
type RequiredField = Exclude<TaskField, (typeof OPTIONAL_FIELDS)[number]>

const OPTIONAL_SET: ReadonlySet<TaskField> = new Set(OPTIONAL_FIELDS)

/** The field whose paths the task changes, so it may name files that the tree does not track yet. */
const OWNED_FIELD: TaskField = 'Owned paths'

/** The sizes the form offers. */
export const SIZES: readonly string[] = ['S', 'M', 'L']

/** What GitHub writes under the heading of an optional field left empty. */
export const NO_RESPONSE = '_No response_'

/** The longest issue title GitHub accepts, in characters. */
const MAX_TITLE_LENGTH = 256

const TITLE_RANGE_HINT = `is longer than ${String(MAX_TITLE_LENGTH)} characters`

/** A risk class: `standard`, `security-core`, or `owner-merge` followed by its reason. */
const RISK_CLASS = /^(?:standard|security-core|owner-merge\b[\s\S]*[A-Za-z][\s\S]*)$/u

const text = z.string({ error: issue => (issue.input === undefined ? 'is missing' : 'must be text') })
  .trim()
  .min(1, { error: 'is empty' })

const requiredShape = Object.fromEntries(TASK_FIELDS.filter(field => !OPTIONAL_SET.has(field)).map(field => [field, text])) as Record<RequiredField, typeof text>
const optionalShape = Object.fromEntries(OPTIONAL_FIELDS.map(field => [field, text.optional()])) as Record<(typeof OPTIONAL_FIELDS)[number], z.ZodOptional<typeof text>>

/**
 * One task as the tasks file holds it. Unknown keys are refused, so a misspelt field name is reported and is not
 * taken for a missing field.
 */
export const taskSchema = z.strictObject({
  ...requiredShape,
  ...optionalShape,
  title: text.max(MAX_TITLE_LENGTH, { error: TITLE_RANGE_HINT }),
  labels: z.array(text, { error: 'must be a list of label names' }).min(1, { error: 'lists no labels' }),
  milestone: text,
})

/** A task whose fields passed the parser. Text values have their surrounding whitespace removed. */
export type Task = z.infer<typeof taskSchema>

/** What a set of tasks is checked against: the tree's references and the defined labels. */
export interface TaskContext extends ReferenceContext {
  /** The label names that `.github/labels.yml` defines. */
  readonly labels: ReadonlySet<string>
}

/**
 * Parse the text of a tasks file.
 * @param json - the file's text: a JSON array of tasks.
 * @returns the parsed tasks, or none when any problem is found, and one message per problem.
 */
export function parseTasks(json: string): { tasks: Task[]; errors: string[] } {
  let value: unknown
  try {
    value = JSON.parse(json)
  } catch (error) {
    return { tasks: [], errors: [`the tasks file is not JSON: ${error instanceof Error ? error.message : String(error)}`] }
  }
  const parsed = z.array(taskSchema).safeParse(value)
  if (!parsed.success) return { tasks: [], errors: parsed.error.issues.map(describeIssue) }
  if (parsed.data.length === 0) return { tasks: [], errors: ['the tasks file holds no tasks'] }
  return { tasks: parsed.data, errors: [] }
}

/**
 * The message for one zod issue of the tasks file.
 * @param issue - the issue as zod reports it.
 * @returns the message, prefixed by the issue's position such as `tasks[0].Goal`.
 */
function describeIssue(issue: z.core.$ZodIssue): string {
  const location = issue.path.map(part => (typeof part === 'number' ? `[${String(part)}]` : `.${String(part)}`)).join('')
  if (issue.code === 'unrecognized_keys') return `tasks${location}: unknown key(s) ${issue.keys.join(', ')}`
  return `tasks${location} ${issue.message}`
}

/**
 * The problems with the label list of one task.
 * @param labels - the task's labels.
 * @param defined - the label names that `.github/labels.yml` defines.
 * @returns one message per problem; empty when the task carries only defined labels and not `claimed`.
 */
function labelProblems(labels: readonly string[], defined: ReadonlySet<string>): string[] {
  const problems: string[] = []
  for (const label of labels) {
    if (!defined.has(label)) problems.push(`label "${label}" is not defined in ${LABELS_PATH}`)
    else if (label === CLAIMED_LABEL) problems.push(`label "${CLAIMED_LABEL}" is added by a claim, never when the issue is filed`)
  }
  return problems
}

/**
 * The problems with the fixed-value fields of one task: a size outside S, M and L, and a risk class outside the three.
 * @param task - the parsed task.
 * @returns one message per problem.
 */
function valueProblems(task: Task): string[] {
  const problems: string[] = []
  if (!SIZES.includes(task.Size)) problems.push(`Size "${task.Size}" is not one of ${SIZES.join(', ')}`)
  if (!RISK_CLASS.test(task['Risk class'])) {
    problems.push(`Risk class "${task['Risk class']}" is not standard, security-core, or owner-merge followed by its reason`)
  }
  return problems
}

/**
 * The problems with a set of parsed tasks: a size or risk class outside the form's values, a field that adds a
 * heading to the body, a reference that is not public or does not exist, an unknown or misplaced label, and a
 * repeated title.
 * @param tasks - the tasks parsed from one file.
 * @param context - the tree's references and the defined labels.
 * @returns one message per problem, each naming the task by its position; empty when every task passes.
 */
export function taskErrors(tasks: readonly Task[], context: TaskContext): string[] {
  const errors: string[] = []
  const firstIndex = new Map<string, number>()
  tasks.forEach((task, index) => {
    const where = `tasks[${String(index)}]`
    const first = firstIndex.get(task.title)
    if (first === undefined) firstIndex.set(task.title, index)
    else errors.push(`${where}: title "${task.title}" repeats tasks[${String(first)}]`)
    if (/[\r\n]/u.test(task.title)) errors.push(`${where}: title is not one line`)
    for (const problem of referenceErrors(task.title, context)) errors.push(`${where}: title: ${problem}`)
    for (const problem of valueProblems(task)) errors.push(`${where}: ${problem}`)
    for (const field of TASK_FIELDS) {
      const value = task[field]
      if (value === undefined) continue
      if (/^#{1,6}[ \t]/mu.test(value)) errors.push(`${where}: ${field}: a line is a Markdown heading; a field cannot add a heading to the issue body`)
      for (const problem of referenceErrors(value, context, { ownedPaths: field === OWNED_FIELD })) errors.push(`${where}: ${field}: ${problem}`)
    }
    for (const problem of labelProblems(task.labels, context.labels)) errors.push(`${where}: ${problem}`)
  })
  return errors
}

/**
 * The issue body that a GitHub issue form submission would produce for a task: each field under a `###` heading, in
 * the form's order, with the field's tracked references linked to the `main` branch, and `_No response_` under an
 * optional field left out.
 * @param task - a parsed task.
 * @param context - the tree's files and directories.
 * @returns the Markdown body, ending with one newline.
 */
export function renderBody(task: Task, context: ReferenceContext): string {
  return TASK_FIELDS.map(field => {
    const value = task[field]
    return `### ${field}\n\n${value === undefined ? NO_RESPONSE : linkReferences(value, context)}\n`
  }).join('\n')
}
