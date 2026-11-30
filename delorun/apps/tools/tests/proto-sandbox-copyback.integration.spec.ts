// Stage 2 `sandbox` groundwork (proto/sandbox-copyback, never main): the copy-back's denial tests. Each plants what a
// hostile build could leave in its output and checks the copy-back refuses it and leaves nothing behind. Every target
// is a planted stand-in in a throwaway folder; nothing here opens a real credential.
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { copyBack, CopyBackRefused, type CopyBackRefusal } from '../src/proto/sandbox-copyback/copy-back.ts'

let base: string
let out: string
let to: string
let outside: string

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'delorun-copyback-'))
  out = join(base, 'copy', 'dist')
  to = join(base, 'built', 'abc123')
  outside = join(base, 'outside')
  mkdirSync(out, { recursive: true })
  mkdirSync(join(base, 'built'))
  mkdirSync(outside)
  writeFileSync(join(outside, 'canary'), 'delorun-copyback-canary: a fake secret planted by the test\n')
})

afterEach(() => {
  rmSync(base, { recursive: true, force: true })
})

function refusal(fn: () => unknown): { code: CopyBackRefusal; path: string } {
  try {
    fn()
  } catch (error) {
    if (error instanceof CopyBackRefused) return { code: error.code, path: error.path }
    throw error
  }
  throw new Error('expected a refusal')
}

/** Nothing at the destination and no staging folder left beside it. */
function leftNothing(): void {
  expect(existsSync(to)).toBe(false)
  expect(readdirSync(join(base, 'built'))).toEqual([])
}

describe('copyBack', () => {
  it('copies files, folders and links that stay inside the output', () => {
    mkdirSync(join(out, 'lib', 'deep'), { recursive: true })
    writeFileSync(join(out, 'index.js'), 'export {}\n')
    writeFileSync(join(out, 'lib', 'deep', 'a.js'), 'a\n')
    writeFileSync(join(out, 'run.sh'), '#!/bin/sh\n')
    chmodSync(join(out, 'run.sh'), 0o755)
    symlinkSync('lib/deep/a.js', join(out, 'alias.js'))
    symlinkSync('../lib/deep', join(out, 'lib', 'self'))
    const report = copyBack({ from: out, to })
    expect(report).toEqual({ files: 3, directories: 2, links: 2, bytes: 'export {}\n'.length + 2 + '#!/bin/sh\n'.length })
    expect(readFileSync(join(to, 'alias.js'), 'utf8')).toBe('a\n')
    expect(readlinkSync(join(to, 'lib', 'self'))).toBe('../lib/deep')
    expect(statSync(join(to, 'run.sh')).mode & 0o7777).toBe(0o755)
    expect(statSync(join(to, 'index.js')).mode & 0o7777).toBe(0o644)
  })

  it('refuses an absolute link to a file outside', () => {
    symlinkSync(join(outside, 'canary'), join(out, 'key'))
    expect(refusal(() => copyBack({ from: out, to }))).toEqual({ code: 'LINK_ABSOLUTE', path: 'key' })
    leftNothing()
  })

  it('refuses a relative link that climbs out of the output', () => {
    mkdirSync(join(out, 'sub'))
    symlinkSync('../../../outside/canary', join(out, 'sub', 'key'))
    expect(refusal(() => copyBack({ from: out, to }))).toEqual({ code: 'LINK_OUTSIDE', path: 'sub/key' })
    leftNothing()
  })

  it('refuses a link to a folder outside, without walking into it', () => {
    symlinkSync('../../outside', join(out, 'everything'))
    expect(refusal(() => copyBack({ from: out, to }))).toEqual({ code: 'LINK_OUTSIDE', path: 'everything' })
    leftNothing()
  })

  it('refuses a chain of links that passes the lexical test but escapes when resolved', () => {
    // a/b/up -> ../.. is the output root; a/esc -> b/up/../.. reads as `a` lexically but resolves above the root.
    mkdirSync(join(out, 'a', 'b'), { recursive: true })
    symlinkSync('../..', join(out, 'a', 'b', 'up'))
    symlinkSync('b/up/../..', join(out, 'a', 'esc'))
    expect(refusal(() => copyBack({ from: out, to }))).toEqual({ code: 'LINK_OUTSIDE', path: 'a/esc' })
    leftNothing()
  })

  it('refuses a dangling link', () => {
    symlinkSync('missing/../x', join(out, 'dangling'))
    expect(refusal(() => copyBack({ from: out, to }))).toEqual({ code: 'LINK_DANGLING', path: 'dangling' })
    leftNothing()
  })

  it('refuses an output root that is a link, or sits under one', () => {
    const real = join(base, 'copy', 'real-dist')
    mkdirSync(real)
    symlinkSync(real, join(base, 'copy', 'linked-dist'))
    expect(refusal(() => copyBack({ from: join(base, 'copy', 'linked-dist'), to }))).toEqual({ code: 'ROOT_UNDER_LINK', path: '.' })
    mkdirSync(join(real, 'inner'))
    expect(refusal(() => copyBack({ from: join(base, 'copy', 'linked-dist', 'inner'), to }))).toEqual({ code: 'ROOT_UNDER_LINK', path: '.' })
    leftNothing()
  })

  it('refuses a FIFO and a socket', () => {
    expect(spawnSync('mkfifo', [join(out, 'pipe')], { timeout: 10_000 }).status).toBe(0)
    expect(refusal(() => copyBack({ from: out, to }))).toEqual({ code: 'SPECIAL_FILE', path: 'pipe' })
    rmSync(join(out, 'pipe'))
    // A socket file, bound and never listened on.
    expect(spawnSync('python3', ['-c', 'import socket,sys; socket.socket(socket.AF_UNIX).bind(sys.argv[1])', join(out, 'sock')], { timeout: 10_000 }).status).toBe(0)
    expect(lstatSync(join(out, 'sock')).isSocket()).toBe(true)
    expect(refusal(() => copyBack({ from: out, to }))).toEqual({ code: 'SPECIAL_FILE', path: 'sock' })
    leftNothing()
  })

  it('copies a hard-linked file as a new file, so writes to the copy never reach the source', () => {
    linkSync(join(outside, 'canary'), join(out, 'shared'))
    copyBack({ from: out, to })
    expect(statSync(join(to, 'shared')).ino).not.toBe(statSync(join(outside, 'canary')).ino)
    expect(statSync(join(to, 'shared')).nlink).toBe(1)
    writeFileSync(join(to, 'shared'), 'changed\n')
    expect(readFileSync(join(outside, 'canary'), 'utf8')).toContain('delorun-copyback-canary')
  })

  it('drops setuid, setgid and sticky bits', () => {
    writeFileSync(join(out, 'tool'), '#!/bin/sh\n')
    chmodSync(join(out, 'tool'), 0o6755)
    copyBack({ from: out, to })
    expect(statSync(join(to, 'tool')).mode & 0o7777).toBe(0o755)
  })

  it('refuses an existing destination, even a link', () => {
    symlinkSync(outside, to)
    expect(refusal(() => copyBack({ from: out, to }))).toEqual({ code: 'DESTINATION_EXISTS', path: '.' })
    expect(readdirSync(outside)).toEqual(['canary'])
  })

  it('stops at the entry and byte limits', () => {
    for (let i = 0; i < 5; i++) writeFileSync(join(out, `f${i}`), 'x'.repeat(100))
    expect(refusal(() => copyBack({ from: out, to, maxEntries: 3 })).code).toBe('TOO_LARGE')
    expect(refusal(() => copyBack({ from: out, to, maxBytes: 250 })).code).toBe('TOO_LARGE')
    leftNothing()
  })
})
