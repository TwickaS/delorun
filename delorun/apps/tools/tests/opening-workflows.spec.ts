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

const checksPath = join(workflowDirectory, 'checks.yml')
const checksText = readFileSync(checksPath, 'utf8')

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function record(value: unknown, what: string): Record<string, unknown> {
  if (!isRecord(value)) throw new TypeError(`${what} must be a mapping`)
  return value
}

function checksWorkflow(): Record<string, unknown> {
  return record(yaml.load(checksText), 'checks.yml')
}

function checksJob(): Record<string, unknown> {
  const jobs = record(checksWorkflow().jobs, 'checks.yml jobs')
  return record(jobs.merge, 'the merge job')
}

function checksSteps(): Record<string, unknown>[] {
  const steps = checksJob().steps
  if (!Array.isArray(steps)) throw new TypeError('the merge job must list steps')
  return steps.map((step, index) => record(step, `step ${String(index)}`))
}

/** Evaluate a GitHub expression that only compares context values with `==`. GitHub compares strings ignoring case, which changes nothing here: no two accounts' names differ only in case. */
function evaluateGuard(expression: string, context: Record<string, unknown>): unknown {
  return runInNewContext(expression.replaceAll(' == ', ' === '), context, { timeout: 1000 })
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
    expect(job.name).toBe('checks / merge')
    expect(job['runs-on']).toEqual(['self-hosted', 'linux', 'x64', 'delorun'])
    expect(job).not.toHaveProperty('container')
    expect(job).not.toHaveProperty('uses')
    expect(job).not.toHaveProperty('strategy')
  })

  it('skips a pull request from a fork at job level, before any step reaches the runner', () => {
    const guard = checksJob().if
    expect(guard).toBe('github.event.pull_request.head.repo.full_name == github.repository')
    if (typeof guard !== 'string') throw new TypeError('the guard must be a string')
    const event = (fullName: string) => ({ pull_request: { head: { repo: { full_name: fullName } } } })
    expect(evaluateGuard(guard, { github: { repository: 'TwickaS/delorun', event: event('TwickaS/delorun') } })).toBe(true)
    expect(evaluateGuard(guard, { github: { repository: 'TwickaS/delorun', event: event('someone/delorun') } })).toBe(false)
  })

  it('checks out the pull request head with full history and leaves no credential behind', () => {
    const checkout = checksSteps()[0]!
    expect(checkout.uses).toMatch(/^actions\/checkout@[0-9a-f]{40}$/u)
    expect(checkout.with).toEqual({ 'ref': '${{ github.event.pull_request.head.sha }}', 'fetch-depth': 0, 'persist-credentials': false })
  })

  it('pins every action by full commit sha', () => {
    const actions = checksSteps().flatMap(step => typeof step.uses === 'string' ? [step.uses] : [])
    expect(actions.length).toBeGreaterThan(0)
    for (const uses of actions) expect(uses).toMatch(/^[a-z0-9-]+\/[a-z0-9-]+@[0-9a-f]{40}$/u)
  })

  it('reads no secret and passes no token', () => {
    const parsed = JSON.stringify(checksWorkflow())
    expect(parsed).not.toMatch(/secrets\./u)
    expect(parsed).not.toMatch(/github\.token/u)
    expect(parsed).not.toMatch(/GITHUB_TOKEN/u)
    expect(checksJob().env).toEqual({ TMPDIR: '/tmp' })
    expect(checksWorkflow()).not.toHaveProperty('env')
    for (const step of checksSteps()) {
      expect(step).not.toHaveProperty('env')
      if (isRecord(step.with)) expect(Object.keys(step.with).filter(key => /token|key|password|secret/iu.test(key))).toEqual([])
    }
  })

  it('puts no expression inside a shell script', () => {
    for (const step of checksSteps()) if (typeof step.run === 'string') expect(step.run, String(step.name)).not.toContain('${{')
  })

  it('runs the merge tier, which takes its slots through the checks queue, and sets nothing that steers the queue', () => {
    const runs = checksSteps().flatMap(step => typeof step.run === 'string' ? [step.run.trim()] : [])
    const checks = runs.filter(run => run.includes('run-checks.ts'))
    expect(checks).toHaveLength(1)
    expect(checks[0]!.split('\n').at(-1)).toBe('exec node_modules/.bin/tsx delorun/apps/tools/src/run-checks.ts --changed --base origin/main --tier merge')
    for (const run of runs) {
      expect(run).not.toMatch(/(?:export\s+|^|\s)DELORUN_[A-Z_]*=/mu)
      expect(run).not.toMatch(/--(?:preflight|no-cache|skip|only)\b/u)
    }
    const timeout = checksJob()['timeout-minutes']
    expect(typeof timeout).toBe('number')
    expect(timeout).toBeGreaterThan(LONGEST_MERGE_TIER_MINUTES)
  })

  it("shares the account's checks queue: the same temporary directory, and a warning when a budget setting is unset", () => {
    expect(record(checksJob().env, 'job env').TMPDIR).toBe('/tmp')
    const queueStep = checksSteps().find(step => typeof step.run === 'string' && step.run.includes('DELORUN_CHECKS_SLOTS'))
    expect(queueStep, 'a step checks the queue settings').toBeDefined()
    const script = String(queueStep!.run)
    expect(script).toContain('for name in DELORUN_CHECKS_SLOTS DELORUN_CHECKS_MEMORY_GIB DELORUN_CHECKS_DISK_RUNS; do')
    expect(script).toContain('if [ -z "${!name:-}" ]; then echo "::warning::')
  })

  it('makes the run and its checks the first the kernel kills when memory runs out', () => {
    const run = checksSteps().find(step => typeof step.run === 'string' && step.run.includes('run-checks.ts'))
    expect(String(run!.run).trim().split('\n')).toEqual([
      'echo 500 > /proc/self/oom_score_adj || true',
      'exec node_modules/.bin/tsx delorun/apps/tools/src/run-checks.ts --changed --base origin/main --tier merge',
    ])
  })

  it('cancels a superseded run of the same pull request', () => {
    expect(checksWorkflow().concurrency).toEqual({ 'group': 'checks-${{ github.ref }}', 'cancel-in-progress': true })
  })

  it("uploads only the run's report, not the check logs, even when the checks fail", () => {
    const upload = checksSteps().at(-1)!
    expect(upload.uses).toMatch(/^actions\/upload-artifact@[0-9a-f]{40}$/u)
    expect(upload.if).toBe('${{ !cancelled() }}')
    expect(record(upload.with, 'upload inputs').path).toBe('node_modules/.cache/delorun-checks/report.json')
  })
})
