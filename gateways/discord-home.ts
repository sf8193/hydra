/**
 * Discord's `/action_items`: the Home board (shared/home-board.ts) shown to the one who typed it, as embeds in an ephemeral reply, its plain
 * text escaped here and nowhere else. The command is registered per guild an operator is in: a guild command is live at once.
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
import type { HomeDrawing, HomeRequest } from './gateway.js'
import { DEFAULT_LAYOUT } from '../shared/home-layout.js'
import { moreText, notListedText, ciMark, fitOverview, holderWords, holdsLinks, looseCi, ownOverview, ownStatusShown, runsOf, LONG_IDLE_TITLE, prMentions, type BoardHeld, type BoardNeed, type BoardOnYou, type BoardOverview, type BoardSession, type HomeBoard, type OnYouFits, type OverviewGroup, type BoardItem, type BoardChip, type BoardItemLink } from '../shared/home-board.js'
import { homeStatusName } from '../infra/home-status.js'
import { cutAtWord } from '../shared/text.js'

export const HOME_COMMAND: ChatInputApplicationCommandData = {
  name: 'action_items',
  description: 'Your sessions and where each is at, shown to you alone',
  options: [{
    type: ApplicationCommandOptionType.String as const,
    name: 'scope',
    description: "In a session's thread, the board is that session and the ones it spawned; all shows every session",
    required: false,
    choices: [{ name: 'all', value: 'all' }],
  }],
}

/** The command's name before it was renamed: a guild that still has it registered gets it removed (registerHomeIn). */
const RETIRED_COMMAND = 'home'

/** Discord's limits on one message's embeds. */
export const EMBED_LIMITS = { description: 4096, title: 256, total: 6000, embeds: 10 }
/** The most messages one `/action_items` answers with: the reply and its follow-ups. */
export const MAX_PAGES = 4
/** The most sessions one `/action_items` shows: MAX_PAGES hold about 47 rows when every row carries progress. Past it, sessions are counted and their status is not read. */
export const HOME_ROWS = 40
const COLOR = 0x5865f2
const NO_MENTIONS = { parse: [] } satisfies MessageMentionOptions

/** Plain text as Discord markdown: every character that opens markup, a link or a mention escaped, @everyone and @here unpinged. */
const esc = (text: string): string => text.replace(/[\\*_~`|[\]<>]/g, '\\$&').replace(/@(everyone|here)/g, '@\u200b$1')
/** Free text on one line: a heading, list or quote marker it starts a line with would be read as markup. */
const oneLine = (text: string): string => esc(text.replace(/\s*\n\s*/g, ' '))
const link = (url: string, text: string): string => url ? `[${esc(text)}](${url.replace(/\)/g, '%29')})` : esc(text)

/** A link as the line shows it: masked under a short name, never bare (Discord would draw a thread as a wrapping channel chip). A PR carries its CI mark. */
const linkText = (l: BoardItemLink): string => `[${esc(l.label)}](<${l.url}>)${l.mark ? ` ${l.mark}` : ''}`

/** A builder as a chip: its emoji and name linking to its thread, a ❗ after it when it holds a need open. A name no live session answers to is plain text. */
const chipText = (c: BoardChip): string => `${c.emoji ? `${c.emoji} ` : ''}${c.url ? `[${esc(c.name)}](<${c.url}>)` : esc(c.name)}${c.holderWords ? ` · ${esc(c.holderWords)}` : ''}${c.trouble ? ` (${esc(c.trouble)})` : ''}${c.needs ? ' ❗' : ''}`
/** What a builder holds open for the operator, one line each under the item (or the line of other builders) that draws it. */
const needLines = (c: BoardChip): string[] => (c.lines ?? []).map(t => `  ↳ ${esc(c.name)}: ${oneLine(t)}`)

/** A move as the line shows it: escaped text on one line, masked under its `move_url` when the item has one. */
const moveText = (move: string, moveUrl?: string, mark?: string): string => moveUrl ? `[${oneLine(move)}](<${moveUrl}>)${mark ? ` ${mark}` : ''}` : oneLine(move)

/** An item on one line: "- [KEY](url) Name · the move · ⚠ 2d · PR #12 ✓ · 🐸 frog", then under it what its builder holds open. */
function itemLine(i: BoardItem, kind: OverviewGroup['kind']): string {
  const key = i.url ? `[${esc(i.key)}](<${i.url}>)` : `**${esc(i.key)}**`
  const parts = [...(i.derived ? [] : [`${key}${i.name ? ` ${esc(i.name)}` : ''}${i.label ? ` \`${i.label.replaceAll('`', "'")}\`` : ''}`]), ...(kind === 'others' && typeof i.holder === 'object' ? [`**${esc(i.holder.external)}**`] : []), moveText(i.move, i.moveUrl, i.moveMark),
    ...(i.wait ? [i.wait] : []), ...(i.chip ? [chipText(i.chip)] : []), ...(i.links ?? []).map(linkText)]
  return [`- ${parts.join(' · ')}`, ...(i.chip ? needLines(i.chip) : [])].join('\n')
}

/** A group's title over its items, then how many are listed in the top On you. */
function groupLines(g: OverviewGroup): string[] {
  const items = g.items.map(i => itemLine(i, g.kind))
  return [`**${g.title}**`, ...(items.length ? items : g.empty ? [`_${g.empty}_`] : []), ...(g.above ? [`_+${g.above} listed above_`] : [])]
}

/** An overview as lines: the headline, the lead, then each group's title over its items, then what was cut. */
function overviewLines(o: BoardOverview, hidden: number): string[] {
  return [
    ...(o.headline ? [`**${esc(o.headline)}**${o.listedAbove ? ' _· in the blocks above_' : ''}`] : []),
    ...(o.lead ? [oneLine(o.lead)] : []),
    ...o.groups.flatMap(groupLines),
    ...(hidden ? [`_+${hidden} more_`] : []),
    ...(o.others ? [`+${o.others.length} other builder${o.others.length === 1 ? '' : 's'}: ${o.others.map(chipText).join(' · ')}`, ...o.others.flatMap(needLines)] : []),
  ]
}

function rowText(s: BoardSession): string {
  const parent = s.parent ? ` ← ${link(s.parent.url, s.parent.name)}` : ''
  // The board's own session, with an overview, has no header: the title names it. A status that nothing else on the row says (blocked, disconnected) takes its place.
  const lines = ownOverview(s) ? (ownStatusShown(s) ? [`**${homeStatusName(s.status.state)}**`] : []) : [`${s.emoji} **${link(s.url, s.name)}**${parent} — ${oneLine(s.description)} · _${s.age}_ · ${homeStatusName(s.status.state)}`]
  const p = s.progress
  if (p) {
    const linked = (text: string) => prMentions(text, p.prs).map(r => r.url ? link(r.url, r.text) : esc(r.text)).join('')
    // What the session itself is on, one item line, with the PRs it names linked.
    const selfLines = (limit: number) => {
      const s = p.self
      if (!s) return []
      const move = cutAtWord(s.move, limit)
      return [`- ${s.declared ? `${esc(holderWords(s.holder))} · ` : ''}${s.moveUrl ? moveText(move, s.moveUrl) : linked(move)}`]
    }
    // The watched PRs no drawn item holds, on one line (labelled when an overview is drawn above it); then the flag when the progress is stale, which stays last.
    const restOf = (o?: BoardOverview): string[] => {
      const ci = looseCi(p.ci, o?.groups ?? []).map(c => `${ciMark(c.check)} ${link(c.url, `#${c.number}`)}`.trim()).join(' · ')
      return [...(ci ? [`${o && holdsLinks(o.groups) ? 'Other PRs: ' : ''}${ci}`] : []), ...(p.stale ? [`_⚠ progress last updated ${p.stale}_`] : [])]
    }
    // The overview comes first and takes what the rest of the row leaves: unpinned items cut from the end, then what a folded session said cut at a word (fitOverview).
    const fitted = p.overview ? fitOverview(p.overview, (o, hidden, sl) => [...lines, ...selfLines(sl), ...overviewLines(o, hidden), ...restOf(o)].join('\n').length <= ROW_MAX) : undefined
    // What the session is on comes first: the counts and items under it are about the work it carries.
    lines.push(...selfLines(fitted?.selfLimit ?? Infinity))
    if (fitted) lines.push(...overviewLines(fitted.overview, fitted.hidden))
    lines.push(...restOf(fitted?.overview))
  } else {
    lines.push(...s.links.map(l => {
      switch (l.kind) {
        case 'watch': return `${link(l.url, l.label)} ${ciMark(l.check)}`.trimEnd()
        case 'artifact': return `📎 ${link(l.url, l.label)}`
        case 'context': return `🔗 ${link(l.url, l.label)}`
        case 'channel': return `🔗 #${esc(l.name)}`
      }
    }))
  }
  return lines.join('\n')
}

/** `each`: how many sessions one of its rows stands for, when not one (the idle line names them all), so what does not fit is counted in sessions. */
type Group = { title: string; rows: string[]; each?: number; /** The board's sessions: the group whose heading counts its rows, and the sessions the board counted without a row are counted in. */ sessions?: true }

/** The sessions idle over a day as one row, each name its link; the names past what one row holds are counted. */
function longIdleRow(sessions: HomeBoard['longIdle']): string {
  const names: string[] = []
  for (const [i, s] of sessions.entries()) {
    const rest = sessions.length - i - 1
    if ([...names, link(s.url, s.name)].join(' · ').length + (rest ? ` · +${rest} more`.length : 0) > ROW_MAX) {
      names.push(`+${sessions.length - i} more`)
      break
    }
    names.push(link(s.url, s.name))
  }
  return names.join(' · ')
}

const onYouLine = (n: BoardNeed): string => `- ${n.key ? `${n.url ? `[${esc(n.key)}](<${n.url}>)` : esc(n.key)}${n.name ? ` ${esc(n.name)}` : ''}${n.label ? ` \`${n.label.replaceAll('`', "'")}\`` : ''}${n.holder ? ` · **${esc(n.holder)}**` : ''} · ${moveText(n.text, n.moveUrl)}` : `${n.holder ? `**${esc(n.holder)}** · ` : ''}${moveText(n.text, n.moveUrl)}`}${n.wait ? ` · ${n.wait}` : ''}${n.chip ? ` · ${chipText(n.chip)}` : ''}`
/** One line per need, a session's run under its name once. */
const onYouText = (needs: BoardNeed[], more: number, pastDay: number): string =>
  [...runsOf(needs).flatMap(r => [...(r.session ? [`**${link(r.session.url, r.session.name)}**`] : []), ...r.needs.map(onYouLine)]), ...(more ? [`_${moreText(more, pastDay)}_`] : [])].join('\n')

/** Whether one row has room for the On you with these `needs` listed, `more` counted past them (`pastDay` of those past a day). */
export const onYouFits: OnYouFits = (needs, more, pastDay) => onYouText(needs, more, pastDay).length <= ROW_MAX

/** How Discord draws the board: rows with their builders rolled into them (no nesting), the default layout of `/action_items`. */
export const HOME_DRAWING: HomeDrawing = { fits: onYouFits, surface: 'discord', layout: DEFAULT_LAYOUT, nests: false }

/** The On you as one group (none when the board's own row draws it): its title says how many, and under it one line per thing waiting, oldest first, then the counts of the rest. */
function onYouGroup(o: BoardOnYou | null): Group {
  if (!o) return { title: '', rows: [] }
  const total = o.needs.length + o.more
  return { title: `🫵 ${total ? `${total} on you` : 'nothing on you'}`, rows: total ? [onYouText(o.needs, o.more, o.pastDay)] : [] }
}

/** On me or On others as one group (none when nothing is held, or the board's own row draws it): its title says how many, and under it one line per item, oldest first, then the count of the rest. */
function heldGroup(emoji: string, what: string, h: BoardHeld | null): Group {
  if (!h || !(h.items.length + h.more)) return { title: '', rows: [] }
  return { title: `${emoji} ${h.items.length + h.more} ${what}`, rows: [onYouText(h.items, h.more, h.pastDay)] }
}

/** The board as titled groups of rows (its sessions, those idle over a day, then the finished ones), and the line that closes it. */
function groupsOf(board: HomeBoard): { groups: Group[]; footer: string } {
  const count = board.sessions.length + board.more + board.longIdle.length
  // The heading is left out when there is nothing under it; once drawn, discordHomePages counts the rows that fit under it. Where the layout has no tree, the sessions are only those in trouble.
  const heading = board.sessions.length || board.more ? (board.troubleOnly ? '⚠ In trouble' : board.title).slice(0, EMBED_LIMITS.title) : ''
  const outside = board.outside ? [`_+${board.outside.count} more outside ${esc(board.outside.root)}_`] : []
  const sessions: Group = { title: heading, rows: board.troubleOnly ? board.sessions.map(rowText) : count ? [...board.sessions.map(rowText), ...outside] : ['_No sessions running._'], sessions: true }
  const of: Record<string, () => Group[]> = {
    on_you: () => [onYouGroup(board.onYou)],
    on_me: () => [heldGroup('🤖', 'on me', board.onMe)],
    on_others: () => [heldGroup('🤼', 'on others', board.onOthers)],
    tree: () => [sessions],
    idle: () => board.longIdle.length ? [{ title: `${LONG_IDLE_TITLE} (${board.longIdle.length})`, rows: [longIdleRow(board.longIdle)], each: board.longIdle.length }] : [],
    recent: () => board.recent.length ? [{ title: `Recent (${board.recent.length})`, rows: board.recent.map(r => `${link(r.url, r.name)} — ${oneLine(r.description)}${r.duration ? ` · _${r.duration}_` : ''}`) }] : [],
  }
  // A layout with no tree still draws the sessions in trouble, after the blocks it lists first: nothing a layout says hides one.
  const modules = board.troubleOnly ? [...board.layout, 'tree'] : board.layout
  const holders = modules.filter(m => m === 'on_you' || m === 'on_me' || m === 'on_others')
  const order = board.troubleOnly ? [...holders, 'tree', ...modules.filter(m => m === 'idle' || m === 'recent')] : modules
  return { groups: order.flatMap(m => of[m]!()), footer: `${notListedText(board.notListed) ? `_${notListedText(board.notListed)}_\n` : ''}Updated <t:${Math.floor(board.at / 1000)}:t>` }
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
  const parts = groups.flatMap((g, i) => hidden[i] ? [`${hidden[i]} ${i === hidden.findIndex(Boolean) ? 'more ' : ''}in ${oneLine(g.title.replace(/ \(\d+\)$/, ''))}`] : [])
  return parts.length ? `_Not shown: ${parts.join(', ')}_` : undefined
}

/**
 * The board as pages of embeds, one page per message, each inside Discord's limits: a group starts an embed under its title, rows
 * fill it and go on in the next embed, then the next page. A row is never split (one too big for any embed is clipped). Rows beyond
 * `maxPages`, and the sessions the board counted without a row, are counted by group on the last embed, then the footer: rows come
 * off the end until both fit.
 */
export function discordHomePages(board: HomeBoard, maxPages = MAX_PAGES): APIEmbed[][] {
  const { groups, footer } = groupsOf(board)
  const pages: Embed[][] = [[]]
  const sessionsAt = groups.findIndex(g => g.sessions)
  const hidden = groups.map((_, i) => i === sessionsAt ? board.more : 0)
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
    if (!g.title && !rows.length) return
    let e = full ? null : open(g.title, gi, rows[0] ?? '')
    const each = g.each ?? 1
    if (!e) { full = true; hidden[gi] += rows.length * each; return }
    for (const row of rows) {
      if (!full && !fits(e!, page(), row)) e = open(undefined, gi, row) ?? (full = true, e)
      if (full) hidden[gi] += each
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
    hidden[from.group] += groups[from.group]!.each ?? 1
    if (!last.rows.length && !last.title && page().length > 1) page().pop()
  }
  const lastEmbed = page().at(-1)!
  // The sessions heading counts the rows drawn under it: those left off the pages are in the line that counts what did not fit.
  const drawn = pages.flat().filter(e => e.group === sessionsAt).reduce((n, e) => n + e.rows.length, 0)
  return pages.map(p => p.map(e => {
    const description = descOf(e, e === lastEmbed ? extras() : [])
    const title = e.group === sessionsAt && e.title ? `${e.title}${drawn && !board.scoped ? ` (${drawn})` : ''}` : e.title
    return { color: COLOR, ...(title ? { title } : {}), ...(description ? { description } : {}) }
  }))
}

/** Answers one `/action_items`: deferred at once (Discord waits 3 s for a first answer), then the handler's board or refusal, seen by the asker alone. */
export async function answerHomeCommand(interaction: ChatInputCommandInteraction, handler: (req: HomeRequest) => Promise<void>): Promise<void> {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral })
  let shown = false
  try {
    await handler({
      userId: interaction.user.id,
      channelId: interaction.channelId,
      all: interaction.options.getString('scope') === 'all',
      rows: HOME_ROWS,
      answer: async board => {
        const [first, ...rest] = discordHomePages(board)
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

/** Registers `/action_items` in one guild if one of `operators` is in it, where it is missing or differs. True when it is there now. Throws what Discord refuses. */
export async function registerHomeIn(guild: Guild, operators: string[]): Promise<boolean> {
  const member = await Promise.any(operators.map(id => guild.members.fetch(id))).catch(() => null)
  if (!member) return false
  const commands = await guild.commands.fetch()
  const existing = commands.find(c => c.name === HOME_COMMAND.name)
  if (!existing) await guild.commands.create(HOME_COMMAND)
  else if (!sameAsOurs(existing)) await existing.edit(HOME_COMMAND)
  // After the new command is there, so a failed create leaves the operator the old one.
  await commands.find(c => c.name === RETIRED_COMMAND)?.delete()
  return true
}

/**
 * Registers `/action_items` in every guild one of `operators` is in (registerHomeIn): Discord allows 200 creates a guild a day, so a restart
 * that changes nothing creates nothing. Returns the guilds' names; a guild that fails is logged and the next still registers.
 */
export async function registerHomeCommand(client: Pick<Client, 'guilds'>, operators: string[]): Promise<string[]> {
  const done: string[] = []
  for (const guild of client.guilds.cache.values()) {
    try {
      if (await registerHomeIn(guild, operators)) done.push(guild.name)
    } catch (err) {
      process.stderr.write(`discord gateway: /action_items registration failed in guild ${guild.id}: ${err}\n`)
    }
  }
  return done
}
