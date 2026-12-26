import * as discord from 'discord.js'
import { expect, test } from 'bun:test'
import { PermissionFlagsBits, PermissionsBitField } from 'discord.js'
import { DiscordGateway } from '../discord.js'
import { discordPermissionGaps } from '../discord-permissions.js'
import { DISCORD_USED_PERMISSIONS, DISCORD_PIN_PERMISSION, permissionBit } from '../../shared/discord-permissions.js'
import { permissionGapLine } from '../../shared/permission-gaps.js'

const F = PermissionFlagsBits
const ALL_USED = DISCORD_USED_PERMISSIONS.map(permissionBit)
const PIN = permissionBit(DISCORD_PIN_PERMISSION)

// A guild whose bot member holds exactly `granted`; `null` is a guild whose bot member was never cached.
const guild = (name: string, granted: bigint[] | null) => ({
  name,
  members: { me: granted ? { permissions: new PermissionsBitField(granted) } : null },
})

test('a guild that grants everything hydra uses has no gap', () => {
  expect(discordPermissionGaps([guild('Home', ALL_USED)])).toEqual([])
})

test('a gap names each missing permission as the server settings do, one entry per guild', () => {
  const gaps = discordPermissionGaps([
    guild('Home', ALL_USED),
    guild('Old server', ALL_USED.filter(f => f !== PIN && f !== F.AddReactions)),
  ])
  expect(gaps).toEqual([{ server: 'Old server', missing: ['Add Reactions', 'Pin Messages'] }])
  expect(gaps.map(permissionGapLine)).toEqual(["Old server: missing Add Reactions, Pin Messages (the bot's role; a channel may grant it)"])
})

test('each listed permission is the bit discord.js calls by that flag name', () => {
  for (const p of DISCORD_USED_PERMISSIONS) expect(permissionBit(p)).toBe((F as Record<string, bigint>)[p.flag]!)
})

test('a role with only Manage Messages counts as holding Pin Messages; neither is a gap', () => {
  const without = ALL_USED.filter(f => f !== PIN)
  expect(discordPermissionGaps([guild('Old', [...without, F.ManageMessages])])).toEqual([])
  expect(discordPermissionGaps([guild('Old', without)])[0]!.missing).toEqual(['Pin Messages'])
})

test('Administrator holds everything', () => {
  expect(discordPermissionGaps([guild('Admin', [F.Administrator])])).toEqual([])
})

test('a guild whose bot member is not cached is skipped, not reported', () => {
  expect(discordPermissionGaps([guild('Unknown', null)])).toEqual([])
})

test('the gateway reads its client\'s guilds', () => {
  const gw = Object.create(DiscordGateway.prototype) as DiscordGateway
  ;(gw as any).conn = { discord, client: { guilds: { cache: new Map([['1', guild('Old server', [F.ViewChannel])]]) } } }
  expect(gw.permissionGaps()).toHaveLength(1)
  expect(gw.permissionGaps()[0]!.server).toBe('Old server')
})

// The pin tool's error: Discord's Missing Permissions (50013) names the permission and the server.
function gatewayWhosePinIs(err: unknown, guildName: string | undefined, channelName: string | undefined = 'pins') {
  const gw = Object.create(DiscordGateway.prototype) as DiscordGateway
  const msg = { guild: guildName ? { name: guildName } : null, channel: { name: channelName }, pin: async () => { throw err }, unpin: async () => { throw err } }
  ;(gw as any).conn = { discord, client: { channels: { fetch: async () => ({ isTextBased: () => true, messages: { fetch: async () => msg } }) } } }
  return gw
}

test('a pin refused for permissions says which permission and which server', async () => {
  const gw = gatewayWhosePinIs(Object.assign(new Error('Missing Permissions'), { code: 50013 }), 'Old server')
  const want = 'the bot lacks Pin Messages in #pins on Old server (role or channel setting)'
  await expect(gw.pin('1', '2')).rejects.toThrow(want)
  await expect(gw.unpin('1', '2')).rejects.toThrow(want)
})

test('a pin refusal names a channel it cannot name as this channel', async () => {
  const gw = gatewayWhosePinIs(Object.assign(new Error('Missing Permissions'), { code: 50013 }), undefined, '')
  await expect(gw.pin('1', '2')).rejects.toThrow('the bot lacks Pin Messages in this channel on this server (role or channel setting)')
})

test('any other pin failure goes on as it was', async () => {
  const other = Object.assign(new Error('Unknown Message'), { code: 10008 })
  await expect(gatewayWhosePinIs(other, 'Old server').pin('1', '2')).rejects.toBe(other)
})

test('every permission is named as Discord\'s role settings name it', () => {
  expect(discordPermissionGaps([guild('Bare', [])])[0]!.missing).toEqual([
    'View Channels', 'Read Message History', 'Send Messages', 'Send Messages in Threads', 'Create Public Threads', 'Add Reactions', 'Attach Files', 'Pin Messages', 'Manage Threads',
  ])
})
