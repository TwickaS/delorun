import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { runInNewContext } from 'node:vm'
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

/**
 * A view of a value with every string in lower case, objects included as they are read. Reading a property the value does
 * not have throws, so an expression that reads any context the spec does not model fails rather than seeing `undefined`.
 * @param value - a context value.
 * @returns the value, lower-cased.
 */
function lowered(value: unknown): unknown {
  if (typeof value === 'string') return value.toLowerCase()
  if (typeof value === 'object' && value !== null) {
    return new Proxy(value, {
      get: (target, key) => {
        if (typeof key === 'string' && !Reflect.has(target, key)) throw new Error(`the expression reads ${key}, which the spec does not model`)
        return lowered(Reflect.get(target, key))
      },
    })
  }
  return value
}

/**
 * Evaluate a GitHub expression made only of context values, string literals, `fromJSON`, `==`, `!=`, `&&`, `||` and
 * parentheses, which JavaScript reads the same way. GitHub compares strings ignoring case, so every string literal and
 * context string is read in lower case; a string the expression selects comes back in lower case too.
 */
function evaluate(expression: string, context: Record<string, unknown>): unknown {
  const script = expression.trim().replace(/^\$\{\{([\s\S]*)\}\}$/u, '$1')
    .replace(/'([^']*)'/gu, (_literal, text: string) => `'${text.toLowerCase()}'`)
    .replaceAll(' == ', ' === ').replaceAll(' != ', ' !== ')
  const values = Object.fromEntries(Object.entries(context).map(([key, value]) => [key, lowered(value)]))
  return runInNewContext(script, { fromJSON: JSON.parse, ...values }, { timeout: 1000 })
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

  it('runs every other job on a hosted runner: an allow-list of the runners each expression can select here', () => {
    // GitHub routes a job by any label, so the check names the runners allowed, not the labels refused.
    const allowed = (name: string) => name === 'expected-filenames.yml' ? ['ubuntu-latest', 'blacksmith-4vcpu-ubuntu-2404'] : ['ubuntu-latest']
    const settings = ['', 'selfhosted', 'blacksmith', 'delorun', '["self-hosted","delorun"]', '{"group":"delorun"}']
    for (const name of workflowFiles(workflowDirectory).filter(file => file !== 'checks.yml')) {
      const jobs = record(loadWorkflow(readFileSync(join(workflowDirectory, name), 'utf8'), name).jobs, `${name} jobs`)
      for (const [key, value] of Object.entries(jobs)) {
        const job = record(value, `${name} ${key}`)
        expect(job, `${name} ${key} calls a reusable workflow`).not.toHaveProperty('uses')
        const runsOn = job['runs-on']
        expect(typeof runsOn, `${name} ${key} runs-on is a string`).toBe('string')
        const text = String(runsOn)
        expect(text, `${name} ${key} picks its runner from a matrix`).not.toMatch(/\bmatrix\b/u)
        // A repository variable may only be compared with a literal; it never supplies the runner itself.
        expect(text.replace(/\bvars\.[A-Z0-9_]+ == '[^']*'/gu, ''), `${name} ${key} takes its runner from a variable`).not.toMatch(/\bvars\b/u)
        const event = { pull_request: { user: { login: 'someone' } } }
        for (const setting of settings) {
          const vars = new Proxy({}, { get: () => setting, has: () => true })
          const selected = text.startsWith('${{') ? evaluate(text, { github: { repository: 'TwickaS/delorun', event }, vars }) : text
          expect(allowed(name), `${name} ${key} with every variable '${setting}'`).toContain(selected)
        }
      }
    }
  })

  it('refuses an expression that reads context the spec does not model', () => {
    const context = { github: { repository: 'TwickaS/delorun' } }
    expect(evaluate("${{ github.repository == 'twickas/delorun' && 'self-hosted' || 'ubuntu-latest' }}", context)).toBe('self-hosted')
    expect(() => evaluate("${{ github.repository_owner == 'twickas' && 'self-hosted' || 'ubuntu-latest' }}", context)).toThrow(/repository_owner/u)
    // The expression runs in its own realm, so its ReferenceError is matched by message, not by class.
    expect(() => evaluate("${{ runner.os == 'linux' && 'self-hosted' || 'ubuntu-latest' }}", context)).toThrow(/runner is not defined/u)
    expect(() => evaluate("${{ github['repository_owner'] == 'twickas' && 'self-hosted' || 'ubuntu-latest' }}", context)).toThrow(/repository_owner/u)
  })

  it('refuses an expression that calls a function the spec does not model', () => {
    const context = { github: { repository: 'TwickaS/delorun' } }
    for (const call of ["contains(github.repository, 'delorun')", "startsWith(github.repository, 'twickas')", "endsWith(github.repository, 'delorun')", "format('{0}', github.repository) == 'twickas/delorun'", "join(github.repository) == 'twickas/delorun'", 'toJSON(github)', "hashFiles('**') != ''", 'success()', 'always()', 'failure()', 'cancelled()']) {
      expect(() => evaluate(`\${{ ${call} && 'self-hosted' || 'ubuntu-latest' }}`, context), call).toThrow(/is not defined/u)
    }
  })

  it('skips a run from a fork or from Dependabot that leaves the job as it is', () => {
    const guard = checksJob().if
    expect(guard).toBe([
      'github.event.pull_request.head.repo.full_name == github.repository',
      "&& github.event.pull_request.user.login != 'dependabot[bot]'",
      "&& github.actor != 'dependabot[bot]'",
    ].join(' '))
    const context = (headRepository: string, author: string, actor: string) => ({
      github: { repository: 'TwickaS/delorun', actor, event: { pull_request: { head: { repo: { full_name: headRepository } }, user: { login: author } } } },
    })
    expect(evaluate(String(guard), context('TwickaS/delorun', 'a-maintainer', 'a-maintainer'))).toBe(true)
    expect(evaluate(String(guard), context('someone/delorun', 'someone', 'someone'))).toBe(false)
    expect(evaluate(String(guard), context('twickas/DELORUN', 'a-maintainer', 'a-maintainer'))).toBe(true)
    expect(evaluate(String(guard), context('TwickaS/delorun', 'Dependabot[bot]', 'a-maintainer'))).toBe(false)
    expect(evaluate(String(guard), context('TwickaS/delorun', 'dependabot[bot]', 'a-maintainer'))).toBe(false)
    expect(evaluate(String(guard), context('TwickaS/delorun', 'a-maintainer', 'dependabot[bot]'))).toBe(false)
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
