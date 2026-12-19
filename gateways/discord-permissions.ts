import type { PermissionsBitField } from 'discord.js'
import { permissionGapLine, type PermissionGap } from '../shared/permission-gaps.js'
import { DISCORD_PIN_PERMISSION, DISCORD_USED_PERMISSIONS, heldBy } from '../shared/discord-permissions.js'

/** One entry per guild where the bot's member lacks something hydra uses. A guild whose bot member is not cached is skipped: a guess would be a false alarm. */
export function discordPermissionGaps(guilds: Iterable<{ name: string; members: { me: { permissions: PermissionsBitField } | null } }>): PermissionGap[] {
  const gaps: PermissionGap[] = []
  for (const g of guilds) {
    const me = g.members.me
    if (!me) continue
    // `has` counts Administrator as holding everything; a plain `missing` per flag keeps that and names each gap in the order of the list.
    const missing = DISCORD_USED_PERMISSIONS.filter(p => !heldBy(p).some(bit => me.permissions.has(bit))).map(p => p.label)
    if (missing.length) gaps.push({ server: g.name, missing })
  }
  return gaps
}

/** Discord's code for a refusal on permissions. */
const MISSING_PERMISSIONS = 50013

/**
 * A pin refused for permissions says which permission, where and on which server; any other failure goes on as it was.
 * Discord's refusal does not say whether the role or the channel's own settings withheld it, so neither does this.
 */
export function pinRefusal(err: unknown, msg: { guild?: { name: string } | null; channel?: object | null }): unknown {
  if ((err as { code?: unknown })?.code !== MISSING_PERMISSIONS) return err
  const name = msg.channel && 'name' in msg.channel ? msg.channel.name : null // a DM has none
  const channel = typeof name === 'string' && name ? `#${name}` : 'this channel'
  return new Error(`Discord refused: the bot lacks ${DISCORD_PIN_PERMISSION.label} in ${channel} on ${msg.guild?.name ?? 'this server'} (role or channel setting)`)
}

/**
 * Boot: fetch the bot's own member in each guild once (so the cache `discordPermissionGaps` reads holds it), then log each gap once.
 * A guild that cannot be read is logged as such, never as a gap.
 */
export async function logPermissionGaps(
  guilds: Iterable<{ name: string; members: { me: { permissions: PermissionsBitField } | null; fetchMe(): Promise<unknown> } }>,
  log: (line: string) => void,
): Promise<void> {
  const all = [...guilds]
  await Promise.all(all.map(g => g.members.fetchMe().catch(err => log(`could not read the bot's permissions in ${g.name}: ${err}`))))
  for (const gap of discordPermissionGaps(all)) log(permissionGapLine(gap))
}
