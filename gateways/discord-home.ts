/**
 * Discord's `/home`: the Home board (app/dashboard.ts builds it as Slack Block Kit, `HomeTabBlock[]`) shown to the one who typed it,
 * as embeds in an ephemeral reply. The command is registered per guild an operator is in: a guild command is live at once.
 */

import {
  ApplicationCommand,
  ApplicationCommandOptionType,
  MessageFlags,
  type APIEmbed,
  type ChatInputApplicationCommandData,
  type ChatInputCommandInteraction,
  type Client,
  type Guild,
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

/**
 * The board as titled groups of rows, and its footer: a section with what follows it up to a divider is one row; its button, which
 * Discord cannot place in an embed, becomes a label. A closing line no section leads (the board's update time) is the footer.
 */
function boardOf(blocks: HomeTabBlock[]): { groups: Group[]; footer?: string } {
  const out: Group[] = [{ rows: [] }]
  let row: string[] | null = null
  let led = false
  let footer: string | undefined
  const end = () => { if (row) out.at(-1)!.rows.push(row.join('\n')); row = null }
  for (const b of blocks) {
    footer = undefined
    if (b.type === 'header') { end(); out.push({ title: b.text.text.slice(0, EMBED_LIMITS.title), rows: [] }) }
    else if (b.type === 'divider') end()
    else if (b.type === 'section') {
      end()
      led = !!b.text.text.trim()
      if (led) row = [discordFromMrkdwn(b.text.text) + (b.accessory ? ` · \`${b.accessory.text.text.replace(/`/g, '')}\`` : '')]
    } else if (b.type === 'context') {
      const lines = b.elements.map(e => discordFromMrkdwn(e.text))
      if (row) row.push(...lines)
      else if (!led) footer = lines.join('\n')
    }
  }
  end()
  return { groups: out.filter(g => g.title || g.rows.length), footer }
}

const ROW_GAP = '\n\n'
/** Room kept in every embed for the line that counts what did not fit. */
const MORE_ROOM = 120
const ROW_MAX = EMBED_LIMITS.description - MORE_ROOM

/** A row no embed could hold, cut to fit: whole lines dropped from its end, then its first line cut, so no link or mark is split but the last. */
function clipRow(row: string): string {
  if (row.length <= ROW_MAX) return row
  const lines = row.split('\n')
  while (lines.length > 1 && lines.join('\n').length + 2 > ROW_MAX) lines.pop()
  const kept = lines.join('\n')
  return kept.length + 2 <= ROW_MAX ? `${kept}\n…` : `${kept.slice(0, ROW_MAX - 1)}…`
}

type Embed = { title?: string; group: number; rows: string[] }
const descOf = (e: Embed, extra: string[] = []) => [...e.rows, ...extra].join(ROW_GAP)
const sizeOf = (e: Embed, extra: string[] = []) => (e.title?.length ?? 0) + descOf(e, extra).length

/** What did not fit, by group: "Not shown: 152 more in Active Sessions, 5 in Recent". */
function notShown(groups: Group[], hidden: number[]): string | undefined {
  const parts = groups.flatMap((g, i) => hidden[i] ? [`${hidden[i]} ${i === hidden.findIndex(Boolean) ? 'more ' : ''}in ${g.title?.replace(/ \(\d+\)$/, '') ?? 'the board'}`] : [])
  return parts.length ? `_Not shown: ${parts.join(', ')}_` : undefined
}

/**
 * The board as pages of embeds, one page per message, each inside Discord's limits: a group starts an embed under its title, rows
 * fill it and go on in the next embed, then the next page. A row is never split (one too big for any embed is clipped). Rows beyond
 * `maxPages` are counted by group on the last embed, then the footer: rows come off the end until both fit.
 */
export function discordHomePages(blocks: HomeTabBlock[], maxPages = MAX_PAGES): APIEmbed[][] {
  const { groups, footer } = boardOf(blocks)
  const pages: Embed[][] = [[]]
  const hidden = groups.map(() => 0)
  const page = () => pages.at(-1)!
  const pageSize = (p: Embed[]) => p.reduce((n, e) => n + sizeOf(e), 0)
  const fits = (e: Embed, p: Embed[], add: string) =>
    descOf(e, [add]).length <= EMBED_LIMITS.description && pageSize(p) - sizeOf(e) + sizeOf(e, [add]) <= EMBED_LIMITS.total - MORE_ROOM
  /** A new embed, on a new page when this one has no room for it; null when there is no page left. */
  const open = (title: string | undefined, group: number, first: string): Embed | null => {
    const e: Embed = { ...(title ? { title } : {}), group, rows: [] }
    if (page().length === EMBED_LIMITS.embeds || pageSize(page()) + sizeOf(e, [first]) > EMBED_LIMITS.total - MORE_ROOM) {
      if (pages.length === maxPages) return null
      pages.push([])
    }
    page().push(e)
    return e
  }
  let full = false
  groups.forEach((g, gi) => {
    const rows = g.rows.map(clipRow)
    let e = full ? null : open(g.title, gi, rows[0] ?? '')
    if (!e) { full = true; hidden[gi] += rows.length; return }
    for (const row of rows) {
      if (!full && !fits(e!, page(), row)) e = open(undefined, gi, row) ?? (full = true, e)
      if (full) hidden[gi]++
      else e!.rows.push(row)
    }
  })
  // The count and the footer go last; a row comes off the end (and is counted) until they fit.
  const extras = () => [notShown(groups, hidden), footer].filter((x): x is string => !!x)
  for (;;) {
    const last = page().at(-1)!
    if (descOf(last, extras()).length <= EMBED_LIMITS.description && pageSize(page()) - sizeOf(last) + sizeOf(last, extras()) <= EMBED_LIMITS.total) break
    const from = [...page()].reverse().find(x => x.rows.length)
    if (!from) break
    from.rows.pop()
    hidden[from.group]++
    if (!last.rows.length && !last.title && page().length > 1) page().pop()
  }
  const lastEmbed = page().at(-1)!
  return pages.map(p => p.map(e => {
    const description = descOf(e, e === lastEmbed ? extras() : [])
    return { color: COLOR, ...(e.title ? { title: e.title } : {}), ...(description ? { description } : {}) }
  }))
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

/** The registered command is ours as we set it: name, description and options. Fields Discord fills in itself (contexts, integration types) are not compared, or every restart would edit it. */
function sameAsOurs(c: ApplicationCommand): boolean {
  return c.name === HOME_COMMAND.name && c.description === HOME_COMMAND.description && ApplicationCommand.optionsEqual(c.options, HOME_COMMAND.options ?? [])
}

/** Registers `/home` in one guild if one of `operators` is in it, where it is missing or differs. True when it is there now. Throws what Discord refuses. */
export async function registerHomeIn(guild: Guild, operators: string[]): Promise<boolean> {
  const member = await Promise.any(operators.map(id => guild.members.fetch(id))).catch(() => null)
  if (!member) return false
  const existing = (await guild.commands.fetch()).find(c => c.name === HOME_COMMAND.name)
  if (!existing) await guild.commands.create(HOME_COMMAND)
  else if (!sameAsOurs(existing)) await existing.edit(HOME_COMMAND)
  return true
}

/**
 * Registers `/home` in every guild one of `operators` is in (registerHomeIn): Discord allows 200 creates a guild a day, so a restart
 * that changes nothing creates nothing. Returns the guilds' names; a guild that fails is logged and the next still registers.
 */
export async function registerHomeCommand(client: Pick<Client, 'guilds'>, operators: string[]): Promise<string[]> {
  const done: string[] = []
  for (const guild of client.guilds.cache.values()) {
    try {
      if (await registerHomeIn(guild, operators)) done.push(guild.name)
    } catch (err) {
      process.stderr.write(`discord gateway: /home registration failed in guild ${guild.id}: ${err}\n`)
    }
  }
  return done
}
