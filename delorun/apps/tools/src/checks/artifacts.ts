/**
 * The built artifacts the journey, shake and the closure lane build a release from. The closure build takes the worktree's
 * artifacts as they stand (`build-closure.ts --artifacts existing`) and refuses them unless the build stamp names HEAD and
 * no tracked file differs from it, so a run that reached those checks with a stale stamp failed last, after the whole
 * tier had passed. A stamp of another commit, or none, now plans `build:artifacts` before them ({@link staleStamp}); a run
 * that cannot build them refuses before it asks for slots ({@link artifactsRefusal}).
 *
 * @module @delorun/tools/checks/artifacts
 */
import type { BuildStamp } from '../../../../../scripts/build-stamp.ts'
import { CLOSURE_CHECK_ID } from './closure.ts'
import { JOURNEY_CHECK_ID, SHAKE_CHECK_ID } from './plan.ts'

/** The checks that build a release from the worktree's artifacts. */
export const ARTIFACT_READERS: readonly string[] = [JOURNEY_CHECK_ID, SHAKE_CHECK_ID, CLOSURE_CHECK_ID]

/** The check that builds the artifacts and writes the stamp. */
export const ARTIFACTS_BUILD_ID = 'build:artifacts'

/**
 * Why the build stamp does not stand for HEAD.
 * @param head - HEAD's commit.
 * @param stamp - the stamp `scripts/build-stamp.ts` reads, or undefined when there is none.
 * @returns the reason, or undefined when the stamp names HEAD.
 */
export function staleStamp(head: string, stamp: BuildStamp | undefined): string | undefined {
  if (stamp === undefined) return 'no build stamp: no clean `pnpm run build:artifacts` wrote these artifacts'
  return stamp.commit === head ? undefined : `the build stamp names ${stamp.commit}, not HEAD ${head}`
}

/** What {@link artifactsRefusal} reads about the worktree. */
export interface ArtifactFacts {
  /** HEAD's commit. */
  readonly head: string
  /** Why the stamp does not stand for HEAD, from {@link staleStamp}; undefined when it does. */
  readonly stale: string | undefined
  /**
   * Whether every tracked file equals HEAD. Called only when a check that reads the artifacts will run.
   * @returns true when no tracked file differs.
   */
  readonly trackedClean: () => boolean
}

/**
 * The refusal for a run whose journey or closure lane would fail on the artifacts whatever the other checks do: tracked
 * files differ from HEAD, so the closure build refuses the artifacts and a build writes no stamp; or the stamp is stale and
 * the run does not build them, because `build:artifacts` is skipped.
 * @param running - the checks the run will start, without those a stored pass serves or the host declines.
 * @param facts - HEAD, the stamp's state and whether the tracked files are clean.
 * @returns one actionable sentence, or undefined when the run may go on.
 */
export function artifactsRefusal(running: readonly { readonly id: string }[], facts: ArtifactFacts): string | undefined {
  const readers = running.filter(check => ARTIFACT_READERS.includes(check.id)).map(check => check.id)
  if (readers.length === 0) return undefined
  const subject = `${readers.join(' and ')} build${readers.length === 1 ? 's' : ''} a release from this worktree's artifacts`
  if (!facts.trackedClean()) return `${subject}, which the closure build accepts only when no tracked file differs from HEAD; commit or restore the changed files first`
  if (facts.stale !== undefined && !running.some(check => check.id === ARTIFACTS_BUILD_ID)) {
    return `${subject}, and ${facts.stale}; this run does not build them (${ARTIFACTS_BUILD_ID} is skipped), so run \`pnpm run build:artifacts\` at ${facts.head} first`
  }
  return undefined
}
