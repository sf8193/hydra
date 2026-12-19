/** What a chat server has not granted the bot that hydra uses: where, and what, in the platform's own words. */
export interface PermissionGap {
  /** The server's name. */
  server: string
  /** Permission names as the server's settings show them, e.g. `Pin Messages`. Never empty. */
  missing: string[]
}

/**
 * One line per gap, for `hydra health` and the boot log: `<server>: missing Pin Messages, Add Reactions (the bot's role; a channel may grant it)`.
 * The check reads the role, not each channel's own settings, and the line says so.
 */
export function permissionGapLine(gap: PermissionGap): string {
  return `${gap.server}: missing ${gap.missing.join(', ')} (the bot's role; a channel may grant it)`
}
