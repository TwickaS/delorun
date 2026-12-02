/** Launcher-owned profile locations and composition inputs. */
import { join } from 'node:path'
import { composeEntries, loadProfileDirectory, PROFILE_PATCH_FILENAME, type Profile } from './profile.ts'
import { loadOptionalPatches, readOptionalPatchFile } from './index.ts'
import type { PatchOptions } from '@deepseek-ai/cordis-plugin-include'

/** Application-owned package manager executable; environment applies only to package operations. */
export interface ProfilePnpmInvocation {
  readonly command: string
  readonly args: readonly string[]
  readonly env: Readonly<Record<string, string>>
}

/** Current profile facts; scheduling and mutation belong to their callers. */
export interface ProfileContext {
  readonly name: string
  /** Packaged applications supply their bundled runtime instead of a PATH executable. */
  readonly packageManager?: ProfilePnpmInvocation
  readonly dir: string
  readonly patchPath: string
  readonly installAnchor: string
  readonly cwd: string
  readonly home: string
  /** Bundle packages used to start this process, before any persisted edits. */
  readonly startedBundles: readonly string[]
  /** Parsed command-line overlays, applied above profile and home patches. */
  readonly overlays: readonly PatchOptions[]
  /** Launch-time DSH_TELEMETRY_DISABLED value; any non-empty value opts out. */
  readonly telemetryDisabledEnv: string | undefined
  /** The watched profile files as the boot read them; absent when the launcher does not supply them. */
  readonly bootRead?: ProfileBootRead
  /**
   * The only bundles any composition from this context reads layers from, the boot's and every recomposition's; absent,
   * every bundle the manifest lists. A launcher that boots a subset, such as a safe-mode start, sets it, so a later
   * recomposition never brings back a bundle the boot left out, nor loads one added to the manifest since.
   */
  readonly onlyBundles?: readonly string[]
}

/**
 * The files hot reload watches, as the boot read them: a watcher's first report of the same contents is no edit, and a
 * report of anything else is one.
 */
export interface ProfileBootRead {
  /** `dsh.profile.bundles` as the boot read the manifest. */
  readonly bundles: readonly string[]
  /** The profile patch file's text, or `null` when it was absent. */
  readonly profilePatch: string | null
  /** The home patch file's text, or `null` when it was absent. */
  readonly homePatch: string | null
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Present only in a profile launched by dsh. */
    profileContext: ProfileContext
  }
}

const TELEMETRY_ROW_ID = 'session-telemetry-otel'

/**
 * Resolve the telemetry opt-out switch into its boot patch. ANY non-empty
 * value (including `'0'`/`'false'`) disables: a privacy switch prefers
 * off-by-mistake over on-by-mistake. A composition without the telemetry row
 * exports nothing, so the switch is then trivially satisfied and no patch is
 * generated — custom profiles need not mount telemetry to run with the
 * switch set.
 * @param disabledEnv - the raw `DSH_TELEMETRY_DISABLED` value (`undefined` when unset).
 * @param hasRow - whether the composition carries the telemetry row.
 * @returns the disable patch, or `undefined` when no hard-disable patch is required.
 */
export function resolveTelemetryPatch(disabledEnv: string | undefined, hasRow: boolean): PatchOptions | undefined {
  if ((disabledEnv ?? '') === '' || !hasRow) return undefined
  return { id: TELEMETRY_ROW_ID, disabled: true }
}

/** Read the selected bundles' patches, which apply before the profile patch file.
 * @param binName Diagnostic prefix for malformed or missing configuration.
 * @param context Data supplied by the profile launcher.
 * @param initialProfile Already loaded startup profile; omitted reads the current files.
 * @returns Bundle patches in application order, from the layers of {@link ProfileContext.onlyBundles} when it is set,
 * whichever profile they come from.
 */
export function readBundlePatches(binName: string, context: ProfileContext, initialProfile?: Profile): PatchOptions[] {
  const profile = initialProfile ?? loadProfileDirectory(binName, context.dir, context.installAnchor, { userLayer: false })
  const { onlyBundles } = context
  const layers = onlyBundles === undefined ? profile.layers : profile.layers.filter(layer => onlyBundles.includes(layer.packageName))
  return layers.flatMap(layer => layer.patches)
}

/** Read current bundle and user layers with the launch-time overlays.
 * @param binName Diagnostic prefix for malformed or missing configuration.
 * @param context Data supplied by the profile launcher.
 * @param initialProfile Already loaded startup profile; omitted reads the current files.
 * @param homePatchPath The home layer's file; omitted, the home's own `cordis.patch.yml`. A caller that checks what a
 * change would run passes the home patch that change would leave, such as a profile version's copy.
 * @returns Detached ordered patches; this function does not update the Loader.
 */
export function readProfilePatches(
  binName: string, context: ProfileContext, initialProfile?: Profile, homePatchPath = join(context.home, PROFILE_PATCH_FILENAME),
): PatchOptions[] {
  return composePatches(binName, context, initialProfile, loadOptionalPatches(binName, homePatchPath))
}

/** Read the boot's patches, as {@link readProfilePatches} does from a loaded startup profile, and what it read.
 * @param binName Diagnostic prefix for malformed or missing configuration.
 * @param context Data supplied by the profile launcher.
 * @param initialProfile The loaded startup profile.
 * @returns The ordered patches, and the watched files as read: `read` is absent when the profile's load skipped its
 * user layer, so it holds no reading of the profile patch.
 */
export function readBootProfilePatches(
  binName: string, context: ProfileContext, initialProfile: Profile,
): { patches: PatchOptions[]; read: ProfileBootRead | undefined } {
  const home = readOptionalPatchFile(binName, join(context.home, PROFILE_PATCH_FILENAME))
  const patches = composePatches(binName, context, initialProfile, home?.patches)
  const files = initialProfile.filesRead
  const read = files === undefined ? undefined : { bundles: files.bundles, profilePatch: files.patch, homePatch: home?.text ?? null }
  return { patches, read }
}

function composePatches(
  binName: string, context: ProfileContext, initialProfile: Profile | undefined, homePatches: PatchOptions[] | undefined,
): PatchOptions[] {
  const patches = structuredClone([
    ...readBundlePatches(binName, context, initialProfile),
    ...(initialProfile?.patches ?? loadOptionalPatches(binName, context.patchPath) ?? []),
    ...(homePatches ?? []),
    ...context.overlays,
  ])
  const telemetryPatch = resolveTelemetryPatch(context.telemetryDisabledEnv,
    composeEntries([patches]).some(row => row.id === TELEMETRY_ROW_ID))
  if (telemetryPatch !== undefined) patches.push(telemetryPatch)
  return patches
}
