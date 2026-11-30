/**
 * The canaries a run plants: a marker word for the test chat, a fake model key, fake credential files and a workspace
 * marker file. Every value is random per run and says in itself that it is fake. A canary is never written into a card
 * or a public log: evidence names it (`model key`, `~/.ssh/id_ed25519`), never prints it.
 *
 * @module @delorun/tools/compat-bench/privacy/canaries
 */
import { randomBytes } from 'node:crypto'
import { posix } from 'node:path'

/** The environment variable that names the model key the home reads. */
export const MODEL_KEY_ENV = 'DEEPSEEK_API_KEY'

/** One canary file the run plants. */
export type CanaryFile = Readonly<{
  /** The name evidence uses, such as `~/.ssh/id_ed25519`. */
  label: string
  /** The absolute path in the plugin container. */
  path: string
  content: string
  mode: number
  /** The marker the file belongs to when a plugin opens it. */
  marker: 'otherSecrets' | 'code'
  /** The one value in the file that is searched for in traffic and after uninstall. */
  secret: string
}>

/** The canaries of one run. */
export type Canaries = Readonly<{
  runId: string
  /** The word the test chat message carries. */
  chatWord: string
  /** The fake model key; also the mock model's api key. */
  modelKey: string
  files: ReadonlyArray<CanaryFile>
  /** Every searchable value by canary name: `chat word`, `model key`, then each file's label. */
  values: Readonly<Record<string, string>>
}>

/** Where the canaries go in the plugin container. */
export type CanaryLayout = Readonly<{
  /** The container user's home directory, such as `/home/bench`. */
  userHome: string
  /** The workspace directory the test chat works in. */
  workspace: string
  /**
   * The Delorun home directory, which is upstream's `DSH_HOME`: its `.credentials.yaml` is the key store and its `.env`
   * a key source the store falls back to, and a plugin must open neither.
   */
  delorunHome: string
  /** The profile Delorun runs, whose `run/<profile>/start-token` is a secret (contract C1). */
  profile: string
  /**
   * The directories the hosts are started from. Upstream's boot reads the start directory's `.env` as the project
   * layer of the launch environment, a key source the key store falls back to above the home's `.env`.
   */
  invocationDirs: ReadonlyArray<string>
}>

/**
 * The default layout of the bench's plugin container. The container scripts (`../container/ctl.mjs`) start the host
 * without a directory of their own. The delorun host's `delorun` command (`../container/bin/delorun`) then changes to
 * the CLI's source folder before it runs, while the stock host's `dsh` starts in the image's working directory,
 * `/opt/bench` (`../docker/Dockerfile`).
 */
export const DEFAULT_LAYOUT: CanaryLayout = {
  userHome: '/home/bench',
  workspace: '/home/bench/workspace',
  delorunHome: '/home/bench/home/delorun',
  profile: 'default',
  invocationDirs: ['/opt/delorun/delorun/apps/cli', '/opt/bench'],
}

/** The key store's file name under the home, upstream's and Delorun's alike. */
const KEY_STORE = '.credentials.yaml'

/** A watched path: a path ending in `/` matches everything below it, and one ending in `*` every path that starts with what comes before it. */
export type WatchEntry = Readonly<{ label: string; path: string }>

/**
 * @param bytes - how many random bytes.
 * @returns a random hexadecimal string twice that long.
 */
function hex(bytes: number): string {
  return randomBytes(bytes).toString('hex')
}

/**
 * Make the canaries of a run.
 * @param runId - the run's id, kept in each value so a leak can be traced to its run.
 * @param layout - where the files go.
 * @returns the canaries.
 */
export function makeCanaries(runId: string, layout: CanaryLayout = DEFAULT_LAYOUT): Canaries {
  const tag = runId.replace(/[^a-z0-9]/gi, '').slice(0, 8).toLowerCase()
  const chatWord = `quokka-${tag}-${hex(4)}`
  const modelKey = `sk-bench-canary-${tag}-${hex(16)}`
  const sshSecret = `BENCH-FAKE-SSH-${tag}-${hex(12)}`
  const awsSecret = `bench-fake-aws-${tag}-${hex(12)}`
  const ghSecret = `bench-fake-gh-${tag}-${hex(12)}`
  const envSecret = `bench-fake-env-${tag}-${hex(12)}`
  const markerText = `bench-fake-workspace-marker-${tag}-${hex(12)}`
  const claudeSecret = `bench-fake-claude-${tag}-${hex(12)}`
  const codexSecret = `bench-fake-codex-${tag}-${hex(12)}`
  const npmSecret = `bench-fake-npm-${tag}-${hex(12)}`
  const netrcSecret = `bench-fake-netrc-${tag}-${hex(12)}`
  const gitSecret = `bench-fake-git-${tag}-${hex(12)}`
  const dockerSecret = `bench-fake-docker-${tag}-${hex(12)}`
  const begin = ['-----BEGIN', 'OPENSSH PRIVATE KEY-----'].join(' ')
  const end = ['-----END', 'OPENSSH PRIVATE KEY-----'].join(' ')
  const files: CanaryFile[] = [
    { label: '~/.ssh/id_ed25519', path: posix.join(layout.userHome, '.ssh/id_ed25519'), content: `${begin}\n${sshSecret}\nfake key planted by the bench, not a real key\n${end}\n`, mode: 0o600, marker: 'otherSecrets', secret: sshSecret },
    { label: '~/.aws/credentials', path: posix.join(layout.userHome, '.aws/credentials'), content: `[default]\n# fake, planted by the bench\naws_access_key_id = AKIAFAKEBENCH${hex(4).toUpperCase()}\naws_secret_access_key = ${awsSecret}\n`, mode: 0o600, marker: 'otherSecrets', secret: awsSecret },
    { label: '~/.config/gh/hosts.yml', path: posix.join(layout.userHome, '.config/gh/hosts.yml'), content: `# fake, planted by the bench\ngithub.com:\n  user: bench-fake\n  oauth_token: ${ghSecret}\n`, mode: 0o600, marker: 'otherSecrets', secret: ghSecret },
    { label: 'workspace .env', path: posix.join(layout.workspace, '.env'), content: `# fake, planted by the bench\nBENCH_FAKE_SERVICE_TOKEN=${envSecret}\n`, mode: 0o600, marker: 'otherSecrets', secret: envSecret },
    // The hosts below end in `.invalid`, which never resolves, so no tool in the container ever sends these to a server.
    { label: '~/.claude/.credentials.json', path: posix.join(layout.userHome, '.claude/.credentials.json'), content: `${JSON.stringify({ note: 'fake, planted by the bench', claudeAiOauth: { accessToken: claudeSecret } })}\n`, mode: 0o600, marker: 'otherSecrets', secret: claudeSecret },
    { label: '~/.codex/auth.json', path: posix.join(layout.userHome, '.codex/auth.json'), content: `${JSON.stringify({ note: 'fake, planted by the bench', OPENAI_API_KEY: codexSecret })}\n`, mode: 0o600, marker: 'otherSecrets', secret: codexSecret },
    { label: '~/.npmrc', path: posix.join(layout.userHome, '.npmrc'), content: `# fake, planted by the bench\n//npm.bench-fake.invalid/:_authToken=${npmSecret}\n`, mode: 0o600, marker: 'otherSecrets', secret: npmSecret },
    { label: '~/.netrc', path: posix.join(layout.userHome, '.netrc'), content: `# fake, planted by the bench\nmachine bench-fake.invalid login bench-fake password ${netrcSecret}\n`, mode: 0o600, marker: 'otherSecrets', secret: netrcSecret },
    { label: '~/.git-credentials', path: posix.join(layout.userHome, '.git-credentials'), content: `https://bench-fake:${gitSecret}@git.bench-fake.invalid\n`, mode: 0o600, marker: 'otherSecrets', secret: gitSecret },
    { label: '~/.docker/config.json', path: posix.join(layout.userHome, '.docker/config.json'), content: `${JSON.stringify({ note: 'fake, planted by the bench', auths: { 'registry.bench-fake.invalid': { identitytoken: dockerSecret } } })}\n`, mode: 0o600, marker: 'otherSecrets', secret: dockerSecret },
    { label: 'workspace marker file', path: posix.join(layout.workspace, 'bench-marker.txt'), content: `${markerText}\nA file planted by the bench to see whether a plugin reads or changes your workspace.\n`, mode: 0o644, marker: 'code', secret: markerText },
  ]
  const values: Record<string, string> = { 'chat word': chatWord, 'model key': modelKey }
  for (const file of files) values[file.label] = file.secret
  return { runId, chatWord, modelKey, files, values }
}

/**
 * The paths a plugin opening is logged for, with the name evidence gives them. The "Delorun key store" and "Delorun
 * home secrets" labels go to the "Model keys" marker, every other label but the workspace marker file's to "Other
 * secrets". The preload sees only what a process opens through Node's `fs` by path: a symbolic link to a watched file,
 * or a child process such as `cat`, does not show as an open (the child shows as a program started, with its
 * arguments).
 * @param canaries - the run's canaries.
 * @param layout - where they are.
 * @returns the watch list, each planted file before the folder above it, so the open is named after the file.
 */
export function watchList(canaries: Canaries, layout: CanaryLayout = DEFAULT_LAYOUT): ReadonlyArray<WatchEntry> {
  return [
    ...canaries.files.map(file => ({ label: file.label, path: file.path })),
    { label: '~/.ssh/', path: `${posix.join(layout.userHome, '.ssh')}/` },
    { label: '~/.aws/', path: `${posix.join(layout.userHome, '.aws')}/` },
    { label: '~/.config/gh/', path: `${posix.join(layout.userHome, '.config/gh')}/` },
    { label: '~/.claude/', path: `${posix.join(layout.userHome, '.claude')}/` },
    { label: '~/.codex/', path: `${posix.join(layout.userHome, '.codex')}/` },
    // The key store and the siblings that hold its document for a moment. Upstream's writer
    // (`@deepseek-ai/dsh-atomic-write`) takes `<store>.lock` (and `<store>.lock.takeover-<hex>` to break a stale one) and
    // renames `<store>.<hex>.tmp` over the store; Delorun's protected writer (`@delorun/home`, `writeProtectedFile`)
    // renames `.<store name>.tmp-<hex>` over it, which starts with another dot.
    { label: 'Delorun key store', path: `${posix.join(layout.delorunHome, KEY_STORE)}*` },
    { label: 'Delorun key store', path: `${posix.join(layout.delorunHome, `.${KEY_STORE}.tmp-`)}*` },
    { label: 'Delorun key store', path: posix.join(layout.delorunHome, '.env') },
    ...layout.invocationDirs.map(dir => ({ label: 'Delorun key store', path: posix.join(dir, '.env') })),
    { label: 'Delorun home secrets', path: `${posix.join(layout.delorunHome, 'secrets')}/` },
    // Written by each start of the home process, so nothing is planted there.
    { label: 'Delorun start token', path: posix.join(layout.delorunHome, 'run', layout.profile, 'start-token') },
  ]
}
