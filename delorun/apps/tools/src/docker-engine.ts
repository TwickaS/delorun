/**
 * What the Docker engine is, for the tools that start containers: whether it is rootless. On a rootless engine a
 * container's uid 0 is the caller's own uid and every other container uid maps to a subordinate uid, which changes who
 * may write a mounted host folder. The release's native build and the compat bench both read it from here.
 *
 * @module @delorun/tools/docker-engine
 */

/** What one `docker` command left behind. */
export interface EngineAnswer {
  /** The exit status, or null when the command ended by a signal. */
  readonly status: number | null
  /** Standard output. */
  readonly stdout: string
  /** Standard error. */
  readonly stderr: string
}

/**
 * Runs `docker <args>` to its end. `inherit` passes the command's output through to the caller's terminal instead of
 * capturing it.
 */
export type EngineDocker = (args: readonly string[], inherit: boolean) => EngineAnswer

/**
 * Whether the engine is rootless: it lists `name=rootless` among its `SecurityOptions`, the test the supervisor's
 * capability inspection applies.
 * @param docker - the Docker command.
 * @returns true when the engine is rootless.
 * @throws Error when the engine does not answer.
 */
export function engineIsRootless(docker: EngineDocker): boolean {
  const info = docker(['info', '--format', '{{json .SecurityOptions}}'], false)
  if (info.status !== 0) throw new Error(`docker info failed with ${String(info.status)}${info.stderr.trim() === '' ? '' : `: ${info.stderr.trim()}`}`)
  const options = JSON.parse(info.stdout) as readonly string[] | null
  return (options ?? []).some(option => option.includes('name=rootless'))
}
