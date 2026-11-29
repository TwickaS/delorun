/**
 * The runner-isolation check's reading of this machine's account database, through `getent` and `id` as the command
 * runs them. It reads the account running the spec and nothing else: it runs no `sudo` and probes no directory.
 */
import { spawnSync } from 'node:child_process'
import { userInfo } from 'node:os'
import { describe, expect, it } from 'vitest'
import { systemView } from '../scripts/runner-isolation.ts'

/** Whether this machine has `getent`, which Linux has and macOS does not. */
const hasGetent = process.platform !== 'win32' && spawnSync('getent', ['passwd', '0'], { timeout: 10_000 }).status === 0

describe.skipIf(!hasGetent)('the runner-isolation check on this machine\'s account database', () => {
  it('describes the account running it: its name, home directory, and database and process groups by name', () => {
    const me = userInfo()
    const view = systemView()
    expect(view.account).toMatchObject({ name: me.username, uid: me.uid, home: me.homedir })
    expect(view.account.groups.map(group => group.gid)).toContain(me.gid)
    expect(view.processGroups.map(group => group.gid)).toContain(process.getgid?.())
    for (const group of [...view.account.groups, ...view.processGroups]) expect(group.name).not.toBe('')
    expect(view.accountOf(me.uid)).toEqual(view.account)
  })

  it('knows root by number, no account for a number nobody has, and the owner of a path it can see', () => {
    const view = systemView()
    expect(view.accountOf(0)).toMatchObject({ name: 'root', uid: 0 })
    expect(view.accountOf(2_147_483_000)).toBeUndefined()
    expect(view.ownerOf('/')).toBe(0)
    expect(view.ownerOf('/nonexistent/path')).toBeUndefined()
  })
})
