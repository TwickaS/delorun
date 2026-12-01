import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import * as yaml from 'js-yaml'
import { describe, expect, it } from 'vitest'
import { classify, KEPT, KEPT_CI_JOBS, keepJobs, REMOVED, workflowFiles } from '../src/opening/workflows.ts'

const repository = resolve(import.meta.dirname, '../../../..')
const workflowDirectory = join(repository, '.github', 'workflows')

describe('opening workflows', () => {
  it('reports a file in neither list, a kept file that is missing and a removed file still present', () => {
    expect(classify(['gates.yml', 'new.yml', 'release.yml'])).toEqual({
      unclassified: ['new.yml'],
      missing: ['expected-filenames.yml', 'ci.yml', 'checks.yml'],
      remaining: ['release.yml'],
    })
  })

  it('lists both `.yml` and `.yaml` files, so a `.yaml` workflow is classified too', () => {
    const directory = mkdtempSync(join(tmpdir(), 'opening-workflows-'))
    try {
      for (const name of ['gates.yml', 'extra.yaml', 'notes.txt']) writeFileSync(join(directory, name), '')
      const files = workflowFiles(directory)
      expect(files).toEqual(['extra.yaml', 'gates.yml'])
      expect(classify(files).unclassified).toEqual(['extra.yaml'])
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it('keeps no workflow in both lists', () => {
    expect(Object.keys(KEPT).filter(name => name in REMOVED)).toEqual([])
  })

  it('keeps the named jobs with the comments above them and drops the others from `needs`', () => {
    const text = [
      'name: CI',
      'jobs:',
      '',
      '  # kept comment',
      '  keep:',
      '    runs-on: ubuntu-latest',
      '',
      '  # dropped comment',
      '  drop:',
      '    runs-on: ubuntu-latest',
      '',
      '  verdict:',
      '    needs: [keep, drop]',
      '',
    ].join('\n')
    expect(keepJobs(text, ['keep', 'verdict'])).toBe([
      'name: CI',
      'jobs:',
      '',
      '  # kept comment',
      '  keep:',
      '    runs-on: ubuntu-latest',
      '',
      '  verdict:',
      '    needs: [keep]',
      '',
    ].join('\n'))
  })

  it('leaves this repository with exactly the kept workflows and the kept jobs of ci.yml', () => {
    const files = workflowFiles(workflowDirectory)
    expect(classify(files)).toEqual({ unclassified: [], missing: [], remaining: [] })
    const ciJobs = [...readFileSync(join(workflowDirectory, 'ci.yml'), 'utf8').matchAll(/^ {2}([a-z0-9-]+):\s*$/gmu)]
      .map(match => match[1])
    expect(ciJobs).toEqual([...KEPT_CI_JOBS])
  })
})

/** The longest merge-tier run recorded, in minutes; the job's timeout stays above it. */
const LONGEST_MERGE_TIER_MINUTES = 49

const RUN_CHECKS = 'exec node_modules/.bin/tsx delorun/apps/tools/src/run-checks.ts --changed --base origin/main --tier merge'
const REMOVE_CONTAINERS = 'set -o pipefail\ndocker ps -aq | xargs -r docker rm -f\n'

/** Every step of the job, in order: its name, or the action it uses, and its keys. */
const STEPS: readonly { readonly label: string; readonly keys: readonly string[] }[] = [
  { label: "Use the account's user session and rootless Docker", keys: ['name', 'run'] },
  { label: "Remove the account's containers", keys: ['name', 'run'] },
  { label: 'Empty the workspace', keys: ['name', 'run'] },
  { label: 'actions/checkout', keys: ['uses', 'with'] },
  { label: "Check the runner's toolchain", keys: ['name', 'run'] },
  { label: 'Check the queue settings, the memory ceiling and Docker', keys: ['name', 'run'] },
  { label: 'Install', keys: ['name', 'run'] },
  { label: 'Run the merge tier', keys: ['name', 'run'] },
  { label: "Upload the run's report", keys: ['name', 'if', 'uses', 'with'] },
  { label: "Remove the run's containers", keys: ['name', 'if', 'run'] },
]

const checksText = readFileSync(join(workflowDirectory, 'checks.yml'), 'utf8')

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function record(value: unknown, what: string): Record<string, unknown> {
  if (!isRecord(value)) throw new TypeError(`${what} must be a mapping`)
  return value
}

function loadWorkflow(text: string, what: string): Record<string, unknown> {
  return record(yaml.load(text), what)
}

function checksWorkflow(): Record<string, unknown> {
  return loadWorkflow(checksText, 'checks.yml')
}

function checksJob(): Record<string, unknown> {
  return record(record(checksWorkflow().jobs, 'checks.yml jobs').merge, 'the merge job')
}

function checksSteps(): Record<string, unknown>[] {
  const steps = checksJob().steps
  if (!Array.isArray(steps)) throw new TypeError('the merge job must list steps')
  return steps.map((step, index) => record(step, `step ${String(index)}`))
}

function step(name: string): Record<string, unknown> {
  const found = checksSteps().find(candidate => candidate.name === name)
  if (found === undefined) throw new TypeError(`no step named ${name}`)
  return found
}

/** A value of GitHub's expression language. */
type ExpressionValue = null | boolean | number | string | readonly ExpressionValue[] | { readonly [key: string]: ExpressionValue }

/** A parsed expression. */
type ExpressionNode =
  | { readonly kind: 'literal'; readonly value: ExpressionValue }
  | { readonly kind: 'context'; readonly name: string }
  | { readonly kind: 'property'; readonly of: ExpressionNode; readonly key: ExpressionNode }
  | { readonly kind: 'call'; readonly name: string; readonly args: readonly ExpressionNode[] }
  | { readonly kind: 'not'; readonly operand: ExpressionNode }
  | { readonly kind: 'binary'; readonly operator: '&&' | '||' | '==' | '!='; readonly left: ExpressionNode; readonly right: ExpressionNode }

/**
 * Split an expression into tokens: string and number literals, names, and the operators the spec models.
 * @param source - the expression, without `${{ }}`.
 * @returns the tokens; any other character throws.
 */
function expressionTokens(source: string): { readonly kind: 'string' | 'number' | 'name' | 'operator'; readonly text: string }[] {
  const out: { kind: 'string' | 'number' | 'name' | 'operator'; text: string }[] = []
  let at = 0
  while (at < source.length) {
    const rest = source.slice(at)
    const match = /^\s+/u.exec(rest) ?? /^'(?:[^']|'')*'/u.exec(rest) ?? /^\d+(?:\.\d+)?/u.exec(rest) ?? /^[A-Za-z_][A-Za-z0-9_-]*/u.exec(rest) ?? /^(?:==|!=|&&|\|\||[!().[\],])/u.exec(rest)
    if (match === null) throw new Error(`the spec does not model the expression text ${rest.slice(0, 12)}`)
    const text = match[0]
    at += text.length
    if (/^\s/u.test(text)) continue
    if (text.startsWith("'")) out.push({ kind: 'string', text: text.slice(1, -1).replaceAll("''", "'") })
    else if (/^\d/u.test(text)) out.push({ kind: 'number', text })
    else if (/^[A-Za-z_]/u.test(text)) out.push({ kind: 'name', text })
    else out.push({ kind: 'operator', text })
  }
  return out
}

/**
 * Parse an expression with GitHub's precedence: `!`, then `==` and `!=`, then `&&`, then `||`.
 * @param source - the expression, without `${{ }}`.
 * @returns the parsed expression; any other operator or a trailing token throws.
 */
function parseExpression(source: string): ExpressionNode {
  const list = expressionTokens(source)
  let at = 0
  const isOperator = (text: string): boolean => list[at]?.kind === 'operator' && list[at]?.text === text
  const expect = (text: string): void => {
    if (!isOperator(text)) throw new Error(`expected ${text} in ${source}`)
    at += 1
  }
  const binary = (operators: readonly ('&&' | '||' | '==' | '!=')[], next: () => ExpressionNode) => (): ExpressionNode => {
    let left = next()
    for (let operator = operators.find(isOperator); operator !== undefined; operator = operators.find(isOperator)) {
      at += 1
      left = { kind: 'binary', operator, left, right: next() }
    }
    return left
  }
  const primary = (): ExpressionNode => {
    const token = list[at]
    if (token === undefined) throw new Error(`the expression ${source} ends early`)
    at += 1
    let node: ExpressionNode
    if (token.kind === 'string') node = { kind: 'literal', value: token.text }
    else if (token.kind === 'number') node = { kind: 'literal', value: Number(token.text) }
    else if (token.kind === 'name' && ['true', 'false', 'null'].includes(token.text)) node = { kind: 'literal', value: token.text === 'null' ? null : token.text === 'true' }
    else if (token.kind === 'name' && isOperator('(')) {
      at += 1
      const args: ExpressionNode[] = []
      while (!isOperator(')')) {
        if (args.length > 0) expect(',')
        args.push(or())
      }
      at += 1
      node = { kind: 'call', name: token.text, args }
    } else if (token.kind === 'name') node = { kind: 'context', name: token.text }
    else if (token.text === '(') {
      node = or()
      expect(')')
    } else if (token.text === '!') return { kind: 'not', operand: primary() }
    else throw new Error(`the spec does not model ${token.text} in ${source}`)
    for (;;) {
      if (isOperator('.')) {
        at += 1
        const key = list[at]
        if (key?.kind !== 'name') throw new Error(`expected a property name in ${source}`)
        at += 1
        node = { kind: 'property', of: node, key: { kind: 'literal', value: key.text } }
      } else if (isOperator('[')) {
        at += 1
        const key = or()
        expect(']')
        node = { kind: 'property', of: node, key }
      } else return node
    }
  }
  const equality = binary(['==', '!='], primary)
  const and = binary(['&&'], equality)
  const or = binary(['||'], and)
  const tree = or()
  if (at !== list.length) throw new Error(`the expression ${source} has text after its end`)
  return tree
}

/** GitHub's truth: `false`, `0`, `-0`, `''`, `null` and `NaN` are false, everything else true. */
function truthy(value: ExpressionValue): boolean {
  return !(value === null || value === false || value === 0 || value === '' || (typeof value === 'number' && Number.isNaN(value)))
}

/** GitHub's number for a value of another type: `null` is 0, a boolean 0 or 1, a string its number (`''` is 0), else NaN. */
function expressionNumber(value: ExpressionValue): number {
  if (value === null) return 0
  if (typeof value === 'boolean') return value ? 1 : 0
  if (typeof value === 'number') return value
  if (typeof value === 'string') return value.trim() === '' ? 0 : Number(value)
  return Number.NaN
}

/** GitHub's `==`: strings ignoring case, objects and arrays by identity, and values of two types as numbers. */
function expressionEqual(left: ExpressionValue, right: ExpressionValue): boolean {
  if (typeof left === 'string' && typeof right === 'string') return left.toLowerCase() === right.toLowerCase()
  if (typeof left === 'object' && typeof right === 'object') return left === right
  if (typeof left === typeof right) return left === right
  return expressionNumber(left) === expressionNumber(right)
}

/**
 * Evaluate a parsed expression against a context, short-circuiting `&&` and `||` as GitHub does; a property of `null` is
 * `null`, as GitHub reads it. A read of a name or property the context does not have, a property of anything but an
 * object, an array index or `null`, and any function but `fromJSON` throw: the spec models GitHub's semantics only for
 * what its pinned expressions use.
 */
function runExpression(node: ExpressionNode, context: Readonly<Record<string, ExpressionValue>>): ExpressionValue {
  switch (node.kind) {
    case 'literal': return node.value
    case 'context':
      if (!Object.hasOwn(context, node.name)) throw new Error(`the expression reads ${node.name}, which the spec does not model`)
      return context[node.name]!
    case 'property': {
      const of = runExpression(node.of, context)
      const key = String(runExpression(node.key, context))
      // GitHub reads any property of null as null, as of a deleted fork's `head.repo`.
      if (of === null) return null
      if (typeof of !== 'object') throw new Error(`the expression reads ${key} of a ${typeof of}, which the spec does not model`)
      if ((Array.isArray(of) && !/^\d+$/u.test(key)) || !Object.hasOwn(of, key)) throw new Error(`the expression reads ${key}, which the spec does not model`)
      return (of as Readonly<Record<string, ExpressionValue>>)[key]!
    }
    case 'call': {
      if (node.name !== 'fromJSON' || node.args.length !== 1) throw new Error(`the expression calls ${node.name}, which the spec does not model`)
      const text = runExpression(node.args[0]!, context)
      if (typeof text !== 'string') throw new Error('fromJSON takes a string')
      return JSON.parse(text) as ExpressionValue
    }
    case 'not': return !truthy(runExpression(node.operand, context))
    case 'binary': {
      const left = runExpression(node.left, context)
      if (node.operator === '&&') return truthy(left) ? runExpression(node.right, context) : left
      if (node.operator === '||') return truthy(left) ? left : runExpression(node.right, context)
      const equal = expressionEqual(left, runExpression(node.right, context))
      return node.operator === '==' ? equal : !equal
    }
  }
}

/**
 * Evaluate a GitHub expression, with or without `${{ }}` around it.
 * @param expression - the text of a job's `if` or `runs-on`.
 * @param context - the contexts the expression may read.
 * @returns its value under GitHub's semantics.
 */
function evaluate(expression: string, context: Readonly<Record<string, ExpressionValue>>): ExpressionValue {
  const text = expression.trim()
  const wrapped = /^\$\{\{([\s\S]*)\}\}$/u.exec(text)
  if (wrapped === null && text.includes('${{')) throw new Error(`the spec does not model text around an expression: ${text}`)
  return runExpression(parseExpression(wrapped === null ? text : wrapped[1]!), context)
}

/** Upstream's runner expression in `ci.yml`, which picks a self-hosted pool only in upstream's repository. */
const upstreamRunner = (blacksmith: string, pool: string): string => normalised(`\${{ github.repository == 'deepseek-ai/deepseek-harness' && (
  vars.DSH_CI_FAILOVER_LINUX == 'blacksmith' && '${blacksmith}' || vars.DSH_CI_FAILOVER_LINUX == 'selfhosted'
  && github.event.pull_request.user.login != 'dependabot[bot]' && fromJSON('["self-hosted", "linux", "x64", "vm-backup"]') || ${pool}
  ) || 'ubuntu-latest' }}`)

/**
 * The exact runner text of every job outside `checks.yml`, whitespace normalised. A change to any of them fails the spec
 * until a reviewer reads it and updates this list, so no expression the spec has not seen reaches the evaluator.
 */
const RUNS_ON_PINS: Readonly<Record<string, string>> = {
  'ci.yml node-24': upstreamRunner('blacksmith-8vcpu-ubuntu-2404', "'dsh-ubuntu-24-04-16core'"),
  'ci.yml node-24-lint': upstreamRunner('blacksmith-8vcpu-ubuntu-2404', "'dsh-ubuntu-24-04-16core'"),
  'ci.yml all-checks-passed': upstreamRunner('blacksmith-4vcpu-ubuntu-2404', "'ubuntu-latest'"),
  'expected-filenames.yml expected-filenames': "${{ vars.DSH_CI_FAILOVER_LINUX == 'blacksmith' && 'blacksmith-4vcpu-ubuntu-2404' || 'ubuntu-latest' }}",
  'gates.yml gates': 'ubuntu-latest',
}

/** The hosted runners a job may select in this repository, where it is not just `ubuntu-latest`. */
const HOSTED_RUNNERS: Readonly<Record<string, readonly string[]>> = {
  'expected-filenames.yml expected-filenames': ['ubuntu-latest', 'blacksmith-4vcpu-ubuntu-2404'],
}

/** The checks job's guard, whitespace normalised. */
const GUARD_PIN = "github.event.pull_request.head.repo.full_name == github.repository && github.event.pull_request.user.login != 'dependabot[bot]' && github.actor != 'dependabot[bot]'"

/**
 * A text with each run of spaces, tabs and line breaks outside string literals made one space, none just inside a
 * parenthesis and none at either end. A literal (`'…'`, with `''` for a quote) is kept as it is, and so is any other
 * Unicode space, so two texts that differ there do not compare equal. The evaluator's tokens skip any whitespace, so it
 * is this comparison with a pin, not the evaluator, that refuses a text with another Unicode space.
 */
function normalised(text: string): string {
  return text.split(/('(?:[^']|'')*')/u)
    .map((part, index) => index % 2 === 1 ? part : part.replace(/[ \t\r\n]+/gu, ' ').replace(/\( /gu, '(').replace(/ \)/gu, ')'))
    .join('')
    .replace(/^ +| +$/gu, '')
}

/**
 * Every context a pinned expression is evaluated in: this repository, upstream's and a fork's; a login of someone,
 * Dependabot (also in another case) and a maintainer as the pull request's author and as the actor; a head branch in the
 * repository (also named in another case), in a fork, or in a deleted fork (`head.repo` is `null`); each event the workflow runs on; and each value the
 * expression compares a repository variable with, or unset as `''` and as `null`.
 * @param text - the expression.
 * @param events - the events its workflow runs on, of `pull_request` and `push`.
 * @returns the contexts.
 */
function matrix(text: string, events: readonly string[]): Record<string, ExpressionValue>[] {
  const compared = new Map<string, Set<string | null>>()
  for (const [, key, value] of text.matchAll(/\bvars\.([A-Z0-9_]+) == '([^']*)'/gu)) compared.set(key!, new Set([...compared.get(key!) ?? [], value!, '', null]))
  let variables: Record<string, string | null>[] = [{}]
  for (const [key, values] of compared) variables = variables.flatMap(set => [...values].map(value => ({ ...set, [key]: value })))
  const logins = ['someone', 'dependabot[bot]', 'Dependabot[bot]', 'a-maintainer']
  const contexts: Record<string, ExpressionValue>[] = []
  for (const repository of ['TwickaS/delorun', 'deepseek-ai/deepseek-harness', 'someone/delorun']) {
    for (const actor of logins) {
      for (const eventName of events) {
        const heads = eventName === 'pull_request' ? [repository, repository.toUpperCase(), 'a-fork/delorun', null] : [undefined]
        const authors = eventName === 'pull_request' ? logins : [undefined]
        for (const head of heads) {
          for (const author of authors) {
            const event = head === undefined || author === undefined
              ? { before: '0'.repeat(40), after: '1'.repeat(40) }
              : { pull_request: { head: { repo: head === null ? null : { full_name: head } }, user: { login: author } } }
            for (const vars of variables) contexts.push({ github: { repository, actor, event_name: eventName, event }, vars })
          }
        }
      }
    }
  }
  return contexts
}

describe('the checks workflow on the self-hosted runner', () => {
  it('runs only on pull requests to main and no workflow uses pull_request_target', () => {
    expect(checksWorkflow().on).toEqual({ pull_request: { branches: ['main'] } })
    for (const name of workflowFiles(workflowDirectory)) {
      const text = readFileSync(join(workflowDirectory, name), 'utf8')
      expect(text, name).not.toContain('pull_request_target')
      expect(JSON.stringify(yaml.load(text)), name).not.toContain('pull_request_target')
    }
  })

  it('gives the token read access to the contents and nothing more, at workflow level only', () => {
    expect(checksWorkflow().permissions).toEqual({ contents: 'read' })
    expect(checksJob()).not.toHaveProperty('permissions')
  })

  it('has one job, named for a branch rule, on the self-hosted Linux runner', () => {
    expect(Object.keys(record(checksWorkflow().jobs, 'jobs'))).toEqual(['merge'])
    const job = checksJob()
    expect(Object.keys(job).sort()).toEqual(['env', 'if', 'name', 'runs-on', 'steps', 'timeout-minutes'])
    expect(job.name).toBe('checks / merge')
    expect(job['runs-on']).toEqual(['self-hosted', 'linux', 'x64', 'delorun'])
  })

  it("pins every other job's runner text, so no expression reaches the evaluator unread", () => {
    const found: Record<string, string> = {}
    for (const name of workflowFiles(workflowDirectory).filter(file => file !== 'checks.yml')) {
      const jobs = record(loadWorkflow(readFileSync(join(workflowDirectory, name), 'utf8'), name).jobs, `${name} jobs`)
      for (const [key, value] of Object.entries(jobs)) {
        const job = record(value, `${name} ${key}`)
        expect(job, `${name} ${key} calls a reusable workflow`).not.toHaveProperty('uses')
        expect(typeof job['runs-on'], `${name} ${key} runs-on is a string`).toBe('string')
        found[`${name} ${key}`] = normalised(String(job['runs-on']))
      }
    }
    const message = 'a runner text changed: a reviewer must read the change and update RUNS_ON_PINS in this spec'
    expect(Object.keys(found).sort(), message).toEqual(Object.keys(RUNS_ON_PINS).sort())
    for (const [job, text] of Object.entries(found)) expect(text, `${job}: ${message}`).toBe(RUNS_ON_PINS[job])
  })

  it('runs every other job on a hosted runner here, for every repository, login, event and compared variable', () => {
    for (const [job, text] of Object.entries(RUNS_ON_PINS)) {
      const name = job.split(' ')[0]!
      const on = loadWorkflow(readFileSync(join(workflowDirectory, name), 'utf8'), name).on
      const events = ['pull_request', 'push'].filter(event => isRecord(on) ? event in on : on === event)
      expect(events.length, `${job} has a modelled trigger`).toBeGreaterThan(0)
      // A repository variable is only ever compared with a literal; it never supplies the runner itself.
      expect(text.replace(/\bvars\.[A-Z0-9_]+ == '[^']*'/gu, ''), `${job} takes its runner from a variable`).not.toMatch(/\bvars\b/u)
      for (const context of matrix(text, events)) {
        const selected = text.startsWith('${{') ? evaluate(text, context) : text
        const github = record(context.github, 'github')
        if (github.repository === 'TwickaS/delorun') expect(HOSTED_RUNNERS[job] ?? ['ubuntu-latest'], `${job} in ${JSON.stringify(context)}`).toContainEqual(selected)
      }
    }
  })

  it('selects the self-hosted runner only under its guard: a run from a branch of this repository by anyone but Dependabot', () => {
    const guard = String(checksJob().if)
    expect(normalised(guard), 'the guard changed: a reviewer must read the change and update GUARD_PIN in this spec').toBe(GUARD_PIN)
    for (const context of matrix(guard, ['pull_request'])) {
      const github = record(context.github, 'github')
      const pullRequest = record(record(github.event, 'event').pull_request, 'pull_request')
      const repo = record(pullRequest.head, 'head').repo
      // A deleted fork's head has no repository: GitHub reads its name as null, and the guard skips the job.
      const head = repo === null ? null : String(record(repo, 'repo').full_name)
      const author = String(record(pullRequest.user, 'user').login)
      const expected = head !== null && head.toLowerCase() === String(github.repository).toLowerCase() && author.toLowerCase() !== 'dependabot[bot]' && String(github.actor).toLowerCase() !== 'dependabot[bot]'
      expect(evaluate(guard, context), JSON.stringify(context)).toBe(expected)
    }
  })

  it("evaluates GitHub's semantics, not JavaScript's, for the shapes that differ", () => {
    const event = { pull_request: { user: { login: 'someone' } } }
    const context = { github: { repository: 'TwickaS/delorun', event } }
    expect(evaluate('${{ null == false }}', context)).toBe(true)
    expect(evaluate("${{ '' == 0 }}", context)).toBe(true)
    expect(evaluate("${{ github.repository == 'twickas/DELORUN' }}", context)).toBe(true)
    expect(evaluate("${{ github.repository=='twickas/delorun' }}", context)).toBe(true)
    expect(evaluate('${{ github.event == github.event }}', context)).toBe(true)
    expect(evaluate('${{ fromJSON(\'{"A":1}\').A }}', context)).toBe(1)
    expect(evaluate("${{ false && github.missing || 'ubuntu-latest' }}", context)).toBe('ubuntu-latest')
    expect(evaluate("${{ !github.repository == false }}", context)).toBe(true)
  })

  it("reads `''` inside a string literal as one quote", () => {
    const context = { github: { repository: "it's" } }
    expect(evaluate("${{ 'it''s' }}", context)).toBe("it's")
    expect(evaluate("${{ github.repository == 'IT''S' }}", context)).toBe(true)
    expect(evaluate("${{ github.repository == 'its' }}", context)).toBe(false)
    expect(evaluate("${{ '''' }}", context)).toBe("'")
  })

  it('evaluates `!=` as the negation of GitHub\'s `==`: ignoring case and comparing values of two types as numbers', () => {
    const context = { github: { actor: 'Dependabot[bot]', event: { pull_request: { head: { repo: null } } } } }
    expect(evaluate("${{ 'a' != 'b' }}", context)).toBe(true)
    expect(evaluate("${{ github.actor != 'dependabot[bot]' }}", context)).toBe(false)
    expect(evaluate("${{ '1' != 1 }}", context)).toBe(false)
    expect(evaluate("${{ '' != 0 }}", context)).toBe(false)
    expect(evaluate('${{ null != false }}', context)).toBe(false)
    expect(evaluate("${{ 'a' != 0 }}", context)).toBe(true)
    // A property of a deleted fork's null repository is null, so it differs from any name.
    expect(evaluate("${{ github.event.pull_request.head.repo.full_name != 'TwickaS/delorun' }}", context)).toBe(true)
  })

  it('keeps string literals and Unicode spaces as they are when it normalises a pinned text', () => {
    expect(normalised("x == '( a'")).not.toBe(normalised("x == '(a'"))
    expect(normalised("x == 'a  b'")).toBe("x == 'a  b'")
    expect(normalised('a\u00a0b')).not.toBe(normalised('a b'))
    expect(normalised(" ( a ==\n\t'b' ) ")).toBe("(a == 'b')")
    expect(normalised("x == 'it''s ( a'")).toBe("x == 'it''s ( a'")
    expect(normalised('\u00a0x')).not.toBe(normalised('x'))
    expect(normalised("'a''b'  c")).toBe("'a''b' c")
    expect(normalised("'a'  'b'")).toBe("'a' 'b'")
    expect(normalised("x  'a  b")).toBe("x 'a b")
  })

  it("reads a property of null as null, and still refuses a property the spec does not model on a present object", () => {
    const read = '${{ github.event.pull_request.head.repo.owner.login }}'
    expect(evaluate(read, { github: { event: { pull_request: { head: { repo: null } } } } })).toBe(null)
    expect(() => evaluate(read, { github: { event: { pull_request: { head: { repo: { full_name: 'a-fork/delorun' } } } } } })).toThrow(/does not model/u)
  })

  it('refuses a read the spec does not model: unknown context, prototype members, properties of a string', () => {
    const context = { github: { repository: 'TwickaS/delorun', event: { pull_request: { user: { login: 'someone' } } } } }
    for (const read of ['github.repository_owner', "github['repository_owner']", 'github.event.repository.owner.login', 'runner.os', 'env.X', 'github.constructor', 'github.repository.length', "fromJSON('[1]').length", "fromJSON('{}').constructor"]) {
      expect(() => evaluate(`\${{ ${read} && 'ubuntu-latest' || 'self-hosted' }}`, context), read).toThrow(/does not model/u)
    }
  })

  it('refuses a function the spec does not model', () => {
    const context = { github: { repository: 'TwickaS/delorun' } }
    for (const call of ["contains(github.repository, 'delorun')", "startsWith(github.repository, 'twickas')", "endsWith(github.repository, 'delorun')", "format('{0}', github.repository)", 'join(github.repository)', 'toJSON(github)', "hashFiles('**')", 'success()', 'always()', 'failure()', 'cancelled()']) {
      expect(() => evaluate(`\${{ ${call} && 'self-hosted' || 'ubuntu-latest' }}`, context), call).toThrow(/calls [a-zA-Z]+, which the spec does not model/u)
    }
  })

  it('has exactly the listed steps, no continue-on-error, and an `if` only on the upload and the last cleanup', () => {
    const steps = checksSteps()
    expect(steps.map(each => ({ label: each.name ?? String(each.uses).split('@')[0], keys: Object.keys(each).sort() })))
      .toEqual(STEPS.map(each => ({ label: each.label, keys: [...each.keys].sort() })))
    expect(checksJob()).not.toHaveProperty('continue-on-error')
    for (const each of steps) expect(each).not.toHaveProperty('continue-on-error')
    expect(steps.filter(each => 'if' in each).map(each => [each.name, each.if])).toEqual([
      ["Upload the run's report", '${{ !cancelled() }}'],
      ["Remove the run's containers", '${{ always() }}'],
    ])
  })

  it('removes every container of the account before and after the run, and empties the workspace before the checkout', () => {
    expect(step("Remove the account's containers").run).toBe(REMOVE_CONTAINERS)
    expect(step("Remove the run's containers").run).toBe(REMOVE_CONTAINERS)
    expect(step('Empty the workspace').run).toBe('find "${GITHUB_WORKSPACE:?}" -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +')
    const labels = checksSteps().map(each => each.name ?? each.uses)
    expect(labels.indexOf('Empty the workspace')).toBeLessThan(labels.findIndex(label => String(label).startsWith('actions/checkout@')))
  })

  it('checks out the pull request head with full history and leaves no credential behind', () => {
    const checkout = checksSteps().find(each => typeof each.uses === 'string' && each.uses.startsWith('actions/checkout@'))!
    expect(checkout.uses).toMatch(/^actions\/checkout@[0-9a-f]{40}$/u)
    expect(checkout.with).toEqual({ 'ref': '${{ github.event.pull_request.head.sha }}', 'fetch-depth': 0, 'persist-credentials': false })
  })

  it('pins every action by full commit sha', () => {
    const actions = checksSteps().flatMap(each => typeof each.uses === 'string' ? [each.uses] : [])
    expect(actions).toHaveLength(2)
    for (const uses of actions) expect(uses).toMatch(/^[a-z0-9-]+\/[a-z0-9-]+@[0-9a-f]{40}$/u)
  })

  it('reads no secret and passes no token', () => {
    const parsed = JSON.stringify(checksWorkflow())
    expect(parsed).not.toMatch(/\bsecrets\b/u)
    expect(parsed).not.toMatch(/github\.token/u)
    expect(parsed).not.toMatch(/GITHUB_TOKEN/u)
    expect(checksJob().env).toEqual({ TMPDIR: '/tmp' })
    expect(checksWorkflow()).not.toHaveProperty('env')
    for (const each of checksSteps()) {
      expect(each).not.toHaveProperty('env')
      if (isRecord(each.with)) expect(Object.keys(each.with).filter(key => /token|key|password|secret/iu.test(key))).toEqual([])
    }
  })

  it('puts no expression inside a shell script', () => {
    for (const each of checksSteps()) if (typeof each.run === 'string') expect(each.run, String(each.name)).not.toContain('${{')
  })

  it('runs the merge tier, which takes its slots through the checks queue, and sets nothing that steers the queue', () => {
    const runs = checksSteps().flatMap(each => typeof each.run === 'string' ? [each.run.trim()] : [])
    expect(runs.filter(run => run.includes('run-checks.ts'))).toEqual([`echo 500 > /proc/self/oom_score_adj || true\n${RUN_CHECKS}`])
    for (const run of runs) {
      expect(run).not.toMatch(/(?:export\s+|^|\s)DELORUN_[A-Z_]*=/mu)
      expect(run).not.toMatch(/--(?:preflight|no-cache|skip|only)\b/u)
    }
    const timeout = checksJob()['timeout-minutes']
    expect(typeof timeout).toBe('number')
    expect(timeout).toBeGreaterThan(LONGEST_MERGE_TIER_MINUTES)
  })

  it("refuses to run without the account's queue budget, from the runner's environment", () => {
    const script = String(step('Check the queue settings, the memory ceiling and Docker').run)
    expect(script).toContain('for name in DELORUN_CHECKS_SLOTS DELORUN_CHECKS_MEMORY_GIB DELORUN_CHECKS_DISK_RUNS; do')
    expect(script).toMatch(/if \[ -z "\$\{!name:-\}" \]; then echo "::error::[^"]*"; exit 1; fi/u)
  })

  it('refuses to run without a systemd user session, which enforces the memory ceiling', () => {
    expect(String(step('Check the queue settings, the memory ceiling and Docker').run))
      .toMatch(/^if ! systemd-run --user --scope --quiet true; then echo "::error::[^"]*"; exit 1; fi$/mu)
  })

  it('sets pipefail before every pipe, so a failing first command fails the step', () => {
    for (const each of checksSteps()) {
      if (typeof each.run !== 'string') continue
      const lines = each.run.split('\n')
      const pipeAt = lines.findIndex(line => /[^|]\|[^|]/u.test(line))
      if (pipeAt < 0) continue
      expect(lines.slice(0, pipeAt), String(each.name)).toContain('set -o pipefail')
    }
  })

  it('makes the run and its checks the first the kernel kills when memory runs out', () => {
    expect(String(step('Run the merge tier').run).trim().split('\n')).toEqual(['echo 500 > /proc/self/oom_score_adj || true', RUN_CHECKS])
  })

  it('cancels a superseded run of the same pull request', () => {
    expect(checksWorkflow().concurrency).toEqual({ 'group': 'checks-${{ github.ref }}', 'cancel-in-progress': true })
  })

  it("uploads only the run's report, not the check logs, unless the run is cancelled", () => {
    const upload = step("Upload the run's report")
    expect(upload.uses).toMatch(/^actions\/upload-artifact@[0-9a-f]{40}$/u)
    expect(record(upload.with, 'upload inputs').path).toBe('node_modules/.cache/delorun-checks/report.json')
  })
})
