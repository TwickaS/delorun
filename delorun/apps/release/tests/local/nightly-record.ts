/**
 * The record a nightly cut keeps beside the timestamp signer's state while a nightly it began signing has not passed
 * its verify step, read and written by its path, and `cut-nightly.ts --reverify` run through the command's own `main`.
 * The specs reach both this way, so that against a command without the record they fail on what the command does, not
 * on an import.
 *
 * @module @delorun/release/tests/local/nightly-record
 */
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { vi } from 'vitest'
import { main } from '../../scripts/cut-nightly.ts'

/** A record as the cut writes it. */
export interface NightlyRecord {
  readonly schema: string
  readonly version: string
  readonly commit: string
  readonly notesSha256: string | null
  readonly at: string
}

/**
 * Where the cut keeps the record.
 * @param state - the timestamp signer's state file.
 * @returns the record's path.
 */
export function recordPath(state: string): string {
  return `${state}.unverified.json`
}

/**
 * The record beside a signer state.
 * @param state - the timestamp signer's state file.
 * @returns the record, or undefined when there is none.
 */
export function readRecord(state: string): NightlyRecord | undefined {
  const path = recordPath(state)
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) as NightlyRecord : undefined
}

/**
 * The permission bits of the record.
 * @param state - the timestamp signer's state file.
 * @returns them, such as `0o600`.
 */
export function recordMode(state: string): number {
  return statSync(recordPath(state)).mode & 0o777
}

/**
 * Write a record as a cut that began signing a nightly would.
 * @param state - the timestamp signer's state file.
 * @param record - the nightly it names.
 * @param record.version - the version.
 * @param record.commit - the commit.
 */
export function writeRecord(state: string, record: { readonly version: string, readonly commit: string }): void {
  writeFileSync(recordPath(state), `${JSON.stringify({ schema: 'delorun.nightly-unverified/1', ...record, notesSha256: null, at: '2026-12-01T00:00:00.000Z' })}\n`, { mode: 0o600 })
}

/**
 * Run `cut-nightly.ts --reverify` through the command's `main`.
 * @param args - the request.
 * @param args.version - the nightly to verify again.
 * @param args.channel - the channel folder.
 * @param args.state - the timestamp signer's state file.
 * @param args.roots - the nightly root chain, oldest first.
 * @returns the exit code and every line the command printed.
 */
export async function reverify(args: { readonly version: string, readonly channel: string, readonly state: string, readonly roots: readonly string[] }): Promise<{ readonly code: number, readonly lines: string[] }> {
  const lines: string[] = []
  const log = vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)) })
  const error = vi.spyOn(console, 'error').mockImplementation((line: unknown) => { lines.push(String(line)) })
  try {
    const code = await main(['--reverify', '--version', args.version, '--channel', args.channel, '--state', args.state, ...args.roots.flatMap(root => ['--root', root])])
    return { code, lines }
  } finally {
    log.mockRestore()
    error.mockRestore()
  }
}
