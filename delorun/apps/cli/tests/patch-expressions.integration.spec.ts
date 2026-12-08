/**
 * A profile patch that upstream's configuration editor wrote keeps its `!!js` expressions through Delorun's own patch
 * writers. Over a booted Host with upstream's configuration editor and Settings service, saving one setting of a row
 * whose inherited config holds an expression restates the whole row in the profile's patch, the expression as `!!js`;
 * setup's writers then rewrite that file, and the expression must stay one. Before the writers edited the file as a
 * YAML document, they turned it into a plain string, which upstream then took literally.
 */
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { boot, initProfile, readProfilePatches, type ProfileContext } from '@deepseek-ai/dsh-app-boot'
import ConfigEditor from '@deepseek-ai/dsh-config-editor'
import { createLaunchEnvironmentSnapshot, DSH_LAUNCH_ENVIRONMENT_KEY } from '@deepseek-ai/dsh-launch-environment'
import Settings from '@deepseek-ai/dsh-settings'
import { HomeAuthService } from '@delorun/home-auth'
import { setPatchRow, writeMayAskAt } from '@delorun/setup-apply'

let home: string
let profile: ProfileContext
let ctx: Context

beforeEach(async () => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'delorun-patch-expressions-')))
  const dir = join(home, 'profiles', 'default')
  initProfile(dir, ['test-bundle'])
  const bundle = join(dir, 'node_modules', 'test-bundle')
  mkdirSync(bundle, { recursive: true })
  writeFileSync(join(home, 'package.json'), '{"name":"test-installation"}\n')
  writeFileSync(join(bundle, 'package.json'), JSON.stringify({ name: 'test-bundle', version: '1.0.0', dsh: { bundle: { patch: 'cordis.patch.yml' } } }))
  writeFileSync(join(bundle, 'cordis.patch.yml'), [
    '- insert:',
    '    - id: config-editor',
    '      name: "cordis:editor"',
    '    - id: settings',
    '      name: "cordis:settings"',
    '    - id: delorun-home-auth',
    '      name: "cordis:homeAuth"',
    '      config:',
    `        secretsDirectory: !!js ${JSON.stringify(`${JSON.stringify(join(home, 'secrets'))} + '/home-auth'`)}`,
    '',
  ].join('\n'))
  writeFileSync(join(dir, 'cordis.yml'), '[]\n')
  profile = {
    name: 'default', startedBundles: ['test-bundle'], dir, patchPath: join(dir, 'cordis.patch.yml'),
    installAnchor: join(home, 'package.json'), cwd: home, home, overlays: [], telemetryDisabledEnv: undefined,
  }
  ctx = await boot('default', join(profile.dir, 'cordis.yml'), readProfilePatches('default', profile), (root) => {
    root.provide('profileContext', profile)
    root.provide(DSH_LAUNCH_ENVIRONMENT_KEY, createLaunchEnvironmentSnapshot([{ source: 'process', values: {} }]))
    root.provide('appReady', { onReady: (listener: () => void) => { listener(); return () => {} } })
    root.provide('webServer', { port: 0, register: () => () => {} } as never)
    Object.assign(root.loader.builtins, { editor: ConfigEditor, settings: Settings, homeAuth: HomeAuthService })
  })
  await new Promise<void>((resolve) => { ctx.inject(['homeAuth'], () => { resolve() }) })
})

afterEach(async () => {
  await ctx.fiber.dispose()
  rmSync(home, { recursive: true, force: true })
})

describe('a profile patch the configuration editor wrote', () => {
  it('keeps the row\'s !!js expression through setup\'s writers, on the row they write and beside it', async () => {
    await ctx.settings.mutate('delorun-home-auth', [{ op: 'set', path: ['pairing', 'windowMinutes'], value: 10 }])
    // The tag alone: a long temporary path folds the expression's text onto a second line.
    const expression = /^ {4}secretsDirectory: !!js /mu
    expect(readFileSync(profile.patchPath, 'utf8')).toMatch(expression)
    writeMayAskAt(profile.patchPath, 'tailnet')
    setPatchRow(profile.patchPath, { id: 'delorun-preview-flags', config: { flags: { 'some.flag': true } } })
    const written = readFileSync(profile.patchPath, 'utf8')
    expect(written).toMatch(expression)
    expect(written).toContain('windowMinutes: 10')
    expect(written).toContain('mayAskWithoutWindow: tailnet')
    const row = readProfilePatches('default', profile).find(patch => patch.id === 'delorun-home-auth' && patch.config !== undefined)
    expect((row?.config as { secretsDirectory?: unknown } | undefined)?.secretsDirectory).toMatchObject({ __jsExpr: expect.stringContaining('home-auth') as string })
  })
})
