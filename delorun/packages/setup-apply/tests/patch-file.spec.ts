import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { parse } from 'yaml'
import { readPatchRow, setPatchRow, setPatchRows, setRowFields, type InheritedRow } from '../src/patch-file.ts'

let directory: string

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'delorun-patch-file-'))
})

afterEach(() => {
  rmSync(directory, { recursive: true, force: true })
})

describe('the profile patch', () => {
  it('merges config keys into an existing row and keeps the others', () => {
    const path = join(directory, 'cordis.patch.yml')
    writeFileSync(path, '- id: webserver\n  config:\n    host: 127.0.0.1\n- id: other\n')
    setPatchRow(path, { id: 'webserver', config: { port: 4000 } })
    setPatchRow(path, { id: 'fresh', config: { enabled: true } })
    expect(parse(readFileSync(path, 'utf8'))).toEqual([{ id: 'webserver', config: { host: '127.0.0.1', port: 4000 } }, { id: 'other' }, { id: 'fresh', config: { enabled: true } }])
    writeFileSync(path, '- id: bare\n')
    setPatchRow(path, { id: 'bare', config: { enabled: false } })
    expect(parse(readFileSync(path, 'utf8'))).toEqual([{ id: 'bare', config: { enabled: false } }])
  })

  it('leaves a file that is not a patch list unchanged', () => {
    const path = join(directory, 'cordis.patch.yml')
    writeFileSync(path, 'not: a list\n')
    expect(() => setPatchRow(path, { id: 'a', config: { enabled: true } })).toThrow('is not a patch list')
    writeFileSync(path, '- [unclosed\n')
    expect(() => setPatchRow(path, { id: 'a', config: { enabled: true } })).toThrow('delorun setup: ' + path + ' is not a YAML patch list delorun can read; it was not changed')
    expect(readFileSync(path, 'utf8')).toBe('- [unclosed\n')
    writeFileSync(path, '')
    setPatchRow(path, { id: 'a', config: { enabled: true } })
    expect(parse(readFileSync(path, 'utf8'))).toEqual([{ id: 'a', config: { enabled: true } }])
    // An empty flow list becomes block rows, which a row appended to the file by hand continues.
    writeFileSync(path, '[]\n')
    setPatchRow(path, { id: 'a', config: { enabled: true } })
    expect(readFileSync(path, 'utf8')).toBe('- id: a\n  config:\n    enabled: true\n')
    rmSync(path)
    setPatchRow(path, { id: 'b', config: { enabled: false } })
    expect(parse(readFileSync(path, 'utf8'))).toEqual([{ id: 'b', config: { enabled: false } }])
  })

  it('writes every upstream !!js expression back as an expression, never as the plain string upstream would take literally', () => {
    const path = join(directory, 'cordis.patch.yml')
    writeFileSync(path, [
      '- id: web',
      '  config:',
      '    host: !!js ctx.webStartup.host ?? \'127.0.0.1\'',
      '    port: !!js "ctx.webStartup.port ?? 0"',
      '    hosts:',
      '      - !!js |-',
      '        ctx.a',
      '          ?? ctx.b',
      '',
    ].join('\n'))
    setPatchRow(path, { id: 'delorun-preview-flags', config: { flags: { a: true } } })
    setPatchRows(path, [{ id: 'web', config: { enabled: true } }])
    setRowFields(path, { id: 'web', name: '@bundle/web', config: {} }, { open: false })
    const written = readFileSync(path, 'utf8')
    expect(written).toContain('    host: !!js ctx.webStartup.host ?? \'127.0.0.1\'\n    port: !!js "ctx.webStartup.port ?? 0"\n    hosts:\n      - !!js |-\n        ctx.a\n          ?? ctx.b\n')
    const read: unknown = parse(written, { customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: (source: string) => ({ js: source }) }] })
    expect(read).toEqual([
      { id: 'web', config: { host: { js: 'ctx.webStartup.host ?? \'127.0.0.1\'' }, port: { js: 'ctx.webStartup.port ?? 0' }, hosts: [{ js: 'ctx.a\n  ?? ctx.b' }], enabled: true, open: false } },
      { id: 'delorun-preview-flags', config: { flags: { a: true } } },
    ])
    expect(readPatchRow(path, 'web', 'delorun preview')?.['host']).toBe('ctx.webStartup.host ?? \'127.0.0.1\'')
  })

  it('keeps the comments and the text of every row and value a write leaves alone', () => {
    const path = join(directory, 'cordis.patch.yml')
    const untouched = [
      '# The person\'s own notes on this profile.',
      '- id: web # the studio',
      '  config:',
      '    # Where the studio listens.',
      '    host: !!js ctx.webStartup.host ?? \'127.0.0.1\'',
      '    port: 4000 # chosen by hand',
      '- id: other',
      '  config: { keep: "as written" }',
    ].join('\n')
    writeFileSync(path, `${untouched}\n`)
    setPatchRows(path, [{ id: 'delorun-preview-flags', config: { flags: { a: true } } }, { id: 'web', config: { enabled: true } }])
    expect(readFileSync(path, 'utf8')).toBe(`${untouched.replace('# chosen by hand', '# chosen by hand\n    enabled: true')}\n- id: delorun-preview-flags\n  config:\n    flags:\n      a: true\n`)
  })

  it('keeps a value\'s tag when a form writes the same expression back, and writes a changed one as the form gives it', () => {
    const path = join(directory, 'cordis.patch.yml')
    writeFileSync(path, '- id: web\n  name: "@bundle/web"\n  config:\n    host: !!js ctx.webStartup.host ?? \'127.0.0.1\' # computed\n    open: true\n')
    const inherited: InheritedRow = { id: 'web', name: '@bundle/web', config: { open: true } }
    setRowFields(path, inherited, { open: false })
    expect(readFileSync(path, 'utf8')).toBe('- id: web\n  name: "@bundle/web"\n  config:\n    host: !!js ctx.webStartup.host ?? \'127.0.0.1\' # computed\n    open: false\n')
    setRowFields(path, inherited, { host: '127.0.0.1' })
    expect(readFileSync(path, 'utf8')).toBe('- id: web\n  name: "@bundle/web"\n  config:\n    host: 127.0.0.1\n    open: false\n')
  })
})

describe('writing the profile patch', () => {
  it('does not write through a link left at the old temporary name, and leaves no temporary file', () => {
    const path = join(directory, 'cordis.patch.yml')
    const victim = join(directory, 'victim.txt')
    writeFileSync(victim, 'keep me')
    symlinkSync(victim, `${path}.tmp`)
    setPatchRow(path, { id: 'a', config: { enabled: true } })
    expect(readFileSync(victim, 'utf8')).toBe('keep me')
    expect(parse(readFileSync(path, 'utf8'))).toEqual([{ id: 'a', config: { enabled: true } }])
    expect(lstatSync(`${path}.tmp`).isSymbolicLink()).toBe(true)
    expect(readdirSync(directory).sort()).toEqual(['cordis.patch.yml', 'cordis.patch.yml.tmp', 'victim.txt'])
  })

  it('writes the file at mode 0600 whatever mode the one it replaces had', () => {
    const path = join(directory, 'cordis.patch.yml')
    writeFileSync(path, '[]\n', { mode: 0o644 })
    setPatchRow(path, { id: 'a', config: { enabled: true } })
    expect(lstatSync(path).mode & 0o777).toBe(0o600)
  })

  it('merges several rows in one replacement, and writes none of them for a file that is not a patch list', () => {
    const path = join(directory, 'cordis.patch.yml')
    writeFileSync(path, '- id: a\n  config:\n    keep: 1\n')
    setPatchRows(path, [{ id: 'a', config: { enabled: true } }, { id: 'b', config: { enabled: false } }])
    expect(parse(readFileSync(path, 'utf8'))).toEqual([{ id: 'a', config: { keep: 1, enabled: true } }, { id: 'b', config: { enabled: false } }])
    writeFileSync(path, 'not: a list\n')
    expect(() => setPatchRows(path, [{ id: 'a', config: { enabled: true } }, { id: 'b', config: { enabled: false } }])).toThrow('is not a patch list')
    expect(readFileSync(path, 'utf8')).toBe('not: a list\n')
    expect(existsSync(`${path}.tmp`)).toBe(false)
  })
})

describe('reading the profile patch', () => {
  it('reads the config of one row, and none for an absent file, row or config', () => {
    const path = join(directory, 'cordis.patch.yml')
    expect(readPatchRow(path, 'webserver', 'delorun doctor')).toBeUndefined()
    writeFileSync(path, '- id: webserver\n  config:\n    port: 4100\n- id: bare\n- plain text row\n')
    expect(readPatchRow(path, 'webserver', 'delorun doctor')).toEqual({ port: 4100 })
    expect(readPatchRow(path, 'bare', 'delorun doctor')).toBeUndefined()
    expect(readPatchRow(path, 'missing', 'delorun doctor')).toBeUndefined()
  })

  it('refuses a file that is not a patch list, with the command\'s name', () => {
    const path = join(directory, 'cordis.patch.yml')
    writeFileSync(path, 'not: a list\n')
    expect(() => readPatchRow(path, 'webserver', 'delorun doctor')).toThrow(`delorun doctor: ${path} is not a patch list`)
    writeFileSync(path, '- [unclosed\n')
    expect(() => readPatchRow(path, 'webserver', 'delorun doctor')).toThrow(`delorun doctor: ${path} is not a YAML patch list delorun can read`)
  })
})

describe('a bundle row in the settings service\'s form', () => {
  const INHERITED: InheritedRow = { id: 'checked', name: '@bundle/checked', config: { enabled: true, intervalHours: 24 } }

  it('restates the inherited config with the field changed, and keeps a field the profile row already set', () => {
    const path = join(directory, 'cordis.patch.yml')
    setRowFields(path, INHERITED, { enabled: false })
    expect(readFileSync(path, 'utf8')).toBe('- id: checked\n  name: "@bundle/checked"\n  config:\n    intervalHours: 24\n    enabled: false\n')
    writeFileSync(path, '- id: checked\n  config:\n    intervalHours: 48\n    enabled: true\n- id: other\n')
    setRowFields(path, INHERITED, { enabled: false })
    expect(parse(readFileSync(path, 'utf8'))).toEqual([{ id: 'checked', config: { intervalHours: 48, enabled: false } }, { id: 'other' }])
  })

  it('leaves no config when the result equals the inherited one, keeping a row that sets other keys and every row it does not target', () => {
    const path = join(directory, 'cordis.patch.yml')
    writeFileSync(path, [
      '- id: checked\n  disabled: false\n  config:\n    enabled: false',
      '- id: checked\n  name: "@bundle/checked"\n  config:\n    intervalHours: 24\n    enabled: false',
      '- id: checked\n  name: "@elsewhere/checked"\n  config:\n    enabled: false',
      '- insert:\n    - id: checked\n      name: "@bundle/checked"',
      '- other',
      '',
    ].join('\n'))
    setRowFields(path, INHERITED, { enabled: true })
    expect(parse(readFileSync(path, 'utf8'))).toEqual([
      { id: 'checked', disabled: false },
      { id: 'checked', name: '@elsewhere/checked', config: { enabled: false } },
      { insert: [{ id: 'checked', name: '@bundle/checked' }] },
      'other',
    ])
  })
})
