/**
 * The issue tool's settings, read from `settings.json` beside this module: the owner's GitHub account, which alone may
 * mark an issue as a task, and the hours after which a claim with no linked pull request and no push lapses.
 *
 * @module @delorun/tools/issues/settings
 */
import { z } from 'zod'

/** The settings file, relative to the repository root. */
export const SETTINGS_PATH = 'delorun/apps/tools/src/issues/settings.json'

const settingsSchema = z.strictObject({
  owner: z.string().regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/u, { error: 'must be a GitHub login' }),
  claimLapseHours: z.number().int().positive(),
})

/** The issue tool's settings. */
export type IssueSettings = z.infer<typeof settingsSchema>

/**
 * Parse the text of the settings file.
 * @param json - the file's text.
 * @returns the settings.
 * @throws Error naming the file and each problem when the text is not JSON or a field is missing or malformed.
 */
export function parseSettings(json: string): IssueSettings {
  let value: unknown
  try {
    value = JSON.parse(json)
  } catch (error) {
    throw new Error(`${SETTINGS_PATH} is not JSON: ${error instanceof Error ? error.message : String(error)}`)
  }
  const parsed = settingsSchema.safeParse(value)
  if (!parsed.success) {
    throw new Error(`${SETTINGS_PATH}: ${parsed.error.issues.map(issue => `${issue.path.join('.') || 'settings'} ${issue.message}`).join('; ')}`)
  }
  return parsed.data
}
