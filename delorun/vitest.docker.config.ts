import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

/**
 * Vitest for Delorun's Docker specs: the `.docker.spec.ts` files under `delorun/apps/*` and `delorun/packages/*`, which run
 * against the Docker engine of the active context. Run it from the repository root with
 * `node_modules/.bin/vitest run --config delorun/vitest.docker.config.ts`. The specs share one engine, so files run
 * one at a time. The check runner sets `DELORUN_DOCKER_SPECS=1` for the lane and declines it while no engine answers; with
 * that variable set a spec fails, naming what to do, where it would otherwise skip for want of an engine or a fixture image.
 * Run by hand without the variable, a spec skips, naming the reason, where no engine answers.
 */

export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  test: {
    name: 'docker',
    include: ['apps/*/tests/**/*.docker.spec.ts', 'packages/*/tests/**/*.docker.spec.ts'],
    exclude: ['**/node_modules/**'],
    fileParallelism: false,
  },
})
