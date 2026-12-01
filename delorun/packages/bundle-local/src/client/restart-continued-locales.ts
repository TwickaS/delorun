/** The copy of the line in a turn that Delorun's restart paused and the new Host continued. */

/** English dictionary. */
export const en = {
  'line': 'Paused while Delorun restarted, then continued.',
} as const

/** Chinese dictionary. */
export const zh: Record<keyof typeof en, string> = {
  'line': '在 Delorun 重启期间暂停，随后继续。',
}

/** A key of the dictionary. */
export type RestartContinuedLocaleKey = keyof typeof en
