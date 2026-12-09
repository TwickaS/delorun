/**
 * `delorun doctor` on a disk that is really full: the launcher's entry runs with the Delorun home on a full disk
 * (`fixtures/full-disk.ts`), where every write into the home fails with ENOSPC. Skipped where this machine allows no
 * user namespace.
 */
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { FULL_DISK_NAMESPACES, onFullDisk, quoted } from './fixtures/full-disk.ts'

const ENTRY = join(dirname(dirname(fileURLToPath(import.meta.url))), 'src', 'entry.ts')
const TSX = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', 'node_modules', '.bin', 'tsx')

let root = ''
afterEach(async () => {
  if (root !== '') await rm(root, { recursive: true, force: true })
  root = ''
})

describe.skipIf(!FULL_DISK_NAMESPACES)('delorun doctor on a full disk', () => {
  it('launcher-doctor-full-disk-namespace: names the full disk, exits 1, and creates nothing in the home', async () => {
    root = await mkdtemp(join(tmpdir(), 'delorun-doctor-full-'))
    const home = join(root, 'home')
    const space = join(root, 'space')
    await mkdir(join(home, 'trash'), { recursive: true })
    await writeFile(join(home, 'trash', 'kept'), Buffer.alloc(2_000_000))
    await mkdir(space)
    const run = onFullDisk({
      home,
      space,
      commands: [
        `${quoted(TSX)} ${quoted(ENTRY)} doctor; echo "doctor exit $?"`,
        // What the home holds after the doctor, seen through the full overlay.
        `echo "home holds: $(ls -A ${quoted(home)} | tr '\\n' ' ')"`,
      ].join('\n'),
      env: { PATH: process.env.PATH ?? '', HOME: root, DELORUN_HOME: home, TMPDIR: tmpdir(), NO_COLOR: '1' },
    })
    const output = `${run.stdout}${run.stderr}`
    expect(output).toContain('probe refused')
    expect(output).toContain('doctor exit 1')
    expect(output).toContain(`✗ free-space: the disk that holds ${home} has less than 1 kB free, too little for Delorun to write its records, so the doctor stopped before writing anything`)
    expect(output).toContain(`${join(home, 'trash')}, 2.0 MB (deleted chats and workspaces, until their retention ends)`)
    expect(output).toContain('0 passed · 0 warnings · 1 failed')
    expect(output).not.toMatch(/ENOSPC: no space left on device/u)
    expect(output).toMatch(/home holds: trash $/mu)
    // Outside the namespace the home is as it was.
    expect((await readdir(home)).sort()).toEqual(['trash'])
  })
})
