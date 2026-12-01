/**
 * The carry measures' vitest config, for a point's clone that has been installed but not built. A check imports a
 * package by its public name; here `@delorun/<name>` resolves to that package's `src/index.ts`, and upstream packages to
 * their sources through `tsconfig.base.json`'s paths, as Delorun's client specs already resolve them. So a point needs
 * an install and no build. Run from the clone's root: `vitest run --root . --config <this file> <spec>...`.
 *
 * @module @delorun/tools/carry/vitest.carry.config
 */
import { join } from 'node:path'
import tsconfigPaths from 'vite-tsconfig-paths'
import { defineConfig } from 'vitest/config'
import { standardDecoratorPlugin } from '../../../../../vitest.shared.ts'

const ROOT = process.cwd()

/** The config: source resolution for `@delorun/<name>` and upstream packages, and only the `carry-*` checks. */
export default defineConfig({
  root: ROOT,
  // Upstream sources use standard decorators (`@Remote(...)`), which the root config compiles the same way.
  plugins: [standardDecoratorPlugin(), tsconfigPaths({ projects: [join(ROOT, 'tsconfig.base.json')] })],
  resolve: {
    alias: [{ find: /^@delorun\/([^/]+)$/u, replacement: join(ROOT, 'delorun/packages/$1/src/index.ts') }],
  },
  test: {
    include: ['**/tests/**/carry-*.spec.ts'],
    testTimeout: 60_000,
  },
})
