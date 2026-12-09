import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  computeTranslationPairingRecord,
  parseTranslationPairingRecord,
  renderTranslationPairingRecord,
  translationPairPaths,
  translationPairingRecordDiff,
  type TranslationPairingRecord,
} from '../../../../scripts/translation-pairing-record.ts'
import { gitLineMerge, mergeRecordTexts, rerecordCommand, type TextMerge } from '../src/i18n-record-merge.ts'
import { I18N_RECORD_DRIVER } from '../src/setup-worktree.ts'
import { REPO, runTsx, scratchRepo, type Scratch } from './gates/support.ts'

const DRIVER = join(REPO, 'delorun/apps/tools/src/i18n-record-merge.ts')
const TSX = join(REPO, 'node_modules/.bin/tsx')
/** The driver command that the setup step configures, with absolute paths so that a temporary repository can run it. */
const DRIVER_COMMAND = `${[TSX, DRIVER].map(path => `"${path}"`).join(' ')} %O %A %B %P`
/** Each driver run starts tsx, so a test that runs the driver needs more than the default test timeout. */
const PROCESS_TIMEOUT_MS = 60_000

const PATHS = translationPairPaths('docs/guide.md')
const RECORD_PATH = PATHS.meta
/** Link resolution is not exercised here: the fixture pair holds no links. */
const CONTEXT = { repoRoot: '/', isTranslationPairSource: () => false, repositoryFileExists: () => false }

/** One version of the fixture pair: the English and Chinese text of its three sections. */
interface Pair {
  readonly en: readonly [string, string, string]
  readonly zh: readonly [string, string, string]
}

const BASE_PAIR: Pair = {
  en: ['Install the tool.', 'Run it daily.', 'Report a bug in an issue.'],
  zh: ['安装该工具。', '每天运行它。', '在 issue 中报告缺陷。'],
}

/**
 * The fixture pair's English and Chinese Markdown.
 * @param pair - the sections' text.
 * @returns the two documents.
 */
function markdown(pair: Pair): { readonly en: string; readonly zh: string } {
  return {
    en: `# Guide\n\n## Setup\n\n${pair.en[0]}\n\n## Usage\n\n${pair.en[1]}\n\n## Support\n\n${pair.en[2]}\n`,
    zh: `# 指南\n\n## 设置\n\n${pair.zh[0]}\n\n## 使用\n\n${pair.zh[1]}\n\n## 支持\n\n${pair.zh[2]}\n`,
  }
}

/**
 * The record that `--write` would produce for a pair.
 * @param pair - the sections' text.
 * @returns the record.
 */
function recordOf(pair: Pair): TranslationPairingRecord {
  const { en, zh } = markdown(pair)
  return computeTranslationPairingRecord(PATHS, en, zh, CONTEXT)
}

/**
 * The record text that `--write` would write for a pair.
 * @param pair - the sections' text.
 * @returns the record text.
 */
function recordText(pair: Pair): string {
  return renderTranslationPairingRecord(PATHS, recordOf(pair))
}

/**
 * The pair with one section's text replaced in one or both languages.
 * @param pair - the pair to change.
 * @param index - the section, 0 for Setup, 1 for Usage and 2 for Support.
 * @param change - the new English and Chinese text; a language left out keeps its text.
 * @returns the changed pair.
 */
function edit(pair: Pair, index: 0 | 1 | 2, change: { readonly en?: string; readonly zh?: string }): Pair {
  const en = [...pair.en] as [string, string, string]
  const zh = [...pair.zh] as [string, string, string]
  if (change.en !== undefined) en[index] = change.en
  if (change.zh !== undefined) zh[index] = change.zh
  return { en, zh }
}

/**
 * The three files of a pair version, keyed by repository path.
 * @param pair - the sections' text.
 * @param record - the record text to commit, which a branch that did not re-record leaves as it was.
 * @returns the files.
 */
function files(pair: Pair, record: string): Record<string, string> {
  const { en, zh } = markdown(pair)
  return { [PATHS.source]: en, [PATHS.zh]: zh, [RECORD_PATH]: record }
}

/**
 * How the committed record differs from the pair's text, as the pairing check reports it.
 * @param repo - the repository.
 * @param revision - the revision to read.
 * @returns one message per out-of-sync section; empty when the pair is in sync.
 */
function drift(repo: Scratch, revision: string): string[] {
  const recorded = parseTranslationPairingRecord(repo.run(['show', `${revision}:${RECORD_PATH}`]) + '\n')
  if (recorded === undefined) throw new Error('the merged record does not parse')
  const current = computeTranslationPairingRecord(PATHS, repo.run(['show', `${revision}:${PATHS.source}`]) + '\n', repo.run(['show', `${revision}:${PATHS.zh}`]) + '\n', CONTEXT)
  return translationPairingRecordDiff(recorded, current)
}

/**
 * A repository whose main branch holds the base pair, with the record driver configured.
 * @param test - the running test.
 * @returns the repository on main.
 */
function pairRepository(test: Parameters<typeof scratchRepo>[0]): Scratch {
  const repo = scratchRepo(test)
  repo.commit({ '.gitattributes': '*.i18n.yaml merge=delorun-i18n-record\n', ...files(BASE_PAIR, recordText(BASE_PAIR)) })
  repo.run(['config', 'merge.delorun-i18n-record.driver', DRIVER_COMMAND])
  return repo
}

/** A line merge that must not run, for merges the record merge settles. */
function noLineMerge(): TextMerge {
  throw new Error('the line merge ran')
}

const BASE_TEXT = recordText(BASE_PAIR)
const SETUP_DONE = edit(BASE_PAIR, 0, { en: 'Install the tool with pnpm.', zh: '用 pnpm 安装该工具。' })
const SUPPORT_DONE = edit(BASE_PAIR, 2, { en: 'Report a bug in a pull request.', zh: '在 pull request 中报告缺陷。' })

describe('mergeRecordTexts', () => {
  it('takes each side\'s re-recorded section when they re-recorded different sections', () => {
    const both = edit(SETUP_DONE, 2, { en: SUPPORT_DONE.en[2], zh: SUPPORT_DONE.zh[2] })
    const merge = mergeRecordTexts(RECORD_PATH, BASE_TEXT, recordText(SETUP_DONE), recordText(SUPPORT_DONE), noLineMerge)
    expect(merge).toEqual({ text: recordText(both), status: 0, messages: [] })
  })

  it('keeps the base\'s hashes for a section that one side changed without re-recording', () => {
    const merge = mergeRecordTexts(RECORD_PATH, BASE_TEXT, BASE_TEXT, recordText(SUPPORT_DONE), noLineMerge)
    expect(merge.status).toBe(0)
    expect(parseTranslationPairingRecord(merge.text)?.get('/guide/setup')).toEqual(recordOf(BASE_PAIR).get('/guide/setup'))
  })

  it('marks only the section both sides re-recorded differently, and names the command that re-records the pair', () => {
    const other = edit(BASE_PAIR, 0, { en: 'Install the tool with npm.', zh: '用 npm 安装该工具。' })
    const merge = mergeRecordTexts(RECORD_PATH, BASE_TEXT, recordText(SETUP_DONE), recordText(other), noLineMerge)
    expect(merge.status).toBe(1)
    expect(merge.text.match(/^<<<<<<< /gmu)).toHaveLength(1)
    const ours = recordOf(SETUP_DONE).get('/guide/setup')
    const theirs = recordOf(other).get('/guide/setup')
    expect(merge.text).toContain(`<<<<<<< ours\n/guide/setup:\n  en: ${String(ours?.en)}\n  zh: ${String(ours?.zh)}\n=======\n/guide/setup:\n  en: ${String(theirs?.en)}\n  zh: ${String(theirs?.zh)}\n>>>>>>> theirs\n`)
    expect(merge.messages).toEqual([
      'docs/guide.i18n.yaml: section /guide/setup was re-recorded differently on both sides',
      `resolve docs/guide.md and docs/guide.zh.md, then run: ${rerecordCommand('docs/guide.md')}`,
    ])
    expect(rerecordCommand('docs/guide.md')).toBe('node_modules/.bin/tsx scripts/verify-translation-pairing.ts --write docs/guide.md')
  })

  it('places a section only their side added after the section before it on their side', () => {
    const base = '/a:\n  en: 0000000000000001\n  zh: 0000000000000001\n/c:\n  en: 0000000000000003\n  zh: 0000000000000003\n'
    const theirs = '/a:\n  en: 0000000000000001\n  zh: 0000000000000001\n/b:\n  en: 0000000000000002\n  zh: 0000000000000002\n/c:\n  en: 0000000000000003\n  zh: 0000000000000003\n'
    const merge = mergeRecordTexts(RECORD_PATH, base, base, theirs, noLineMerge)
    expect([...parseTranslationPairingRecord(merge.text)?.keys() ?? []]).toEqual(['/a', '/b', '/c'])
  })

  it('places a section only their side added at the start before our first section', () => {
    const base = '/b:\n  en: 0000000000000002\n  zh: 0000000000000002\n'
    const theirs = '/a:\n  en: 0000000000000001\n  zh: 0000000000000001\n/b:\n  en: 0000000000000002\n  zh: 0000000000000002\n'
    const merge = mergeRecordTexts(RECORD_PATH, base, base, theirs, noLineMerge)
    expect([...parseTranslationPairingRecord(merge.text)?.keys() ?? []]).toEqual(['/a', '/b'])
  })

  it('treats a version with CRLF line ends as not a record, and leaves markers', () => {
    const merge = mergeRecordTexts(RECORD_PATH, BASE_TEXT, BASE_TEXT.replaceAll('\n', '\r\n'), recordText(SUPPORT_DONE), gitLineMerge)
    expect(merge.status).toBe(1)
    expect(merge.text).toMatch(/^<<<<<<< /mu)
  })

  it('removes a section one side removed, and marks one side removed while the other re-recorded it', () => {
    const base = '/a:\n  en: 0000000000000001\n  zh: 0000000000000001\n/b:\n  en: 0000000000000002\n  zh: 0000000000000002\n'
    const removed = '/a:\n  en: 0000000000000001\n  zh: 0000000000000001\n'
    expect(mergeRecordTexts(RECORD_PATH, base, removed, base, noLineMerge).text.endsWith(removed)).toBe(true)
    const changed = '/a:\n  en: 0000000000000001\n  zh: 0000000000000001\n/b:\n  en: 000000000000000f\n  zh: 000000000000000f\n'
    const merge = mergeRecordTexts(RECORD_PATH, base, removed, changed, noLineMerge)
    expect(merge.status).toBe(1)
    expect(merge.text).toContain('<<<<<<< ours\n=======\n/b:\n')
  })

  it('merges a section both sides re-recorded in the block format, block by block, where a line merge conflicts', () => {
    const en = '# Guide\n\n## Scenarios\n\n- `alpha`: first.\n- `gamma`: third.\n'
    const zh = '# 指南\n\n## 场景\n\n- `alpha`：第一。\n- `gamma`：第三。\n'
    const blocks = (english: string, chinese: string): string => renderTranslationPairingRecord(PATHS, computeTranslationPairingRecord(PATHS, english, chinese, CONTEXT, undefined, 'blocks'))
    const add = (item: string, zhItem: string): [string, string] => [en.replace('third.\n', `third.\n${item}\n`), zh.replace('第三。\n', `第三。\n${zhItem}\n`)]
    // Both new items' hashes fall in the same gap of the sorted Chinese list, so git's line merge conflicts there.
    const ours = blocks(...add('- `delta`: fourth.', '- `delta`：第四。'))
    const theirs = blocks(...add('- `omega`: last.', '- `omega`：最后。'))
    expect(gitLineMerge(blocks(en, zh), ours, theirs).conflicted).toBe(true)
    const merge = mergeRecordTexts(RECORD_PATH, blocks(en, zh), ours, theirs, noLineMerge)
    expect(merge).toEqual({ text: blocks(en.replace('third.\n', 'third.\n- `delta`: fourth.\n- `omega`: last.\n'), zh.replace('第三。\n', '第三。\n- `delta`：第四。\n- `omega`：最后。\n')), status: 0, messages: [] })
    // A block both sides removed goes once; one side removed and the other kept, it goes.
    const removed = blocks(en.replace('- `alpha`: first.\n', ''), zh.replace('- `alpha`：第一。\n', ''))
    expect(mergeRecordTexts(RECORD_PATH, blocks(en, zh), removed, theirs, noLineMerge).text)
      .toBe(blocks(...add('- `omega`: last.', '- `omega`：最后。').map(text => text.replace(/- `alpha`[:：][^\n]*\n/u, '')) as [string, string]))
  })

  it('still marks a section re-recorded in different formats on the two sides', () => {
    const sections = '/a:\n  en: 0000000000000001\n  zh: 0000000000000001\n'
    const blockText = '/a:\n  en:\n    - 0000000000000002\n  zh:\n    - 0000000000000002\n'
    const base = '/a:\n  en: 0000000000000003\n  zh: 0000000000000003\n'
    expect(mergeRecordTexts(RECORD_PATH, base, sections, blockText, noLineMerge).status).toBe(1)
  })

  it('treats an empty base as an empty record when both sides added the file', () => {
    expect(mergeRecordTexts(RECORD_PATH, '', BASE_TEXT, BASE_TEXT, noLineMerge)).toEqual({ text: BASE_TEXT, status: 0, messages: [] })
  })

  it('falls back to git\'s line merge with markers when a version is not a record', () => {
    const broken = BASE_TEXT.replace('  en: ', '  en: not-a-hash ')
    const merge = mergeRecordTexts(RECORD_PATH, BASE_TEXT, broken, recordText(SUPPORT_DONE), gitLineMerge)
    expect(merge.status).toBe(1)
    expect(merge.text).toMatch(/^<<<<<<< /mu)
    expect(merge.messages.at(0)).toBe('docs/guide.i18n.yaml: ours is not a pairing record')
  })

  it('writes both sides whole when the line merge leaves no markers or throws', () => {
    const broken = 'not a record\n'
    const clean = (): TextMerge => ({ text: 'merged\n', conflicted: false })
    expect(mergeRecordTexts(RECORD_PATH, BASE_TEXT, broken, BASE_TEXT, clean).text).toBe(`<<<<<<< ours\n${broken}=======\n${BASE_TEXT}>>>>>>> theirs\n`)
    const throwing = (): TextMerge => {
      throw new Error('ENOSPC')
    }
    const merge = mergeRecordTexts(RECORD_PATH, BASE_TEXT, broken, BASE_TEXT, throwing)
    expect(merge.status).toBe(1)
    expect(merge.messages).toContain('git\'s line merge failed: ENOSPC')
  })
})

describe('the driver\'s installation', () => {
  it('is the command setup-worktree configures, for the driver .gitattributes routes every record to', () => {
    expect(I18N_RECORD_DRIVER).toBe('node_modules/.bin/tsx delorun/apps/tools/src/i18n-record-merge.ts %O %A %B %P')
    expect(existsSync(join(REPO, 'delorun/apps/tools/src/i18n-record-merge.ts'))).toBe(true)
    expect(readFileSync(join(REPO, '.gitattributes'), 'utf8')).toMatch(/^\*\.i18n\.yaml merge=delorun-i18n-record$/mu)
  })

  it('leaves the archived notes\' older whole-file records to git\'s text merge', () => {
    const attribute = (path: string): string => execFileSync('git', ['check-attr', 'merge', '--', path], { cwd: REPO, encoding: 'utf8', timeout: 30_000 }).trim()
    expect(attribute('.agents/notes/archived/architecture/note.i18n.yaml')).toBe('.agents/notes/archived/architecture/note.i18n.yaml: merge: text')
    expect(attribute('.agents/notes/README.i18n.yaml')).toBe('.agents/notes/README.i18n.yaml: merge: delorun-i18n-record')
  })
})

describe('the driver command line', () => {
  it('exits 2 with a usage line without a record path', (test) => {
    const repo = scratchRepo(test)
    repo.write({ base: BASE_TEXT, ours: BASE_TEXT, theirs: BASE_TEXT })
    const result = runTsx(REPO, DRIVER, ['base', 'ours', 'theirs'].map(name => join(repo.root, name)))
    expect(result.status).toBe(2)
    expect(result.output).toContain('usage: i18n-record-merge.ts')
  }, PROCESS_TIMEOUT_MS)
})

describe('the driver\'s exits', () => {
  it('exits 2 for a fourth argument that is not a record path', (test) => {
    const repo = scratchRepo(test)
    repo.write({ base: BASE_TEXT, ours: BASE_TEXT, theirs: BASE_TEXT })
    const result = runTsx(REPO, DRIVER, [...['base', 'ours', 'theirs'].map(name => join(repo.root, name)), 'docs/guide.md'])
    expect(result.status).toBe(2)
  }, PROCESS_TIMEOUT_MS)

  it('exits 1 with both sides between markers for a record path that names no pair', (test) => {
    const repo = scratchRepo(test)
    repo.write({ base: BASE_TEXT, ours: BASE_TEXT, theirs: recordText(SUPPORT_DONE) })
    const result = runTsx(REPO, DRIVER, [...['base', 'ours', 'theirs'].map(name => join(repo.root, name)), 'docs/guide.zh.i18n.yaml'])
    expect(result.status).toBe(1)
    expect(readFileSync(join(repo.root, 'ours'), 'utf8')).toBe(`<<<<<<< ours\n${BASE_TEXT}=======\n${recordText(SUPPORT_DONE)}>>>>>>> theirs\n`)
  }, PROCESS_TIMEOUT_MS)

  it('exits 1 and leaves ours alone when a version cannot be read', (test) => {
    const repo = scratchRepo(test)
    repo.write({ ours: BASE_TEXT, theirs: BASE_TEXT })
    const result = runTsx(REPO, DRIVER, [...['missing', 'ours', 'theirs'].map(name => join(repo.root, name)), RECORD_PATH])
    expect(result.status).toBe(1)
    expect(readFileSync(join(repo.root, 'ours'), 'utf8')).toBe(BASE_TEXT)
  }, PROCESS_TIMEOUT_MS)
})

describe('the driver in git', () => {
  it('rebases two branches that re-recorded different sections without a conflict, and the pair is in sync', (test) => {
    const repo = pairRepository(test)
    repo.run(['checkout', '-q', '-b', 'support'])
    repo.commit(files(SUPPORT_DONE, recordText(SUPPORT_DONE)))
    repo.run(['checkout', '-q', '-b', 'setup', 'main'])
    repo.commit(files(SETUP_DONE, recordText(SETUP_DONE)))
    repo.run(['rebase', 'support'])
    expect(drift(repo, 'HEAD')).toEqual([])
    expect(readFileSync(join(repo.root, PATHS.zh), 'utf8')).toContain('用 pnpm 安装该工具。')
  }, PROCESS_TIMEOUT_MS)

  it('rebases a branch that removed a section onto one that re-recorded the section beside it, which a line merge conflicts on', (test) => {
    for (const driver of [true, false]) {
      const repo = pairRepository(test)
      if (!driver) repo.run(['config', '--unset', 'merge.delorun-i18n-record.driver'])
      const { en, zh } = markdown(BASE_PAIR)
      const withoutUsage = {
        [PATHS.source]: en.replace(/## Usage\n\n[^\n]+\n\n/u, ''),
        [PATHS.zh]: zh.replace(/## 使用\n\n[^\n]+\n\n/u, ''),
      }
      const removed = computeTranslationPairingRecord(PATHS, withoutUsage[PATHS.source] ?? '', withoutUsage[PATHS.zh] ?? '', CONTEXT)
      repo.run(['checkout', '-q', '-b', 'setup'])
      repo.commit(files(SETUP_DONE, recordText(SETUP_DONE)))
      repo.run(['checkout', '-q', '-b', 'remove-usage', 'main'])
      repo.commit({ ...withoutUsage, [RECORD_PATH]: renderTranslationPairingRecord(PATHS, removed) })
      if (driver) {
        repo.run(['rebase', 'setup'])
        expect(drift(repo, 'HEAD')).toEqual([])
        expect(parseTranslationPairingRecord(repo.run(['show', `HEAD:${RECORD_PATH}`]) + '\n')?.has('/guide/usage')).toBe(false)
      } else {
        expect(() => repo.run(['rebase', 'setup'])).toThrow()
        expect(repo.run(['status', '--porcelain'])).toContain(`UU ${RECORD_PATH}`)
        repo.run(['rebase', '--abort'])
      }
    }
  }, PROCESS_TIMEOUT_MS)

  it('keeps a section out of sync when its branch changed only the English', (test) => {
    const repo = pairRepository(test)
    repo.run(['checkout', '-q', '-b', 'support'])
    repo.commit(files(SUPPORT_DONE, recordText(SUPPORT_DONE)))
    repo.run(['checkout', '-q', '-b', 'english-only', 'main'])
    repo.commit(files(edit(BASE_PAIR, 0, { en: 'Install the tool with pnpm.' }), BASE_TEXT))
    repo.run(['rebase', 'support'])
    expect(drift(repo, 'HEAD')).toEqual(['section /guide/setup changed since confirmation (en)'])
  }, PROCESS_TIMEOUT_MS)

  it('still stops at a real conflict in the Markdown, with markers in the record for the section both re-recorded', (test) => {
    const repo = pairRepository(test)
    const other = edit(BASE_PAIR, 0, { en: 'Install the tool with npm.', zh: '用 npm 安装该工具。' })
    repo.run(['checkout', '-q', '-b', 'npm'])
    repo.commit(files(other, recordText(other)))
    repo.run(['checkout', '-q', '-b', 'pnpm', 'main'])
    repo.commit(files(SETUP_DONE, recordText(SETUP_DONE)))
    expect(() => repo.run(['rebase', 'npm'])).toThrow()
    const status = repo.run(['status', '--porcelain'])
    expect(status).toContain(`UU ${PATHS.source}`)
    expect(status).toContain(`UU ${RECORD_PATH}`)
    expect(readFileSync(join(repo.root, RECORD_PATH), 'utf8').match(/^<<<<<<< /gmu)).toHaveLength(1)
    repo.run(['rebase', '--abort'])
  }, PROCESS_TIMEOUT_MS)
})
