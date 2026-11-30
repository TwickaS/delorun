/**
 * Account views for the nightly job's specs, in the shape `runner-isolation.ts` takes: a build account to which a
 * scratch signer directory is closed, and a signer that owns a scratch key directory. Both accounts are one real user
 * in a spec, so the build's closed directory and the signer's key directory are two different scratch directories;
 * the file probes are real, against the modes set here. No process is started.
 */
import { chmodSync, mkdirSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import type { TestContext } from 'vitest'
import type { Account, AccountView } from '../../scripts/runner-isolation.ts'

const BUILDER: Account = { name: 'builder', uid: 2001, home: '/nonexistent/builder', groups: [{ gid: 2001, name: 'builder' }] }

/**
 * A signer directory closed to the build account: `<directory>/signer/keys`, its parent and itself at mode 0, restored
 * when the test ends so the scratch directory can be removed.
 * @param test - the running test.
 * @param directory - a scratch directory.
 * @returns the closed directory and the build account's view of it, which passes the runner check.
 */
export function closedSigner(test: TestContext, directory: string): { readonly keys: string, readonly view: (overrides?: Partial<AccountView>) => AccountView } {
  const home = join(realpathSync(directory), 'signer')
  const keys = join(home, 'keys')
  mkdirSync(keys, { recursive: true })
  chmodSync(keys, 0o000)
  chmodSync(home, 0o000)
  test.onTestFinished(() => {
    chmodSync(home, 0o700)
    chmodSync(keys, 0o700)
  })
  const signer: Account = { name: 'signer', uid: 2002, home, groups: [{ gid: 2002, name: 'signer' }] }
  return {
    keys,
    view: (overrides = {}) => ({
      account: BUILDER,
      processGroups: BUILDER.groups,
      daemonSockets: [],
      remoteDocker: undefined,
      runtimeDirectory: uid => join(directory, 'run', String(uid)),
      accountOf: uid => uid === signer.uid ? signer : uid === BUILDER.uid ? BUILDER : undefined,
      ownerOf: path => path === home ? signer.uid : path.startsWith(`${home}/`) ? undefined : 0,
      sudo: () => 'absent',
      ...overrides,
    }),
  }
}

/**
 * The signer's view of its own key directory: the directory and everything below it its own.
 * @param keys - the key directory, readable by this process.
 * @param overrides - what a case changes.
 * @returns the view, which passes the signer check.
 */
export function signerView(keys: string, overrides: Partial<AccountView> = {}): AccountView {
  const signer: Account = { name: 'signer', uid: 2002, home: keys, groups: [{ gid: 2002, name: 'signer' }] }
  return {
    account: signer,
    processGroups: signer.groups,
    daemonSockets: [],
    remoteDocker: undefined,
    runtimeDirectory: uid => join(keys, 'run', String(uid)),
    accountOf: uid => uid === signer.uid ? signer : undefined,
    ownerOf: path => path === keys || path.startsWith(`${keys}/`) ? signer.uid : 0,
    sudo: () => 'absent',
    ...overrides,
  }
}
