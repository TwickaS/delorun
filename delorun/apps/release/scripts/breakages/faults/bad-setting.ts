/**
 * A bad setting in the profile's `cordis.patch.yml`, as a hand edit, the settings page or an agent writes it. Two
 * variants, since they fail in different places: `bad-setting` gives the studio's web server row a value of the wrong
 * type (a later patch of the same row wins), which Cordis refuses when the row starts; `bad-setting-yaml` leaves the
 * file unparseable, which the profile's composition refuses before any row starts. `undo` restores the file.
 *
 * @module breakages/faults/bad-setting
 */
import { appendFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Fault } from '../fault.ts'
import { profileDirectory, type BreakageHome } from '../home.ts'
import { keep, restore } from '../stash.ts'

const MARK = '# breakages:'

function patchFile(home: BreakageHome): string {
  return join(profileDirectory(home), 'cordis.patch.yml')
}

function settingFault(id: string, summary: string, lines: (home: BreakageHome) => string): Fault {
  return {
    id,
    summary,
    plant(home) {
      keep(home, id, patchFile(home))
      appendFileSync(patchFile(home), `\n${MARK} ${id}\n${lines(home)}`)
      return Promise.resolve()
    },
    check(home) {
      const present = readFileSync(patchFile(home), 'utf8').includes(`${MARK} ${id}`)
      return Promise.resolve({ present, detail: present ? `${patchFile(home)} holds the planted lines` : 'the profile patch is as it was' })
    },
    undo(home) {
      restore(home, id)
      return Promise.resolve()
    },
  }
}

export const badSetting = settingFault('bad-setting', 'the studio row\'s compressionLevel is a word, not a number, in the profile patch', home => [
  '- id: webserver',
  '  config:',
  '    host: 127.0.0.1',
  `    port: ${String(home.studioPort)}`,
  '    compression: gzip',
  '    compressionLevel: fastest',
  '    compressionThresholdBytes: 1024',
  '',
].join('\n'))

export const badSettingYaml = settingFault('bad-setting-yaml', 'the profile patch does not parse as YAML', () => [
  '- id: webserver',
  '  config: { port: [unclosed',
  '',
].join('\n'))
