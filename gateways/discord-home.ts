/**
 * Discord's `/home`: the Home board (app/dashboard.ts builds it as Slack Block Kit, `HomeTabBlock[]`) shown to the one who typed it,
 * as embeds in an ephemeral reply. The command is registered per guild an operator is in: a guild command is live at once.
 */

import {
  ApplicationCommandOptionType,
  MessageFlags,
  type APIEmbed,
  type ChatInputApplicationCommandData,
  type ChatInputCommandInteraction,
  type Client,
  type MessageMentionOptions,
} from 'discord.js'
import type { HomeRequest, HomeTabBlock } from './gateway.js'

export const HOME_COMMAND: ChatInputApplicationCommandData = {
  name: 'home',
  description: 'Your sessions and where each is at, shown to you alone',
  options: [{
    type: ApplicationCommandOptionType.String as const,
    name: 'scope',
    description: "In a session's thread, the board is that session and the ones it spawned; all shows every session",
    required: false,
    choices: [{ name: 'all', value: 'all' }],
  }],
}

/** Discord's limits on one message's embeds. */
export const EMBED_LIMITS = { description: 4096, title: 256, total: 6000, embeds: 10 }
/** The most messages one `/home` answers with: the reply and its follow-ups. */
export const MAX_PAGES = 4
const COLOR = 0x5865f2
const NO_MENTIONS = { parse: [] } satisfies MessageMentionOptions
const ESCAPED = /[[\]|\\]/g

/**
 * Text from a Block Kit mrkdwn run that is not a `<…>` token: Slack's entities decoded, Discord's markup in it escaped, @everyone/@here
 * unpinged. Every `*` left is a bold marker the board wrote (it strips them from session text and PR titles; names have none), so each is Discord's `**`.
 */
function plain(text: string): string {
  return text
    .replace(ESCAPED, c => `\\${c}`)
    .replace(/&lt;/g, '\\<').replace(/&gt;/g, '\\>').replace(/&amp;/g, '&')
    .replace(/\*/g, '**')
    .replace(/@(everyone|here)/g, '@\u200b$1')
}

/** One `<…>` token of Block Kit mrkdwn as Discord markdown: a link, a time Discord draws in the reader's zone, a custom emoji; anything else shown as text. */
function token(inner: string): string {
  const date = /^!date\^(\d+)\^([^^|]*)/.exec(inner)
  if (date) return plain(date[2]!).replace(/\{\w+\}/g, `<t:${date[1]}:t>`)
  if (/^a?:\w+:\d+$/.test(inner)) return `<${inner}>`
  const link = /^(https?:\/\/[^|\s]+)\|(.+)$/.exec(inner)
  if (link) return `[${plain(link[2]!)}](${link[1]!.replace(/\)/g, '%29')})`
  if (/^https?:\/\/\S+$/.test(inner)) return `<${inner}>`
  return plain(`&lt;${inner}&gt;`)
}

/** Block Kit mrkdwn (what the Home board is written in) as Discord markdown. */
export function discordFromMrkdwn(text: string): string {
  let out = ''
  let at = 0
  for (const m of text.matchAll(/<([^<>\n]+)>/g)) {
    out += plain(text.slice(at, m.index)) + token(m[1]!)
    at = m.index! + m[0].length
  }
  return out + plain(text.slice(at))
}

type Group = { title?: string; rows: string[] }

/** The board as titled groups of rows: a section with what follows it up to a divider is one row; its button, which Discord cannot place in an embed, becomes a label. */
function groups(blocks: HomeTabBlock[]): Group[] {
  const out: Group[] = [{ rows: [] }]
  let row: string[] | null = null
  const end = () => { if (row) out.at(-1)!.rows.push(row.join('\n')); row = null }
  for (const b of blocks) {
    if (b.type === 'header') { end(); out.push({ title: b.text.text.slice(0, EMBED_LIMITS.title), rows: [] }) }
    else if (b.type === 'divider') end()
    else if (b.type === 'section') {
      end()
      if (b.text.text.trim()) row = [discordFromMrkdwn(b.text.text) + (b.accessory ? ` · \`${b.accessory.text.text.replace(/`/g, '')}\`` : '')]
    } else if (b.type === 'context') (row ??= []).push(...b.elements.map(e => discordFromMrkdwn(e.text)))
  }
  end()
  return out.filter(g => g.title || g.rows.length)
}

const embedSize = (e: APIEmbed) => (e.title?.length ?? 0) + (e.description?.length ?? 0)
const ROW_GAP = '\n\n'
/** Room kept on every page and embed for the line that counts what did not fit. */
const MORE_ROOM = 40

/**
 * The board as pages of embeds, one page per message, each inside Discord's limits: a group starts an embed under its title, rows
 * fill it and go on in the next embed, then the next page. A row is never split. Rows beyond `maxPages` are counted on the last page instead.
 */
export function discordHomePages(blocks: HomeTabBlock[], maxPages = MAX_PAGES): APIEmbed[][] {
  const pages: APIEmbed[][] = [[]]
  const page = () => pages.at(-1)!
  const pageSize = () => page().reduce((n, e) => n + embedSize(e), 0)
  /** A new embed, on a new page when this one has no room for it; false when there is no page left. */
  const open = (title: string | undefined, need: number): boolean => {
    if (page().length === EMBED_LIMITS.embeds || pageSize() + need > EMBED_LIMITS.total - MORE_ROOM) {
      if (pages.length === maxPages) return false
      pages.push([])
    }
    page().push({ color: COLOR, ...(title ? { title } : {}), description: '' })
    return true
  }
  let left = 0
  for (const g of groups(blocks)) {
    if (left || !open(g.title, (g.title?.length ?? 0) + (g.rows[0]?.length ?? 0))) { left += g.rows.length; continue }
    for (const row of g.rows) {
      if (left) { left++; continue }
      const e = page().at(-1)!
      const add = (e.description ? ROW_GAP : '') + row
      if (e.description!.length + add.length <= EMBED_LIMITS.description - MORE_ROOM && pageSize() + add.length <= EMBED_LIMITS.total - MORE_ROOM) {
        e.description += add
      } else if (open(undefined, row.length)) {
        page().at(-1)!.description = row
      } else left++
    }
  }
  if (left) {
    const last = page().at(-1)!
    last.description = `${last.description}${last.description ? ROW_GAP : ''}_+${left} more not shown_`
  }
  for (const e of pages.flat()) if (!e.description) delete e.description
  return pages
}

/** Answers one `/home`: deferred at once (Discord waits 3 s for a first answer), then the handler's board or refusal, seen by the asker alone. */
export async function answerHomeCommand(interaction: ChatInputCommandInteraction, handler: (req: HomeRequest) => Promise<void>): Promise<void> {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral })
  let shown = false
  try {
    await handler({
      userId: interaction.user.id,
      channelId: interaction.channelId,
      all: interaction.options.getString('scope') === 'all',
      answer: async blocks => {
        const [first, ...rest] = discordHomePages(blocks)
        await interaction.editReply({ embeds: first!, allowedMentions: NO_MENTIONS })
        shown = true
        for (const embeds of rest) await interaction.followUp({ embeds, flags: MessageFlags.Ephemeral, allowedMentions: NO_MENTIONS })
      },
      refuse: async text => { await interaction.editReply({ content: text, allowedMentions: NO_MENTIONS }) },
    })
  } catch (err) {
    // A page already shown stays: the failure follows it.
    const failure = { content: `Could not show the Home board: ${err}`, allowedMentions: NO_MENTIONS }
    await (shown ? interaction.followUp({ ...failure, flags: MessageFlags.Ephemeral }) : interaction.editReply({ ...failure, embeds: [] })).catch(() => {})
    throw err
  }
}

/**
 * Registers `/home` in every guild one of `operators` is in, where it is missing or differs (Discord allows 200 creates a guild a day,
 * so a restart that changes nothing creates nothing). Returns the guilds' names; a guild that fails is logged and skipped.
 */
export async function registerHomeCommand(client: Client, operators: string[]): Promise<string[]> {
  const done: string[] = []
  for (const guild of client.guilds.cache.values()) {
    try {
      const member = await Promise.any(operators.map(id => guild.members.fetch(id))).catch(() => null)
      if (!member) continue
      const existing = (await guild.commands.fetch()).find(c => c.name === HOME_COMMAND.name)
      if (!existing) await guild.commands.create(HOME_COMMAND)
      else if (!existing.equals(HOME_COMMAND)) await existing.edit(HOME_COMMAND)
      done.push(guild.name)
    } catch (err) {
      process.stderr.write(`discord gateway: /home registration failed in guild ${guild.id}: ${err}\n`)
    }
  }
  return done
}
