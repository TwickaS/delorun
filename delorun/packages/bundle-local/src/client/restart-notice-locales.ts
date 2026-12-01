/** The restart notice's copy: what hot reload could not swap, and how to restart. */

/** English dictionary. */
export const en = {
  'title': 'Restart needed',
  'line': 'Some changes run only after Delorun restarts. Run `delorun stop`, then `delorun start`, when no chat is working.',
  'profile': 'The setup changed in a way that runs only after a restart.',
  'more': 'and {count} more',
  'moreAtLeast': 'and at least {count} more',
}

/** Chinese dictionary. */
export const zh: typeof en = {
  'title': '需要重启',
  'line': '部分改动要在 Delorun 重启后才会生效。请在没有 chat 正在运行时，先运行 `delorun stop`，再运行 `delorun start`。',
  'profile': '设置的这次改动要在重启后才会生效。',
  'more': '另有 {count} 个',
  'moreAtLeast': '另有至少 {count} 个',
}
/** A key of the restart notice's dictionary. */
export type RestartNoticeLocaleKey = keyof typeof en
