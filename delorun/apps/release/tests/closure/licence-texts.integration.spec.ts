/**
 * The closure's `THIRD_PARTY_LICENSES.md`: every shipped package's own licence files, the SPDX text of its declared
 * licence when it publishes none, a refusal for a package with neither, and the committed SPDX texts covering every
 * licence the licence gate allows.
 */
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { listStagedTree } from '../../src/closure/tree.ts'
import { declaredLicenceIds, installedPackageDirectories, LICENCE_TEXTS_FILE, licenceTexts, manifestAuthor, NOTICES_FILE, renderLicenceTexts, shippedRowsOfNotices, SPDX_TEXTS_DIR, writeLicenceTexts } from '../../src/closure/licence-texts.ts'
import { scratch } from '../support.ts'

const REPO = fileURLToPath(new URL('../../../../../', import.meta.url))

/**
 * Write a package directory.
 * @param dir - where.
 * @param manifest - its `package.json`.
 * @param files - other files, by name.
 */
function writePackage(dir: string, manifest: Record<string, unknown>, files: Record<string, string> = {}): void {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest))
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text)
}

/**
 * The notices file with a shipped-package table of the given rows.
 * @param rows - `[name, version, licence]` each.
 * @returns the file's text.
 */
function noticesWith(rows: readonly (readonly [string, string, string])[]): string {
  const table = rows.map(([name, version, licence]) => `| [\`${name}\`](https://www.npmjs.com/package/${name}/v/${version}) | ${version} | ${licence} |`)
  return `# Third-Party Notices\n\n## Shipped npm packages\n\nText.\n\n| Package | Version | License |\n| --- | --- | --- |\n${table.join('\n')}\n\n## Chrome DevTools frontend\n\n| [\`not-shipped\`](x) | 1.0.0 | MIT |\n`
}

describe('licenceTexts', () => {
  it('takes a package\'s own files, the SPDX text with the manifest\'s author when it has none, and refuses a licence without a text', (test) => {
    const root = scratch(test)
    const modules = join(root, 'node_modules')
    const spdx = join(root, 'spdx')
    mkdirSync(spdx)
    writeFileSync(join(spdx, 'MIT.txt'), 'MIT License text\n')
    writePackage(join(modules, 'with-file'), { name: 'with-file', version: '1.0.0', license: 'MIT' }, { 'LICENSE.md': 'Copyright (c) Someone\n', 'NOTICE': 'Notice\n', 'README.md': 'not a licence' })
    writePackage(join(modules, '@scope/bare'), { name: '@scope/bare', version: '2.0.0', license: 'MIT', author: { name: 'Ada', email: 'ada@example.org' } })
    writePackage(join(modules, 'with-file', 'node_modules', 'nested'), { name: 'nested', version: '0.1.0', license: '(MIT OR Unknown-1.0)' })
    const dirs = installedPackageDirectories(modules)
    expect([...dirs.keys()].sort()).toEqual(['@scope/bare@2.0.0', 'nested@0.1.0', 'with-file@1.0.0'])
    const rows = [
      { name: 'with-file', version: '1.0.0', license: 'MIT' },
      { name: '@scope/bare', version: '2.0.0', license: 'MIT' },
      { name: 'nested', version: '0.1.0', license: '(MIT OR Unknown-1.0)' },
      { name: 'other-platform', version: '1.0.0', license: 'MIT' },
      { name: 'missing', version: '1.0.0', license: 'MIT' },
    ]
    const { licences, problems } = licenceTexts(rows, dirs, new Set(['other-platform@1.0.0']), spdx)
    expect(licences.map(licence => licence.id)).toEqual(['@scope/bare@2.0.0', 'with-file@1.0.0'])
    expect(licences[1]?.texts).toEqual([{ title: 'LICENSE.md', text: 'Copyright (c) Someone\n' }, { title: 'NOTICE', text: 'Notice\n' }])
    expect(licences[0]?.texts).toEqual([{ title: 'MIT, from the SPDX License List 3.29.0: the package carries no licence file; its manifest names Ada <ada@example.org> as its author', text: 'MIT License text\n' }])
    expect(problems).toEqual([
      `nested@0.1.0: carries no licence file, and ${SPDX_TEXTS_DIR} has no text for Unknown-1.0; add it from the SPDX License List 3.29.0`,
      'missing@1.0.0: not installed, so its licence text cannot be read; run pnpm install',
    ])
  })

  it('reads the ids of an SPDX expression and the author of a manifest', () => {
    expect(declaredLicenceIds('MIT')).toEqual(['MIT'])
    expect(declaredLicenceIds('(MIT OR Apache-2.0) AND MIT')).toEqual(['MIT', 'Apache-2.0'])
    expect(declaredLicenceIds('GPL-2.0+ WITH Classpath-exception-2.0')).toEqual(['GPL-2.0'])
    expect(declaredLicenceIds('SEE LICENSE IN LICENSE.md')).toBeUndefined()
    expect(declaredLicenceIds('')).toBeUndefined()
    expect(declaredLicenceIds('MIT AND')).toBeUndefined()
    expect(declaredLicenceIds('(MIT')).toBeUndefined()
    expect(manifestAuthor({ author: ' Bo ' })).toBe('Bo')
    expect(manifestAuthor({ author: { name: 'Cy' } })).toBe('Cy')
    expect(manifestAuthor({})).toBeUndefined()
  })
})

describe('renderLicenceTexts', () => {
  it('writes each set of texts once, under every package it belongs to, in a fence no text can close', () => {
    const text = renderLicenceTexts([
      { id: 'a@1.0.0', texts: [{ title: 'LICENSE', text: 'Same\n' }] },
      { id: 'b@1.0.0', texts: [{ title: 'LICENSE', text: 'Same\n' }] },
      { id: 'c@1.0.0', texts: [{ title: 'LICENSE', text: 'Has ``` in it' }] },
    ])
    expect(text).toContain('## `a@1.0.0`, `b@1.0.0`\n\n### LICENSE\n\n```text\nSame\n```\n')
    expect(text).toContain('## `c@1.0.0`\n\n### LICENSE\n\n````text\nHas ``` in it\n````\n')
    expect(text.match(/Same/gu)).toHaveLength(1)
  })
})

describe('shippedRowsOfNotices', () => {
  it('reads only the shipped-package table', () => {
    expect(shippedRowsOfNotices(noticesWith([['a', '1.0.0', 'MIT'], ['@s/b', '2.0.0-rc.1', 'MIT AND MPL-2.0']]))).toEqual([
      { name: 'a', version: '1.0.0', license: 'MIT' },
      { name: '@s/b', version: '2.0.0-rc.1', license: 'MIT AND MPL-2.0' },
    ])
    expect(() => shippedRowsOfNotices('# Notices\n')).toThrow(/no "## Shipped npm packages" section/u)
    expect(() => shippedRowsOfNotices(noticesWith([]))).toThrow(/lists no package/u)
  })

  it('reads the committed notices, which list hundreds of shipped packages', () => {
    expect(shippedRowsOfNotices(readFileSync(join(REPO, NOTICES_FILE), 'utf8')).length).toBeGreaterThan(100)
  })
})

describe('the committed SPDX texts', () => {
  it('cover every licence the licence gate allows but Python-2.0', () => {
    // Python-2.0's text holds postal addresses, which gates:personal-data refuses in an added line; a package that
    // declares it must publish its own licence file, and generated:notices refuses one that does not.
    const allowed = (JSON.parse(readFileSync(join(REPO, 'delorun/apps/tools/src/checks/gates/licence.allowlist.json'), 'utf8')) as { licences: string[] }).licences
    const texts = readdirSync(join(REPO, SPDX_TEXTS_DIR)).map(name => name.replace(/\.txt$/u, ''))
    expect(allowed.filter(id => !texts.includes(id))).toEqual(['Python-2.0'])
  })
})

describe('writeLicenceTexts', () => {
  it('writes the texts and a copy of the notices at the stage root, where the file list includes them, never over a file', async (test) => {
    const root = scratch(test)
    const source = join(root, 'source')
    const stage = join(root, 'stage')
    const modules = join(stage, 'app', 'node_modules')
    writePackage(join(source, 'node_modules', '.pnpm', 'bundled@1.0.0', 'node_modules', 'bundled'), { name: 'bundled', version: '1.0.0', license: 'ISC' }, { LICENSE: 'ISC text of bundled\n' })
    writePackage(join(modules, 'platform-build'), { name: 'platform-build', version: '3.0.0', license: 'MIT' }, { LICENCE: 'MIT text of the platform build\n' })
    mkdirSync(join(source, SPDX_TEXTS_DIR), { recursive: true })
    writeFileSync(join(source, NOTICES_FILE), noticesWith([['bundled', '1.0.0', 'ISC'], ['platform-build', '3.0.0', 'MIT'], ['other-build', '3.0.0', 'MIT']]))
    const platformBuilds = new Set(['platform-build@3.0.0', 'other-build@3.0.0'])
    const [texts] = await writeLicenceTexts(stage, modules, source, platformBuilds)
    const written = readFileSync(texts ?? '', 'utf8')
    expect(written).toContain('## `bundled@1.0.0`\n\n### LICENSE\n\n```text\nISC text of bundled\n```')
    expect(written).toContain('## `platform-build@3.0.0`\n\n### LICENCE\n\n```text\nMIT text of the platform build\n```')
    expect(written).not.toContain('other-build')
    expect(readFileSync(join(stage, NOTICES_FILE), 'utf8')).toBe(readFileSync(join(source, NOTICES_FILE), 'utf8'))
    const listed = (await listStagedTree(stage, 'linux-x64')).map(file => file.path)
    expect(listed).toEqual(expect.arrayContaining([LICENCE_TEXTS_FILE, NOTICES_FILE]))
    await expect(writeLicenceTexts(stage, modules, source, platformBuilds)).rejects.toThrow(/EEXIST/u)
  })

  it('refuses the build when a shipped package has no licence text', async (test) => {
    const root = scratch(test)
    const source = join(root, 'source')
    const stage = join(root, 'stage')
    mkdirSync(stage)
    writePackage(join(source, 'node_modules', '.pnpm', 'bare@1.0.0', 'node_modules', 'bare'), { name: 'bare', version: '1.0.0', license: 'MIT' })
    mkdirSync(join(source, SPDX_TEXTS_DIR), { recursive: true })
    writeFileSync(join(source, NOTICES_FILE), noticesWith([['bare', '1.0.0', 'MIT']]))
    await expect(writeLicenceTexts(stage, join(stage, 'app', 'node_modules'), source, new Set())).rejects.toThrow(/bare@1\.0\.0: carries no licence file, and .* has no text for MIT/u)
    expect(readdirSync(stage)).toEqual([])
  })
})
