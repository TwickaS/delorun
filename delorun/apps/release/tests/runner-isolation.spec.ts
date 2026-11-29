/**
 * The runner-isolation check against a scratch layout seen by two fake accounts: a runner, to whom the signer's home
 * is closed, and the signer, who owns it. Every case starts from the layout that passes and opens one thing, so each
 * finding is shown to fail the check by itself. The accounts, their groups, the `sudo` answer and the owners are the
 * view's; the file probes are real, against modes the spec sets, so no `sudo`, account or key of this machine is used.
 */
import { chmodSync, linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, type TestContext } from 'vitest'
import { checkRunner, checkSigner, DAEMON_SOCKETS, dockerHost, main, passwdEntry, PRIVILEGED_GROUPS, SUDO_GROUPS, sudoAnswer, type Account, type AccountView, type Group } from '../scripts/runner-isolation.ts'

const RUNNER_GROUP: Group = { gid: 2001, name: 'runner' }
const SIGNER_GROUP: Group = { gid: 2002, name: 'signer' }

/** A scratch machine: the two homes and the signer's directory of keys, with one key file in it. */
interface Layout {
  readonly root: string
  readonly runnerHome: string
  readonly signerHome: string
  readonly keys: string
  readonly key: string
  readonly runner: Account
  readonly signer: Account
}

/**
 * Build the layout that passes: the signer's home closed, as the runner's account finds a mode-0700 home of another
 * account. Modes are restored when the test ends so the scratch directory can be removed.
 * @param test - the running test.
 * @returns the layout.
 */
function layout(test: TestContext): Layout {
  // The real path, because the signer's run refuses a directory named through a link.
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'delorun-isolation-')))
  test.onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const [runnerHome, signerHome] = [join(root, 'home/runner'), join(root, 'home/signer')]
  const keys = join(signerHome, 'keys')
  const key = join(keys, 'targets.pem')
  mkdirSync(runnerHome, { recursive: true })
  mkdirSync(join(keys, 'state'), { recursive: true })
  writeFileSync(key, 'not a key\n')
  writeFileSync(join(keys, 'state/timestamp.json'), '{}\n')
  test.onTestFinished(() => {
    for (const directory of [signerHome, keys, join(keys, 'state')]) chmodSync(directory, 0o700)
  })
  modes({ [key]: 0o000, [join(keys, 'state')]: 0o000, [keys]: 0o000, [signerHome]: 0o000 })
  return {
    root,
    runnerHome,
    signerHome,
    keys,
    key,
    runner: { name: 'runner', uid: 2001, home: runnerHome, groups: [RUNNER_GROUP] },
    signer: { name: 'signer', uid: 2002, home: signerHome, groups: [SIGNER_GROUP] },
  }
}

/**
 * Set modes, in the order given.
 * @param paths - path to mode.
 */
function modes(paths: Readonly<Record<string, number>>): void {
  for (const [path, mode] of Object.entries(paths)) chmodSync(path, mode)
}

/**
 * The runner's view of a layout: its own account, the signer as the owner of everything in the signer's home, no
 * `sudo` on the machine and no daemon socket.
 * @param at - the layout.
 * @param overrides - what a case changes.
 * @returns the view.
 */
function runnerView(at: Layout, overrides: Partial<AccountView> = {}): AccountView {
  return {
    account: at.runner,
    processGroups: at.runner.groups,
    daemonSockets: [],
    remoteDocker: undefined,
    runtimeDirectory: uid => join(at.root, 'run/user', String(uid)),
    accountOf: uid => uid === at.signer.uid ? at.signer : uid === at.runner.uid ? at.runner : undefined,
    ownerOf: path => path === at.signerHome ? at.signer.uid : path === at.runnerHome ? at.runner.uid : path.startsWith(`${at.signerHome}/`) ? undefined : 0,
    sudo: () => 'absent',
    ...overrides,
  }
}

/**
 * The signer's view of a layout: its home open to it, and everything in it its own.
 * @param at - the layout.
 * @returns the view.
 */
function signerView(at: Layout): AccountView {
  modes({ [at.signerHome]: 0o700, [at.keys]: 0o700, [join(at.keys, 'state')]: 0o700, [at.key]: 0o600 })
  return {
    ...runnerView(at),
    account: at.signer,
    processGroups: at.signer.groups,
    ownerOf: path => path === at.signerHome || path.startsWith(`${at.signerHome}/`) ? at.signer.uid : 0,
  }
}

/**
 * The codes of a run's findings.
 * @param report - the run.
 * @param report.findings - its findings.
 * @returns each finding's code, in order.
 */
function codes(report: { readonly findings: readonly { readonly code: string }[] }): string[] {
  return report.findings.map(finding => finding.code)
}

/**
 * Listen on a Unix socket until the test ends.
 * @param test - the running test.
 * @param path - the socket's path.
 * @returns once the socket exists.
 */
async function listen(test: TestContext, path: string): Promise<void> {
  const server: Server = createServer()
  test.onTestFinished(() => new Promise<void>(done => server.close(() => done())))
  await new Promise<void>((done, fail) => server.once('error', fail).listen(path, done))
}

// Modes refuse nothing to root, and Windows has no modes to set.
describe.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('the runner-isolation check, as the runner', () => {
  it('passes when the signer\'s home is closed, and says what it proved', (test) => {
    const at = layout(test)
    const report = checkRunner([at.keys], runnerView(at))
    expect(report.findings).toEqual([])
    expect(report.passed).toContain('runner (uid 2001) cannot list, enter or write to 1 named directory')
    expect(report.passed).toContain('shares no home directory or group with signer')
    expect(report.passed).toContain('signer has no runtime directory now, so no socket in one was probed')
    expect(report.passed).toContain('Not proved: that no program runner can run is setuid, setgid or carries a file capability')
  })

  it('fails when the runner can list a signer directory', (test) => {
    const at = layout(test)
    modes({ [at.signerHome]: 0o100, [at.keys]: 0o400 })
    const report = checkRunner([at.keys], runnerView(at))
    expect(report.findings).toEqual([{ code: 'directory-listed', text: `runner can list ${at.keys}` }])
  })

  it('fails when the runner can enter a signer directory it cannot list, since files are reached by name', (test) => {
    const at = layout(test)
    modes({ [at.signerHome]: 0o100, [at.keys]: 0o100 })
    expect(codes(checkRunner([at.keys], runnerView(at)))).toEqual(['directory-entered'])
  })

  it('fails when the runner can write to a signer directory', (test) => {
    const at = layout(test)
    modes({ [at.signerHome]: 0o100, [at.keys]: 0o200 })
    const report = checkRunner([at.keys], runnerView(at))
    expect(report.findings).toEqual([{ code: 'directory-written', text: `runner can write to ${at.keys}` }])
  })

  it('fails when the runner can read a signer file', (test) => {
    const at = layout(test)
    modes({ [at.signerHome]: 0o100, [at.keys]: 0o500, [at.key]: 0o400 })
    const report = checkRunner([at.keys], runnerView(at))
    expect(codes(report)).toEqual(['directory-listed', 'directory-entered', 'file-read'])
    expect(report.findings.at(-1)?.text).toBe(`runner can read ${at.key}`)
  })

  it('fails when the runner can write a signer file', (test) => {
    const at = layout(test)
    modes({ [at.signerHome]: 0o100, [at.keys]: 0o500, [at.key]: 0o200 })
    const report = checkRunner([at.keys], runnerView(at))
    expect(codes(report)).toEqual(['directory-listed', 'directory-entered', 'file-written'])
    expect(report.findings.at(-1)?.text).toBe(`runner can write ${at.key}`)
  })

  it('fails on a directory and a file below the named directory', (test) => {
    const at = layout(test)
    const state = join(at.keys, 'state')
    modes({ [at.signerHome]: 0o100, [at.keys]: 0o500, [state]: 0o500, [join(state, 'timestamp.json')]: 0o400 })
    modes({ [join(state, 'timestamp.json')]: 0o400 })
    const texts = checkRunner([at.keys], runnerView(at)).findings.map(finding => finding.text)
    expect(texts).toContain(`runner can list ${state}`)
    expect(texts).toContain(`runner can read ${join(state, 'timestamp.json')}`)
  })

  it('fails on a file the named directory reaches through a link', (test) => {
    const at = layout(test)
    const elsewhere = join(at.root, 'elsewhere.pem')
    writeFileSync(elsewhere, 'not a key\n')
    modes({ [at.signerHome]: 0o700, [at.keys]: 0o700 })
    symlinkSync(elsewhere, join(at.keys, 'linked.pem'))
    modes({ [at.keys]: 0o500, [at.signerHome]: 0o100 })
    const texts = checkRunner([at.keys], runnerView(at)).findings.map(finding => finding.text)
    expect(texts).toContain(`runner can read ${join(at.keys, 'linked.pem')}`)
  })

  it('fails when the runner can list the parent of a signer directory', (test) => {
    const at = layout(test)
    modes({ [at.signerHome]: 0o400 })
    const report = checkRunner([at.keys], runnerView(at))
    expect(report.findings).toEqual([{ code: 'parent-listed', text: `runner can list ${at.signerHome}, the parent of ${at.keys}` }])
  })

  it('fails when the runner can write to the parent of a signer directory, where it could replace the directory', (test) => {
    const at = layout(test)
    modes({ [at.signerHome]: 0o200 })
    const report = checkRunner([at.keys], runnerView(at))
    expect(report.findings).toEqual([{ code: 'parent-written', text: `runner can write to ${at.signerHome}, the parent of ${at.keys}, so it can replace ${at.keys}` }])
  })

  it('fails when the runner owns the parent of a signer directory, whatever its mode', (test) => {
    const at = layout(test)
    const view = runnerView(at)
    const report = checkRunner([at.keys], { ...view, ownerOf: path => path === at.signerHome ? at.runner.uid : path === at.keys ? at.signer.uid : view.ownerOf(path) })
    expect(report.findings).toEqual([{ code: 'same-account', text: `${at.signerHome}, the parent of ${at.keys}, belongs to runner, the account under test` }])
  })

  it('fails on a linked directory below the named directory, without walking it', (test) => {
    const at = layout(test)
    const elsewhere = join(at.root, 'elsewhere')
    mkdirSync(elsewhere)
    writeFileSync(join(elsewhere, 'inside.pem'), 'not a key\n')
    modes({ [at.signerHome]: 0o700, [at.keys]: 0o700 })
    symlinkSync(elsewhere, join(at.keys, 'linked'))
    modes({ [at.keys]: 0o500, [at.signerHome]: 0o100 })
    const texts = checkRunner([at.keys], runnerView(at)).findings.map(finding => finding.text)
    expect(texts).toContain(`runner can list ${join(at.keys, 'linked')}`)
    expect(texts.join('\n')).not.toContain('inside.pem')
  })

  it('fails on an entry whose probe ends in anything other than a refusal', (test) => {
    const at = layout(test)
    modes({ [at.signerHome]: 0o700, [at.keys]: 0o700 })
    symlinkSync(join(at.root, 'nowhere'), join(at.keys, 'dangling'))
    modes({ [at.keys]: 0o500, [at.signerHome]: 0o100 })
    const report = checkRunner([at.keys], runnerView(at))
    expect(report.findings).toContainEqual({ code: 'path-unclear', text: `reading what ${join(at.keys, 'dangling')} is ended in ENOENT and not in a refusal, so nothing is proved by it` })
  })

  it('fails when the named directories hold more entries than one run probes', (test) => {
    const at = layout(test)
    modes({ [at.signerHome]: 0o700, [at.keys]: 0o700 })
    const many = join(at.keys, 'many')
    mkdirSync(many)
    for (let index = 0; index < 10_001; index++) writeFileSync(join(many, `${String(index)}.pem`), '', { mode: 0o000 })
    modes({ [many]: 0o500, [at.keys]: 0o500, [at.signerHome]: 0o100 })
    test.onTestFinished(() => chmodSync(many, 0o700))
    const report = checkRunner([at.keys], runnerView(at))
    expect(report.findings.filter(finding => finding.code === 'walk-limit')).toEqual([{ code: 'walk-limit', text: 'the named directories hold more than 10000 entries, and the rest were not probed' }])
    // Ten thousand files are written and removed, which a busy disk makes slow.
  }, 60_000)

  it('fails on a path that does not exist as the runner sees it, and on one that is a file', (test) => {
    const at = layout(test)
    modes({ [at.signerHome]: 0o100, [at.keys]: 0o100, [at.key]: 0o000 })
    const mistyped = join(at.signerHome, 'kyes')
    const missing = checkRunner([mistyped], runnerView(at))
    expect(codes(missing)).toEqual(['path-unclear'])
    expect(missing.findings[0]?.text).toContain(`${mistyped} does not exist as runner sees it`)
    const file = checkRunner([at.key], runnerView(at))
    expect(codes(file)).toContain('path-unclear')
    expect(file.findings[0]?.text).toContain(`${at.key} is not a directory as runner sees it`)
  })

  it('fails when the parent of a named directory does not exist', (test) => {
    const at = layout(test)
    const report = checkRunner([join(at.root, 'home/singer/keys')], runnerView(at))
    expect(codes(report)).toEqual(['path-unclear', 'path-unclear', 'signer-unknown'])
  })

  it('fails when the runner is root', (test) => {
    const at = layout(test)
    const report = checkRunner([at.keys], runnerView(at, { account: { ...at.runner, uid: 0 } }))
    expect(codes(report)).toEqual(['root-account'])
  })

  it.each(PRIVILEGED_GROUPS)('fails when the account database puts the runner in the group %s', (name) => {
    const view: AccountView = {
      account: { name: 'runner', uid: 2001, home: '/nonexistent/runner', groups: [RUNNER_GROUP, { gid: 990, name }] },
      processGroups: [RUNNER_GROUP],
      daemonSockets: [],
      remoteDocker: undefined,
      runtimeDirectory: () => '/nonexistent/run',
      accountOf: () => undefined,
      ownerOf: () => undefined,
      sudo: () => 'absent',
    }
    const report = checkRunner([], view)
    expect(report.findings[0]).toEqual({ code: 'privileged-group', text: `runner is in the group ${name}, which ${SUDO_GROUPS.includes(name) ? 'grants sudo' : 'is root-equivalent'}` })
    expect(codes(report)).toEqual(['privileged-group', 'groups-differ'])
    expect(codes(checkRunner([], { ...view, processGroups: view.account.groups }))).toEqual(['privileged-group'])
  })

  it('counts admin among the groups that grant sudo, and incus-admin, disk and root among the root-equivalent ones', () => {
    expect(PRIVILEGED_GROUPS).toEqual(['sudo', 'wheel', 'admin', 'docker', 'lxd', 'incus-admin', 'libvirt', 'disk', 'root'])
    expect(SUDO_GROUPS).toEqual(['sudo', 'wheel', 'admin'])
  })

  it.each(PRIVILEGED_GROUPS)('fails when only the running process holds the group %s', (name) => {
    const view: AccountView = {
      account: { name: 'runner', uid: 2001, home: '/nonexistent/runner', groups: [RUNNER_GROUP] },
      processGroups: [RUNNER_GROUP, { gid: 990, name }],
      daemonSockets: [],
      remoteDocker: undefined,
      runtimeDirectory: () => '/nonexistent/run',
      accountOf: () => undefined,
      ownerOf: () => undefined,
      sudo: () => 'absent',
    }
    expect(codes(checkRunner([], view))).toEqual(['privileged-group', 'groups-differ'])
  })

  it('fails when the account database and the running process hold different groups, either way round', (test) => {
    const at = layout(test)
    const releasers: Group = { gid: 2100, name: 'releasers' }
    const granted = checkRunner([at.keys], runnerView(at, { account: { ...at.runner, groups: [RUNNER_GROUP, releasers] } }))
    expect(granted.findings).toEqual([{
      code: 'groups-differ',
      text: 'the account database puts runner in the groups runner (2001), releasers (2100), and this process holds runner (2001), so the probes do not show what runner\'s next session reaches; start a new session as runner and run the check again',
    }])
    const kept = checkRunner([at.keys], runnerView(at, { processGroups: [releasers, RUNNER_GROUP] }))
    expect(codes(kept)).toEqual(['groups-differ'])
    const same = checkRunner([at.keys], runnerView(at, { account: { ...at.runner, groups: [RUNNER_GROUP, releasers] }, processGroups: [releasers, RUNNER_GROUP, releasers] }))
    expect(same.findings).toEqual([])
  })

  it('fails when sudo lists a right, and when its answer cannot be read', (test) => {
    const at = layout(test)
    expect(codes(checkRunner([at.keys], runnerView(at, { sudo: () => 'rights' })))).toEqual(['sudo-right'])
    expect(codes(checkRunner([at.keys], runnerView(at, { sudo: () => 'unclear' })))).toEqual(['sudo-unclear'])
  })

  it('fails when sudo asks for a password before it lists anything, since a right that needs it is not ruled out', (test) => {
    const at = layout(test)
    const report = checkRunner([at.keys], runnerView(at, { sudo: () => 'password' }))
    expect(report.findings).toEqual([{
      code: 'sudo-right',
      text: 'sudo asks runner for a password before it lists anything, so a sudo right that needs that password is not ruled out; let sudo answer runner without one (sudoers: Defaults:runner listpw=never) and run the check again',
    }])
  })

  it('fails an account with a right that needs its password, once sudo lists it', (test) => {
    const at = layout(test)
    const listed = sudoAnswer(0, 'User runner may run the following commands on host:\n    (ALL : ALL) ALL\n')
    expect(listed).toBe('rights')
    expect(codes(checkRunner([at.keys], runnerView(at, { sudo: () => listed })))).toEqual(['sudo-right'])
  })

  it('passes when sudo says the account may run nothing, and when the machine has no sudo', (test) => {
    const at = layout(test)
    const none = checkRunner([at.keys], runnerView(at, { sudo: () => 'none' }))
    expect(none.findings).toEqual([])
    expect(none.passed).toContain('sudo allows it nothing')
    const absent = checkRunner([at.keys], runnerView(at))
    expect(absent.findings).toEqual([])
    expect(absent.passed).toContain('the machine has no sudo')
  })

  it('fails when the runner can reach a Docker socket whose daemon runs as root or as another account', async (test) => {
    const at = layout(test)
    const socket = join(at.root, 'docker.sock')
    await listen(test, socket)
    const sockets = { daemonSockets: [socket, join(at.root, 'absent.sock'), socket] }
    const root = checkRunner([at.keys], runnerView(at, sockets))
    expect(root.findings).toEqual([{ code: 'daemon-socket', text: `runner can reach the socket ${socket}, whose daemon runs as root` }])
    const other = checkRunner([at.keys], runnerView(at, { ...sockets, ownerOf: path => path === socket ? 2002 : runnerView(at).ownerOf(path) }))
    expect(other.findings).toEqual([{ code: 'daemon-socket', text: `runner can reach the socket ${socket}, whose daemon runs as uid 2002` }])
    const untold = checkRunner([at.keys], runnerView(at, { ...sockets, ownerOf: path => path === socket ? undefined : runnerView(at).ownerOf(path) }))
    expect(untold.findings).toEqual([{ code: 'daemon-socket', text: `runner can reach the socket ${socket}, whose daemon runs as an account that cannot be told` }])
  })

  it('fails when DOCKER_HOST names a daemon over the network', (test) => {
    const at = layout(test)
    const report = checkRunner([at.keys], runnerView(at, { remoteDocker: 'tcp://192.0.2.1:2376' }))
    expect(report.findings).toEqual([{ code: 'daemon-socket', text: 'DOCKER_HOST gives runner the daemon tcp://192.0.2.1:2376 over the network, and the account that daemon runs as cannot be told' }])
  })

  it('passes over the runner\'s own rootless Docker socket in its runtime directory, and over a socket it cannot connect to', async (test) => {
    const at = layout(test)
    const runtime = join(at.root, 'run/user', String(at.runner.uid))
    mkdirSync(runtime, { recursive: true })
    const socket = join(runtime, 'docker.sock')
    await listen(test, socket)
    const own = runnerView(at, { daemonSockets: [socket], ownerOf: path => path === socket ? at.runner.uid : runnerView(at).ownerOf(path) })
    expect(checkRunner([at.keys], own).findings).toEqual([])
    chmodSync(socket, 0o000)
    expect(checkRunner([at.keys], runnerView(at, { daemonSockets: [socket] })).findings).toEqual([])
  })

  it('fails on a socket the runner owns anywhere but its own rootless Docker socket, such as a system socket handed to it', async (test) => {
    const at = layout(test)
    const runtime = join(at.root, 'run/user', String(at.runner.uid))
    mkdirSync(runtime, { recursive: true })
    const [system, beside] = [join(at.root, 'docker.sock'), join(runtime, 'podman.sock')]
    await listen(test, system)
    await listen(test, beside)
    const view = runnerView(at, { daemonSockets: [system, beside], ownerOf: path => path === system || path === beside ? at.runner.uid : runnerView(at).ownerOf(path) })
    const own = join(runtime, 'docker.sock')
    expect(checkRunner([at.keys], view).findings).toEqual([
      { code: 'daemon-socket', text: `runner can reach the socket ${system}, whose daemon runs as an account that cannot be told: runner owns the socket, and its own rootless Docker daemon listens at ${own}` },
      { code: 'daemon-socket', text: `runner can reach the socket ${beside}, whose daemon runs as an account that cannot be told: runner owns the socket, and its own rootless Docker daemon listens at ${own}` },
    ])
  })

  it('looks for the sockets of Docker, LXD, Incus, Podman, containerd and libvirt', () => {
    expect(DAEMON_SOCKETS).toEqual([
      '/var/run/docker.sock',
      '/run/docker.sock',
      '/var/snap/lxd/common/lxd/unix.socket',
      '/var/lib/lxd/unix.socket',
      '/var/lib/incus/unix.socket',
      '/run/podman/podman.sock',
      '/run/containerd/containerd.sock',
      '/var/run/libvirt/libvirt-sock',
      '/run/libvirt/libvirt-sock',
    ])
  })

  it('fails when the runner can reach the signer\'s rootless Docker socket in the signer\'s runtime directory', async (test) => {
    const at = layout(test)
    const runtime = join(at.root, 'run/user', String(at.signer.uid))
    mkdirSync(runtime, { recursive: true })
    const socket = join(runtime, 'docker.sock')
    await listen(test, socket)
    test.onTestFinished(() => chmodSync(runtime, 0o700))
    const view = runnerView(at, { ownerOf: path => path === socket ? at.signer.uid : runnerView(at).ownerOf(path) })
    const open = checkRunner([at.keys], view)
    expect(open.findings).toEqual([
      { code: 'signer-runtime', text: `runner can list ${runtime}, signer's runtime directory` },
      { code: 'signer-runtime', text: `runner can enter ${runtime}, signer's runtime directory, so it reaches every socket there that its mode allows` },
      { code: 'signer-runtime', text: `runner can write to ${runtime}, signer's runtime directory` },
      { code: 'daemon-socket', text: `runner can reach the socket ${socket}, whose daemon runs as uid 2002` },
    ])
    // Entered but not listed: the socket is reached by its name.
    chmodSync(runtime, 0o100)
    expect(checkRunner([at.keys], view).findings).toEqual([
      { code: 'signer-runtime', text: `runner can enter ${runtime}, signer's runtime directory, so it reaches every socket there that its mode allows` },
      { code: 'daemon-socket', text: `runner can reach the socket ${socket}, whose daemon runs as uid 2002` },
    ])
  })

  it('passes over a signer\'s runtime directory that is closed, and says it was probed', async (test) => {
    const at = layout(test)
    const runtime = join(at.root, 'run/user', String(at.signer.uid))
    mkdirSync(runtime, { recursive: true })
    await listen(test, join(runtime, 'docker.sock'))
    test.onTestFinished(() => chmodSync(runtime, 0o700))
    chmodSync(runtime, 0o000)
    const report = checkRunner([at.keys], runnerView(at))
    expect(report.findings).toEqual([])
    expect(report.passed).toContain('it cannot list, enter or write to signer\'s runtime directory')
  })

  it('fails when the signer\'s runtime directory cannot be probed', (test) => {
    const at = layout(test)
    mkdirSync(join(at.root, 'run/user'), { recursive: true })
    writeFileSync(join(at.root, 'run/user', String(at.signer.uid)), '')
    expect(codes(checkRunner([at.keys], runnerView(at)))).toEqual(['path-unclear'])
  })

  it('fails when the runner and the signer share a home directory, or one home holds the other', (test) => {
    const at = layout(test)
    const same = checkRunner([at.keys], runnerView(at, { account: { ...at.runner, home: at.signerHome } }))
    expect(codes(same)).toEqual(['shared-home'])
    const inside = checkRunner([at.keys], runnerView(at, { account: { ...at.runner, home: join(at.signerHome, 'runner') } }))
    expect(codes(inside)).toEqual(['shared-home'])
    const around = checkRunner([at.keys], runnerView(at, { account: { ...at.runner, home: join(at.root, 'home') } }))
    expect(codes(around)).toEqual(['shared-home'])
  })

  it('fails when the runner and the signer share a group, by the account database or by the running process', (test) => {
    const at = layout(test)
    const shared: Group = { gid: 100, name: 'users' }
    const signer = { ...at.signer, groups: [SIGNER_GROUP, shared] }
    const accountOf = (uid: number): Account | undefined => uid === signer.uid ? signer : undefined
    const both = checkRunner([at.keys], runnerView(at, { accountOf, account: { ...at.runner, groups: [RUNNER_GROUP, shared] }, processGroups: [RUNNER_GROUP, shared] }))
    expect(both.findings).toEqual([{ code: 'shared-group', text: 'runner and signer are both in the group users' }])
    const database = checkRunner([at.keys], runnerView(at, { accountOf, account: { ...at.runner, groups: [RUNNER_GROUP, shared] } }))
    expect(codes(database)).toEqual(['groups-differ', 'shared-group'])
    const running = checkRunner([at.keys], runnerView(at, { accountOf, processGroups: [RUNNER_GROUP, shared] }))
    expect(codes(running)).toEqual(['groups-differ', 'shared-group'])
  })

  it('fails when a named directory belongs to the account under test', (test) => {
    const at = layout(test)
    const view = runnerView(at)
    const report = checkRunner([at.keys], { ...view, ownerOf: path => path === at.keys ? at.runner.uid : view.ownerOf(path) })
    expect(report.findings).toEqual([{ code: 'same-account', text: `${at.keys} belongs to runner, the account under test` }])
  })

  it('fails when the signer\'s account cannot be told: no owner seen, root as the owner, or an owner the database lacks', (test) => {
    const at = layout(test)
    const unseen = checkRunner([at.keys], runnerView(at, { ownerOf: () => undefined }))
    expect(codes(unseen)).toEqual(['signer-unknown'])
    expect(unseen.findings[0]?.text).toContain('can see no owner')
    const root = checkRunner([at.keys], runnerView(at, { ownerOf: () => 0 }))
    expect(codes(root)).toEqual(['signer-unknown'])
    expect(root.findings[0]?.text).toContain('belongs to root')
    const unknown = checkRunner([at.keys], runnerView(at, { accountOf: () => undefined }))
    expect(codes(unknown)).toEqual(['signer-unknown'])
    expect(unknown.findings[0]?.text).toContain('uid 2002, which the account database does not know')
  })

  it('reads the signer from the nearest directory the runner can see, and names a path twice only once', (test) => {
    const at = layout(test)
    const asked: string[] = []
    const view = runnerView(at)
    const report = checkRunner([at.keys, `${at.keys}/`], { ...view, ownerOf: (path) => {
      asked.push(path)
      return view.ownerOf(path)
    } })
    expect(report.findings).toEqual([])
    // The parent's owner is asked first, for the check that the runner does not own it.
    expect(asked).toEqual([at.signerHome, at.keys, at.signerHome])
    expect(report.passed).toContain('1 named directory')
  })
})

describe.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('the runner-isolation check, as the signer', () => {
  it('passes when the signer owns the named directory and reads every file below it', (test) => {
    const at = layout(test)
    const report = checkSigner([at.keys], signerView(at))
    expect(report.findings).toEqual([])
    expect(report.passed).toBe('--expect-signer: signer (uid 2002) owns 1 named directory and reads 2 files in 2 directories below')
  })

  it('passes over a directory that holds no file yet', (test) => {
    const at = layout(test)
    const view = signerView(at)
    const empty = join(at.signerHome, 'empty')
    mkdirSync(empty)
    expect(checkSigner([empty], view)).toMatchObject({ findings: [], passed: expect.stringContaining('reads 0 files in 1 directory below') })
  })

  it('fails on a mistyped path, so a path the runner cannot reach is known to exist', (test) => {
    const at = layout(test)
    const mistyped = join(at.signerHome, 'kyes')
    const report = checkSigner([at.keys, mistyped], signerView(at))
    expect(report.findings).toEqual([{ code: 'signer-missing', text: `${mistyped} does not exist as signer sees it` }])
  })

  it('fails on a path that is a file, and on one the signer cannot reach', (test) => {
    const at = layout(test)
    const view = signerView(at)
    expect(checkSigner([at.key], view).findings).toEqual([{ code: 'signer-missing', text: `${at.key} is not a directory as signer sees it` }])
    chmodSync(at.keys, 0o000)
    expect(checkSigner([join(at.keys, 'state')], view).findings).toEqual([{ code: 'signer-missing', text: `${join(at.keys, 'state')} cannot be reached as signer sees it` }])
  })

  it('fails on a directory named through a link, and names its real path', (test) => {
    const at = layout(test)
    const view = signerView(at)
    const link = join(at.signerHome, 'current')
    symlinkSync(at.keys, link)
    expect(checkSigner([link], view).findings).toEqual([{ code: 'signer-linked', text: `${link} is reached through a link; name its real path ${at.keys}, which is the one the runner's account must be refused` }])
  })

  it('fails on a link to a file or a directory outside the named directories, which the runner\'s run never probes', (test) => {
    const at = layout(test)
    const view = signerView(at)
    const outside = join(at.root, 'opt/release')
    mkdirSync(join(outside, 'state'), { recursive: true })
    writeFileSync(join(outside, 'targets.pem'), 'not a key\n')
    symlinkSync(join(outside, 'targets.pem'), join(at.keys, 'linked.pem'))
    symlinkSync(join(outside, 'state'), join(at.keys, 'linked-state'))
    expect(checkSigner([at.keys], view).findings).toEqual([
      { code: 'signer-linked', text: `${join(at.keys, 'linked-state')} is a link to ${join(outside, 'state')}, outside the named directories, where the runner's account was not probed; name its directory too, or remove the link` },
      { code: 'signer-linked', text: `${join(at.keys, 'linked.pem')} is a link to ${join(outside, 'targets.pem')}, outside the named directories, where the runner's account was not probed; name its directory too, or remove the link` },
    ])
    expect(main(['--expect-signer', at.keys], () => view, () => undefined)).toBe(1)
    // Naming the directory the links lead to brings it under both runs.
    expect(checkSigner([at.keys, outside], { ...view, ownerOf: path => path === outside ? at.signer.uid : view.ownerOf(path) }).findings).toEqual([])
  })

  it('passes over a link that stays inside the named directories', (test) => {
    const at = layout(test)
    const view = signerView(at)
    symlinkSync(at.key, join(at.keys, 'current.pem'))
    symlinkSync(join(at.keys, 'state'), join(at.keys, 'current-state'))
    expect(checkSigner([at.keys], view).findings).toEqual([])
  })

  it('fails on a file with a second name, wherever that name is', (test) => {
    const at = layout(test)
    const view = signerView(at)
    mkdirSync(join(at.root, 'srv'))
    linkSync(at.key, join(at.root, 'srv/targets.pem'))
    expect(checkSigner([at.keys], view).findings).toEqual([{ code: 'signer-linked', text: `${at.key} has 2 names (hard links), and the runner's account was not probed at the others; keep one name` }])
    expect(main(['--expect-signer', at.keys], () => view, () => undefined)).toBe(1)
  })

  it('fails on a directory that belongs to another account', (test) => {
    const at = layout(test)
    const report = checkSigner([at.runnerHome], { ...signerView(at), ownerOf: () => at.runner.uid })
    expect(report.findings).toEqual([{ code: 'signer-not-owner', text: `${at.runnerHome} belongs to uid 2001, not to signer; --expect-signer runs as the signer` }])
  })

  it('fails on a file or a directory the signer cannot read', (test) => {
    const at = layout(test)
    const view = signerView(at)
    modes({ [at.key]: 0o000, [join(at.keys, 'state')]: 0o000 })
    const report = checkSigner([at.keys], view)
    expect(report.findings).toEqual([
      { code: 'signer-unreadable', text: `signer cannot list ${join(at.keys, 'state')}` },
      { code: 'signer-unreadable', text: `signer cannot read ${at.key}` },
    ])
  })
})

describe('the runner-isolation command', () => {
  it('reads what sudo -n -l said', () => {
    expect(sudoAnswer(0, 'User runner may run the following commands on host:\n    (ALL) NOPASSWD: ALL\n')).toBe('rights')
    expect(sudoAnswer(0, 'User runner is not allowed to run sudo on host.\n')).toBe('none')
    expect(sudoAnswer(1, 'Sorry, user runner may not run sudo on host.\n')).toBe('none')
    expect(sudoAnswer(1, 'sudo: a password is required\n')).toBe('password')
    expect(sudoAnswer(1, 'sudo: interactive authentication is required\n')).toBe('password')
    expect(sudoAnswer(1, 'sudo: unable to resolve host\n')).toBe('unclear')
    expect(sudoAnswer(null, '')).toBe('unclear')
  })

  it('exits 2 without a directory or with an unknown option, before it looks at any account', () => {
    const view = (): never => {
      throw new Error('the account view must not be read')
    }
    expect(main([], view, () => undefined)).toBe(2)
    expect(main(['--expect-signer'], view, () => undefined)).toBe(2)
    expect(main(['--signer', '/x'], view, () => undefined)).toBe(2)
  })

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('prints one line per finding and exits 1, and one line and exits 0 when it passes', (test) => {
    const at = layout(test)
    const lines: string[] = []
    modes({ [at.signerHome]: 0o400 })
    expect(main([at.keys], () => runnerView(at, { sudo: () => 'rights' }), line => lines.push(line))).toBe(1)
    expect(lines).toEqual([
      `runner-isolation: runner can list ${at.signerHome}, the parent of ${at.keys}`,
      'runner-isolation: runner has a sudo right: sudo -n -l lists one',
      'runner-isolation: failed with 2 findings',
    ])
    lines.length = 0
    modes({ [at.signerHome]: 0o000 })
    expect(main([at.keys], () => runnerView(at, { sudo: () => 'password' }), line => lines.push(line))).toBe(1)
    expect(lines).toHaveLength(2)
    expect(lines[0]).toMatch(/^runner-isolation: sudo asks runner for a password before it lists anything/u)
    expect(lines[1]).toBe('runner-isolation: failed with 1 finding')
    lines.length = 0
    expect(main([at.keys], () => runnerView(at, { sudo: () => 'none' }), line => lines.push(line))).toBe(0)
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatch(/^runner-isolation: passed: runner \(uid 2001\) cannot list/u)
    lines.length = 0
    expect(main(['--expect-signer', at.keys], () => signerView(at), line => lines.push(line))).toBe(0)
    expect(lines).toEqual(['runner-isolation: passed: --expect-signer: signer (uid 2002) owns 1 named directory and reads 2 files in 2 directories below'])
  })

  it('exits 1 when the account database does not know the account running it or cannot be asked', () => {
    const lines: string[] = []
    const unknown = (): never => {
      throw new Error('the account database does not know uid 7, the account running this command')
    }
    expect(main(['/x'], unknown, line => lines.push(line))).toBe(1)
    expect(lines).toEqual(['runner-isolation: failed: the account database does not know uid 7, the account running this command'])
  })

  it('exits 1 when the account database fails while the signer is looked up', (test) => {
    const at = layout(test)
    const lines: string[] = []
    const accountOf = (): never => {
      throw new Error('the account database could not be asked: getent passwd 2002 exited 1')
    }
    expect(main([at.keys], () => runnerView(at, { accountOf }), line => lines.push(line))).toBe(1)
    expect(lines).toEqual(['runner-isolation: failed: the account database could not be asked: getent passwd 2002 exited 1'])
  })

  it('reads a line of getent passwd, and refuses one without a name or a home directory', () => {
    expect(passwdEntry('signer:x:2002:2002:Release signer:/home/signer:/usr/sbin/nologin')).toEqual({ name: 'signer', home: '/home/signer' })
    expect(passwdEntry('signer:x:2002:2002::')).toBeUndefined()
    expect(passwdEntry('')).toBeUndefined()
  })

  it('reads DOCKER_HOST as a Unix socket to probe or a daemon over the network', () => {
    expect(dockerHost(undefined)).toEqual({})
    expect(dockerHost('')).toEqual({})
    expect(dockerHost('unix:///run/user/2001/docker.sock')).toEqual({ socket: '/run/user/2001/docker.sock' })
    expect(dockerHost('tcp://192.0.2.1:2376')).toEqual({ remote: 'tcp://192.0.2.1:2376' })
    expect(dockerHost('ssh://admin@192.0.2.1')).toEqual({ remote: 'ssh://admin@192.0.2.1' })
  })
})
