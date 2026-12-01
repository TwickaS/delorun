/**
 * The shell's build in the repository: the shared configuration ([vite.shared.ts](./vite.shared.ts)) with the worker
 * preview's entry, the product bundle's isolation check, and the public build values from the environment. It records
 * those values in `.dsh-build/client-build-defines.json`, which ships with the package, so a rebuild in an install
 * ([vite.install.config.ts](./vite.install.config.ts)) builds with the release's own values.
 * @module @deepseek-ai/dsh-web-frontend/vite.config
 */
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { defineConfig, type Plugin } from 'vite'
import { clientBuildEnvironmentDefines } from '../../scripts/client-build-environment.ts'
import { productWebBundleIsolation } from './product-isolation.ts'
import { CLIENT_DEFINES_RECORD, emitPreviewPage, shellConfig, src } from './vite.shared.ts'

const defines = clientBuildEnvironmentDefines(process.env)

/**
 * Record the public build values a written build used, for a rebuild in an install.
 * @returns the plugin.
 */
function recordClientDefines(): Plugin {
  let write = true
  return {
    name: 'dsh-record-client-defines',
    apply: 'build',
    configResolved(config) { write = config.build.write },
    async closeBundle() {
      if (!write) return
      await mkdir(dirname(CLIENT_DEFINES_RECORD), { recursive: true })
      await writeFile(CLIENT_DEFINES_RECORD, `${JSON.stringify(defines, null, 2)}\n`)
    },
  }
}

export default defineConfig(shellConfig({
  title: process.env.DSH_CLIENT_TITLE,
  defines,
  // Standalone entry, not an index.html script tag: Vite folds every module tag of one page into a single synthetic
  // entry, and only a separate input keeps the shared page chunks bootstrap-free.
  inputs: { bootstrap: src('./src/preview.ts') },
  plugins: [emitPreviewPage(), productWebBundleIsolation(src('../..'), src('.')), recordClientDefines()],
}))
