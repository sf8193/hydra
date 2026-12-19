/**
 * What hydra uses in a Discord server, as the one list behind both the check (`hydra health`, the boot log) and the ask (the invite link `hydra init`
 * prints). Derived from the calls `gateways/discord.ts` and its helpers make, one line each:
 * - View Channels, Read Message History: every `messages.fetch` (history, reply context, pin, react, attachments, links)
 * - Send Messages, Send Messages in Threads: `send`, and the first post in a new thread
 * - Create Public Threads: `startThread` on a message and `threads.create` (session threads)
 * - Add Reactions: `react` and the thread-visual anchor reactions
 * - Attach Files: `send` and `createThread` with `files` (tables as pictures, attachments from a session)
 * - Pin Messages: `pin` and `unpin`
 * - Manage Threads: renaming and archiving a thread the bot did not create, `deleteThread`
 * Left out on purpose:
 * - Embed Links: the bot posts no embeds of its own (`/action_items` embeds ride interaction replies, which need no channel permission). It does post links;
 *   without Embed Links Discord shows them without a preview, which hydra can live without.
 * - Manage Messages: needed only to delete a message the bot did not send (`delete_message` is not limited to the bot's own, nor is the delete reaction, nor an
 *   anchor message that is a person's). Deleting its own needs nothing. It also counts as holding Pin Messages (below).
 * - Mention Everyone: blocked by `allowedMentions`.
 * `bit` is the flag's position in Discord's permission integer; a test pins each to discord.js's `PermissionFlagsBits`.
 * Pin Messages is the bit Discord split out of Manage Messages; Discord still accepts a pin from a role with only Manage Messages (discord.js 14.25 does too),
 * so `heldBy` lists both. The invite link asks for Pin Messages itself.
 */
export const DISCORD_USED_PERMISSIONS = [
  { flag: 'ViewChannel', label: 'View Channels', bit: 10 },
  { flag: 'ReadMessageHistory', label: 'Read Message History', bit: 16 },
  { flag: 'SendMessages', label: 'Send Messages', bit: 11 },
  { flag: 'SendMessagesInThreads', label: 'Send Messages in Threads', bit: 38 },
  { flag: 'CreatePublicThreads', label: 'Create Public Threads', bit: 35 },
  { flag: 'AddReactions', label: 'Add Reactions', bit: 6 },
  { flag: 'AttachFiles', label: 'Attach Files', bit: 15 },
  { flag: 'PinMessages', label: 'Pin Messages', bit: 51, alsoHeldBy: 13 },
  { flag: 'ManageThreads', label: 'Manage Threads', bit: 34 },
] as const

export const DISCORD_PIN_PERMISSION = DISCORD_USED_PERMISSIONS.find(p => p.flag === 'PinMessages')!

/** Every bit that counts as holding this permission: its own, and Manage Messages for Pin Messages. */
export const heldBy = (p: { bit: number; alsoHeldBy?: number }): bigint[] => [permissionBit(p), ...(p.alsoHeldBy === undefined ? [] : [1n << BigInt(p.alsoHeldBy)])]

export const permissionBit = (p: { bit: number }): bigint => 1n << BigInt(p.bit)

/** The permission integer in the invite link: every permission above. */
export const DISCORD_INVITE_PERMISSIONS: string = String(DISCORD_USED_PERMISSIONS.reduce((all, p) => all | permissionBit(p), 0n))
