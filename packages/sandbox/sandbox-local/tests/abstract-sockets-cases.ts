/**
 * The three cases of `abstract-sockets.e2e.ts`, run in a process of their own, which the spec starts inside a user and
 * network namespace of their own. Each case binds an abstract listener; Linux ties abstract names to
 * the network namespace, so inside that namespace no other process on the machine sees the listener, and no other
 * process's open-network wrap is refused while the cases run. Writes one JSON {@link AbstractSocketReport} line to
 * standard output.
 */
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { createServer } from 'node:net'
import { Context } from '@deepseek-ai/cordis'
import type { SandboxPolicy } from '@deepseek-ai/dsh-sandbox'
import { LocalSandboxProvider } from '@deepseek-ai/dsh-sandbox-local'

/** What each case did. */
export interface AbstractSocketReport {
  /** An open-network wrap while a listener exists: the listener's name and the refusal's code and message, if any. */
  readonly refused: { readonly name: string; readonly code?: string; readonly message?: string }
  /** What a command run with the risk accepted read from the listener. */
  readonly accepted: string
  /** What a command run with an `off` network read from the listener. */
  readonly off: string
}

const open: SandboxPolicy = { mode: 'read-only', workspaceRoot: '/' }

/**
 * Run `use` while an abstract listener that answers `reached` exists.
 * @param use - receives the listener's name with its leading `@`.
 * @returns what `use` returns.
 */
async function withListener<T>(use: (name: string) => Promise<T>): Promise<T> {
  const name = `@dsh-abstract-check-${randomBytes(8).toString('hex')}`
  const server = createServer(socket => socket.end('reached\n'))
  // A leading NUL byte makes the kernel bind an abstract name.
  await new Promise<void>(resolve => server.listen(`\0${name.slice(1)}`, resolve))
  try {
    return await use(name)
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
}

/**
 * Run `use` with a fresh local sandbox provider.
 * @param use - receives the provider.
 * @returns what `use` returns.
 */
async function withSandbox<T>(use: (sandbox: LocalSandboxProvider) => Promise<T>): Promise<T> {
  const ctx = new Context()
  try {
    await ctx.plugin(LocalSandboxProvider, {})
    return await use(ctx.sandbox as LocalSandboxProvider)
  } finally {
    await ctx.fiber.dispose()
  }
}

/**
 * Run a Node program under a policy and collect its standard output.
 * @param policy - the policy.
 * @param program - the program's source.
 * @returns its standard output.
 */
function run(policy: SandboxPolicy, program: string): Promise<string> {
  return withSandbox(async (sandbox) => {
    const confined = await sandbox.confine([process.execPath, '-e', program], policy)
    return await new Promise<string>((resolve) => {
      const child = spawn(confined.argv[0] as string, confined.argv.slice(1), { stdio: ['ignore', 'pipe', 'inherit'] })
      let out = ''
      child.stdout.on('data', (chunk: Buffer) => { out += chunk.toString() })
      child.on('close', () => { resolve(out) })
    })
  })
}

/**
 * A Node program that connects to an abstract name and prints what it reads, or the connection's error code.
 * @param name - the name with its leading `@`.
 * @returns the program's source.
 */
function connect(name: string): string {
  return `const s = require('node:net').connect('\\0' + ${JSON.stringify(name.slice(1))}); let out = ''; s.on('data', d => { out += d }); s.on('end', () => { process.stdout.write(out) }); s.on('error', e => { process.stdout.write('error ' + e.code + '\\n') })`
}

/**
 * Run the three cases one after another, each with a listener of its own.
 * @returns the report.
 */
async function cases(): Promise<AbstractSocketReport> {
  const refused = await withListener(name => withSandbox(sandbox => sandbox.confine(['true'], open).then(
    () => ({ name }),
    (error: unknown) => {
      const { code, message } = error as { readonly code?: string; readonly message?: string }
      return { name, ...code === undefined ? {} : { code }, ...message === undefined ? {} : { message } }
    },
  )))
  const accepted = await withListener(name => run({ ...open, network: { mode: 'host', abstractSockets: 'accepted' } }, connect(name)))
  const off = await withListener(name => run({ ...open, network: { mode: 'off' } }, connect(name)))
  return { refused, accepted, off }
}

cases().then(
  (report) => { process.stdout.write(`${JSON.stringify(report)}\n`) },
  (error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`)
    process.exitCode = 1
  },
)
