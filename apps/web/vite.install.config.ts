/**
 * The shell's build in an install (#326): run `vite build --config vite.install.config.ts` from this package's folder
 * in the writable copy that `delorun changes edit-harness` makes, after an edit to the shell. It builds the studio page
 * alone, with the shared configuration ([vite.shared.ts](./vite.shared.ts)) and the public build values the release's
 * own build recorded (`.dsh-build/client-build-defines.json`), so the rebuilt page keeps what the release's page was
 * built with, such as its title. It leaves out what only the repository has: the worker preview, which the release
 * does not ship, and the product bundle's isolation check, which reads the repository's packages.
 *
 * Each workspace package resolves through its exports to its built `lib/`, so an edit there or under this package's
 * `src/`, `index.html` or `public/` rebuilds; an edit to a package's `src/` needs that package's own build, which an
 * install does not carry.
 * @module @deepseek-ai/dsh-web-frontend/vite.install.config
 */
import { existsSync, readFileSync } from 'node:fs'
import { defineConfig } from 'vite'
import { CLIENT_DEFINES_RECORD, shellConfig } from './vite.shared.ts'

/**
 * The public build values the release's build recorded.
 * @returns the `define` expressions.
 * @throws when the record is missing or is not an object of strings.
 */
function recordedDefines(): Record<string, string> {
  if (!existsSync(CLIENT_DEFINES_RECORD)) throw new Error(`vite: ${CLIENT_DEFINES_RECORD} is missing; the release's build records it, and the shell cannot be rebuilt without it`)
  const record: unknown = JSON.parse(readFileSync(CLIENT_DEFINES_RECORD, 'utf8'))
  if (typeof record !== 'object' || record === null || Array.isArray(record) || !Object.values(record).every(value => typeof value === 'string')) {
    throw new Error(`vite: ${CLIENT_DEFINES_RECORD} is not an object of define expressions`)
  }
  return record as Record<string, string>
}

const defines = recordedDefines()
const title = defines['process.env.DSH_CLIENT_TITLE']

export default defineConfig(shellConfig({
  title: title === undefined ? undefined : String(JSON.parse(title)),
  defines,
  inputs: {},
  plugins: [],
}))
