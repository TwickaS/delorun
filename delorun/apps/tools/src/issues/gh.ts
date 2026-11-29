/**
 * The GitHub CLI calls that the issue tool makes: the maintainer check, the listing of issues, issue creation, locking,
 * the lock state of one issue, label creation, the facts a task's proof and a claim's lapse read, and the claim and
 * release edits. Each call runs `gh` with explicit arguments and throws with the command and its error text when `gh`
 * cannot run or exits nonzero, so a failed write stops the run.
 *
 * @module @delorun/tools/issues/gh
 */
import { spawnSync } from 'node:child_process'
import { z } from 'zod'
import type { BranchActivity, ClaimFacts, PullRequestRef } from './claims.ts'
import { CLAIMED_LABEL, type LabelDefinition } from './labels.ts'
import type { LabelEvent, TaskFacts } from './verify.ts'

/** The output buffer for one `gh` call. */
const MAX_BUFFER = 64 * 1024 * 1024

/**
 * How many issues the listing reads. A listing that reaches this count could hide an issue that carries a task's
 * title, so the run refuses it.
 */
export const LISTING_LIMIT = 1000

/** One issue as the listing reports it. */
export interface IssueSummary {
  /** The issue number. */
  readonly number: number
  /** The issue title. */
  readonly title: string
}

/**
 * Run `gh` and return its standard output.
 * @param args - the arguments after `gh`.
 * @returns the standard output as text.
 * @throws Error when `gh` is not on PATH or exits nonzero, with its error text.
 */
export function gh(args: readonly string[]): string {
  const result = spawnSync('gh', [...args], { encoding: 'utf8', maxBuffer: MAX_BUFFER })
  if (result.error !== undefined) throw new Error(`gh ${args.join(' ')} could not run: ${result.error.message}`)
  if (result.status !== 0) throw new Error(`gh ${args.join(' ')} exited ${String(result.status)}: ${result.stderr.trim()}`)
  return result.stdout
}

/**
 * Why the signed-in gh user may not file tasks or sync labels in the repository, if they may not.
 * @param repository - the repository as `owner/name`.
 * @returns the refusal, or undefined when the user holds maintain or admin permission.
 * @throws Error when gh cannot read the user or the repository, or the replies do not have the expected fields.
 */
export function maintainerRefusal(repository: string): string | undefined {
  const login = signedInLogin()
  const info = z.object({
    permissions: z.object({ admin: z.boolean().optional(), maintain: z.boolean().optional() }).optional(),
  }).parse(JSON.parse(gh(['api', `repos/${repository}`])))
  const permissions = info.permissions ?? {}
  if (permissions.maintain === true || permissions.admin === true) return undefined
  return `gh is signed in as ${login}, which holds neither maintain nor admin permission on ${repository}; only a maintainer files tasks and syncs labels`
}

/**
 * The repository's issues in every state, with their numbers and titles.
 * @param repository - the repository as `owner/name`.
 * @returns the issues that the listing reports.
 * @throws Error when the listing reaches LISTING_LIMIT issues, because it could then hide an issue with a task's title.
 */
export function issueListing(repository: string): IssueSummary[] {
  const issues = z.array(z.object({ number: z.number().int(), title: z.string() })).parse(JSON.parse(gh([
    'issue', 'list', '--repo', repository, '--state', 'all', '--limit', String(LISTING_LIMIT), '--json', 'number,title',
  ])))
  if (issues.length >= LISTING_LIMIT) {
    throw new Error(`${repository} has at least ${String(LISTING_LIMIT)} issues; the title check reads only that many`)
  }
  return issues
}

/**
 * Whether an issue's conversation is locked.
 * @param repository - the repository as `owner/name`.
 * @param number - the issue number.
 * @returns true when the issue is locked.
 * @throws Error when `gh` fails, or the reply has no `locked` flag.
 */
export function issueLocked(repository: string, number: number): boolean {
  return z.object({ locked: z.boolean() }).parse(JSON.parse(gh(['api', `repos/${repository}/issues/${String(number)}`]))).locked
}

/**
 * The accounts assigned to an issue.
 * @param repository - the repository as `owner/name`.
 * @param number - the issue number.
 * @returns their logins.
 * @throws Error when `gh` fails, or the reply has no assignees.
 */
export function issueAssignees(repository: string, number: number): string[] {
  return z.object({ assignees: z.array(z.object({ login: z.string() })) })
    .parse(JSON.parse(gh(['api', `repos/${repository}/issues/${String(number)}`]))).assignees.map(assignee => assignee.login)
}

/** The fields that an issue is created with. */
export interface NewIssue {
  /** The issue title. */
  readonly title: string
  /** The labels to apply, each already defined in the repository. */
  readonly labels: readonly string[]
  /** The milestone's title, which the repository already defines. */
  readonly milestone: string
  /** The file holding the Markdown body. */
  readonly bodyFile: string
}

/**
 * Create an issue and return its number.
 * @param repository - the repository as `owner/name`.
 * @param issue - the title, labels, milestone and body file.
 * @returns the number of the new issue, read from the URL that `gh` prints.
 * @throws Error when `gh` fails, or when its output holds no issue URL.
 */
export function createIssue(repository: string, issue: NewIssue): number {
  const labels = issue.labels.flatMap(label => ['--label', label])
  const output = gh(['issue', 'create', '--repo', repository, '--title', issue.title, '--body-file', issue.bodyFile, ...labels, '--milestone', issue.milestone])
  const match = /\/issues\/(\d+)\s*$/mu.exec(output)
  if (match === null) throw new Error(`gh issue create printed no issue URL: ${output.trim()}`)
  return Number(match[1])
}

/**
 * Lock an issue's conversation, so that only collaborators can comment on it.
 * @param repository - the repository as `owner/name`.
 * @param number - the issue number.
 * @throws Error when `gh` fails.
 */
export function lockIssue(repository: string, number: number): void {
  gh(['issue', 'lock', String(number), '--repo', repository])
}

/**
 * Create a label, or update its colour and description when it exists.
 * @param repository - the repository as `owner/name`.
 * @param label - the label's name, colour and description.
 * @throws Error when `gh` fails.
 */
export function syncLabel(repository: string, label: LabelDefinition): void {
  gh(['label', 'create', label.name, '--repo', repository, '--color', label.color, '--description', label.description, '--force'])
}

/**
 * The login of the account gh is signed in as.
 * @returns the login.
 * @throws Error when gh cannot read the user, as when it is signed out.
 */
export function signedInLogin(): string {
  return z.object({ login: z.string().min(1) }).parse(JSON.parse(gh(['api', 'user']))).login
}

/**
 * Run a GraphQL query against one issue and return the issue object of the reply.
 * @param repository - the repository as `owner/name`.
 * @param query - the query text, which takes `$owner`, `$name` and `$number` and selects `repository.issue`.
 * @param number - the issue number.
 * @returns the issue object, unparsed.
 * @throws Error when `gh` fails, or the reply holds no issue.
 */
function issueQuery(repository: string, query: string, number: number): unknown {
  const [owner = '', name = ''] = repository.split('/')
  const reply = z.object({ data: z.object({ repository: z.object({ issue: z.unknown() }) }) })
    .parse(JSON.parse(gh(['api', 'graphql', '-f', `query=${query}`, '-f', `owner=${owner}`, '-f', `name=${name}`, '-F', `number=${String(number)}`])))
  if (reply.data.repository.issue === null) throw new Error(`${repository} has no issue #${String(number)}`)
  return reply.data.repository.issue
}

const PULL_SELECTION = 'author { login } headRepository { nameWithOwner }'

const LABELED_EVENT_FIELDS = 'createdAt actor { login ... on Node { id } } label { id name }'

const LABEL_EVENTS_SELECTION = `timelineItems(itemTypes: [LABELED_EVENT], last: 100) { nodes { ... on LabeledEvent { ${LABELED_EVENT_FIELDS} } } }`

const TASK_TIMELINE_SELECTION = `timelineItems(itemTypes: [LABELED_EVENT, RENAMED_TITLE_EVENT], last: 100) { nodes { __typename ... on LabeledEvent { ${LABELED_EVENT_FIELDS} } ... on RenamedTitleEvent { createdAt } } }`

const TASK_FACTS_QUERY = `query TaskFacts($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { issue(number: $number) { number state locked lastEditedAt author { login } labels(first: 100) { nodes { name } } ${TASK_TIMELINE_SELECTION} } } }`

const CLAIM_FACTS_QUERY = `query ClaimFacts($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { issue(number: $number) { number assignees(first: 50) { nodes { login } } comments(last: 100) { nodes { author { login } body createdAt lastEditedAt } } closedByPullRequestsReferences(first: 50, includeClosedPrs: false) { nodes { ${PULL_SELECTION} } } ${LABEL_EVENTS_SELECTION} } } }`

const BRANCH_PULLS_QUERY = `query BranchPulls($owner: String!, $name: String!, $branch: String!) { repository(owner: $owner, name: $name) { pullRequests(headRefName: $branch, states: [OPEN], first: 50) { nodes { ${PULL_SELECTION} } } } }`

/** The branch activities that count as a push: GitHub reports a force push and the branch's first push separately. */
const PUSH_ACTIVITIES: ReadonlySet<string> = new Set(['push', 'force_push', 'branch_creation'])

const loginSchema = z.object({ login: z.string() }).nullable()

const actorSchema = z.object({ login: z.string(), id: z.string().optional() }).nullable()

const labelSchema = z.object({ id: z.string(), name: z.string() })

const pullsSchema = z.object({
  nodes: z.array(z.object({ author: loginSchema, headRepository: z.object({ nameWithOwner: z.string() }).nullable() })),
})

/**
 * The pull requests of a GraphQL reply.
 * @param pulls - the reply's pull request nodes.
 * @returns each pull request's author and head repository.
 */
function pullRequestsOf(pulls: z.infer<typeof pullsSchema>): PullRequestRef[] {
  return pulls.nodes.map(node => ({ author: node.author?.login, headRepository: node.headRepository?.nameWithOwner }))
}

const labelEventsSchema = z.object({
  nodes: z.array(z.object({ createdAt: z.string(), actor: actorSchema, label: labelSchema })),
})

const taskTimelineSchema = z.object({
  nodes: z.array(z.discriminatedUnion('__typename', [
    z.object({ __typename: z.literal('LabeledEvent'), createdAt: z.string(), actor: actorSchema, label: labelSchema }),
    z.object({ __typename: z.literal('RenamedTitleEvent'), createdAt: z.string() }),
  ])),
})

/**
 * The label additions of a timeline reply, oldest first.
 * @param timeline - the parsed `timelineItems` selection.
 * @returns one event per addition.
 */
function labelEventsOf(timeline: z.infer<typeof labelEventsSchema>): LabelEvent[] {
  return timeline.nodes.map(node => ({ label: node.label.name, labelId: node.label.id, actor: node.actor?.login, actorId: node.actor?.id, at: node.createdAt }))
}

/**
 * The role an account holds on the repository.
 * @param repository - the repository as `owner/name`.
 * @param login - the account's login.
 * @returns the role name, such as `admin`, `maintain`, `write`, `triage`, `read` or `none`.
 * @throws Error when `gh` fails, or the reply has no role.
 */
export function repositoryRole(repository: string, login: string): string {
  return z.object({ role_name: z.string() }).parse(JSON.parse(gh(['api', `repos/${repository}/collaborators/${login}/permission`]))).role_name
}

/**
 * What GitHub reports about an issue, as the task proof needs it.
 * @param repository - the repository as `owner/name`.
 * @param number - the issue number.
 * @returns the author and their role, the lock, the labels, the label additions, the last body edit and the title
 * changes.
 * @throws Error when `gh` fails, or a reply does not have the expected fields.
 */
export function taskFacts(repository: string, number: number): TaskFacts {
  const issue = z.object({
    number: z.number().int(),
    state: z.string(),
    locked: z.boolean(),
    lastEditedAt: z.string().nullable(),
    author: loginSchema,
    labels: z.object({ nodes: z.array(z.object({ name: z.string() })) }),
    timelineItems: taskTimelineSchema,
  }).parse(issueQuery(repository, TASK_FACTS_QUERY, number))
  const author = issue.author?.login
  const labelled = issue.timelineItems.nodes.flatMap(node => (node.__typename === 'LabeledEvent' ? [node] : []))
  return {
    number: issue.number,
    author,
    authorRole: author === undefined ? 'none' : repositoryRole(repository, author),
    open: issue.state === 'OPEN',
    locked: issue.locked,
    labels: issue.labels.nodes.map(label => label.name),
    labelEvents: labelEventsOf({ nodes: labelled }),
    lastEditedAt: issue.lastEditedAt ?? undefined,
    titleRenamedAt: issue.timelineItems.nodes.flatMap(node => (node.__typename === 'RenamedTitleEvent' ? [node.createdAt] : [])),
  }
}

/**
 * What GitHub reports about a claimed task, as the lapse rule needs it.
 * @param repository - the repository as `owner/name`.
 * @param number - the issue number.
 * @returns the repository, the assignees, the comments, the label additions and the first 50 linked open pull requests
 * with their authors and head repositories.
 * @throws Error when `gh` fails, or the reply does not have the expected fields.
 */
export function claimFacts(repository: string, number: number): ClaimFacts {
  const issue = z.object({
    number: z.number().int(),
    assignees: z.object({ nodes: z.array(z.object({ login: z.string() })) }),
    comments: z.object({ nodes: z.array(z.object({ author: loginSchema, body: z.string(), createdAt: z.string(), lastEditedAt: z.string().nullable() })) }),
    closedByPullRequestsReferences: pullsSchema,
    timelineItems: labelEventsSchema,
  }).parse(issueQuery(repository, CLAIM_FACTS_QUERY, number))
  return {
    number: issue.number,
    repository,
    assignees: issue.assignees.nodes.map(node => node.login),
    comments: issue.comments.nodes.map(node => ({ author: node.author?.login, body: node.body, at: node.createdAt, edited: node.lastEditedAt !== null })),
    labelEvents: labelEventsOf(issue.timelineItems),
    linkedPullRequests: pullRequestsOf(issue.closedByPullRequestsReferences),
  }
}

/**
 * What GitHub reports about a branch: its open pull requests, and its pushes, force pushes and creation from the newest
 * 30 entries of its activity.
 * @param repository - the repository as `owner/name`.
 * @param branch - the branch name.
 * @returns the first 50 open pull requests whose head branch has the name, with their authors and head repositories, and
 * the branch's pushes among those entries, newest first, with who pushed.
 * @throws Error when `gh` fails, or a reply does not have the expected fields.
 */
export function branchActivity(repository: string, branch: string): BranchActivity {
  const [owner = '', name = ''] = repository.split('/')
  const pulls = z.object({ data: z.object({ repository: z.object({ pullRequests: pullsSchema }) }) })
    .parse(JSON.parse(gh(['api', 'graphql', '-f', `query=${BRANCH_PULLS_QUERY}`, '-f', `owner=${owner}`, '-f', `name=${name}`, '-f', `branch=${branch}`])))
  const activity = z.array(z.object({ activity_type: z.string(), timestamp: z.string(), actor: loginSchema.optional() })).parse(JSON.parse(gh([
    'api', `repos/${repository}/activity?ref=${encodeURIComponent(`refs/heads/${branch}`)}&per_page=30`,
  ])))
  const pushes = activity.filter(entry => PUSH_ACTIVITIES.has(entry.activity_type)).map(entry => ({ actor: entry.actor?.login, at: entry.timestamp }))
  return { openPullRequests: pullRequestsOf(pulls.data.repository.pullRequests), pushes }
}

/**
 * The open issues that carry the `claimed` label.
 * @param repository - the repository as `owner/name`.
 * @returns their numbers.
 * @throws Error when `gh` fails, or the listing reaches LISTING_LIMIT issues.
 */
export function claimedIssues(repository: string): number[] {
  const issues = z.array(z.object({ number: z.number().int() })).parse(JSON.parse(gh([
    'issue', 'list', '--repo', repository, '--state', 'open', '--label', CLAIMED_LABEL, '--limit', String(LISTING_LIMIT), '--json', 'number',
  ])))
  if (issues.length >= LISTING_LIMIT) throw new Error(`${repository} has at least ${String(LISTING_LIMIT)} claimed issues; the listing reads only that many`)
  return issues.map(issue => issue.number)
}

/**
 * Comment on an issue.
 * @param repository - the repository as `owner/name`.
 * @param number - the issue number.
 * @param body - the comment's Markdown text.
 * @throws Error when `gh` fails.
 */
export function commentOnIssue(repository: string, number: number, body: string): void {
  gh(['issue', 'comment', String(number), '--repo', repository, '--body', body])
}

/**
 * Assign an account to an issue and add the `claimed` label.
 * @param repository - the repository as `owner/name`.
 * @param number - the issue number.
 * @param login - the claimant's login.
 * @throws Error when `gh` fails.
 */
export function assignClaim(repository: string, number: number, login: string): void {
  gh(['issue', 'edit', String(number), '--repo', repository, '--add-assignee', login, '--add-label', CLAIMED_LABEL])
}

/**
 * Remove the `claimed` label from an issue and unassign the claimants.
 * @param repository - the repository as `owner/name`.
 * @param number - the issue number.
 * @param logins - the accounts to unassign; may be empty.
 * @throws Error when `gh` fails.
 */
export function removeClaim(repository: string, number: number, logins: readonly string[]): void {
  const assignees = logins.length === 0 ? [] : ['--remove-assignee', logins.join(',')]
  gh(['issue', 'edit', String(number), '--repo', repository, '--remove-label', CLAIMED_LABEL, ...assignees])
}

/**
 * Remove one account's assignment to an issue, leaving its labels as they are.
 * @param repository - the repository as `owner/name`.
 * @param number - the issue number.
 * @param login - the account to unassign.
 * @throws Error when `gh` fails.
 */
export function unassign(repository: string, number: number, login: string): void {
  gh(['issue', 'edit', String(number), '--repo', repository, '--remove-assignee', login])
}
