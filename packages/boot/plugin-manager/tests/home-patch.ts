/**
 * A stand-in for the `profileHomePatch` service a Delorun profile provides, shared by the specs that restore a version
 * holding a home patch.
 */
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PROFILE_FILES, ProfileHistory, type ProfileVersionId } from '../src/history.ts'
import type { ProfileHomePatch } from '../src/types.ts'

/** The profile file a version holds the home patch in, as `@delorun/profile-safety` names it. */
export const HOME_PATCH_COPY = 'home-cordis.patch.yml'

/**
 * A stand-in for the `profileHomePatch` service a Delorun profile provides: the home patch is a file beside the profile,
 * and a version holds it as a copy inside the profile, which the history tracks beside the managed files.
 * @param home - the Harness home.
 * @param profileDir - the profile directory.
 * @returns the service, and the home patch's path.
 */
export function homePatchService(home: string, profileDir: string): { service: ProfileHomePatch; patch: string } {
  const patch = join(home, 'cordis.patch.yml')
  const copy = join(profileDir, HOME_PATCH_COPY)
  const read = (path: string): string | undefined => existsSync(path) ? readFileSync(path, 'utf8') : undefined
  const history = (): ProfileHistory => new ProfileHistory(profileDir, [...PROFILE_FILES, HOME_PATCH_COPY], 'git', 30_000)
  const held = async (version: ProfileVersionId): Promise<string | undefined> => (await history().filesAt(version)).get(HOME_PATCH_COPY)
  return {
    patch,
    service: {
      copyFilename: HOME_PATCH_COPY,
      mirror: async () => {
        const previous = read(copy)
        const text = read(patch)
        if (text === undefined) rmSync(copy, { force: true })
        else writeFileSync(copy, text)
        return previous
      },
      restoreCopy: async (text) => {
        if (text === undefined) rmSync(copy, { force: true })
        else writeFileSync(copy, text)
      },
      differs: async (version) => {
        const text = await held(version)
        return text !== undefined && text !== read(patch)
      },
      restore: async (version) => {
        const text = await held(version)
        if (text === undefined || text === read(patch)) return false
        writeFileSync(patch, text)
        return true
      },
    },
  }
}
