/**
 * Discord's `/action_items`: the Home board (shared/home-board.ts) shown to the one who typed it, as embeds in an ephemeral reply, its plain
 * text escaped here and nowhere else. The command is registered per guild an operator is in: a guild command is live at once.
 */

import { tagOf, type Phase } from '../shared/phases.js'
import {
  ApplicationCommand,
  ApplicationCommandOptionType,
  MessageFlags,
  type APIEmbed,
  type AutocompleteInteraction,
  type ChatInputApplicationCommandData,
  type ChatInputCommandInteraction,
  type Client,
  type Guild,
  type Interaction,
  type MessageMentionOptions,
  type TextBasedChannel,
} from 'discord.js'
import type { HomeAutocompleteRequest, HomeDrawing, HomeRequest } from './gateway.js'
import { NEEDS_LAYOUT, SESSIONS_LAYOUT, type HomeLayout } from '../shared/home-layout.js'
import { HOLDER_MARKS, linkLabel, moreText, footnoteText, ciMark, fitOverview, holderWords, holdsLinks, looseCi, ownOverview, ownStatusShown, inTrouble, holderTitle, chipOfNeed, oldestFirst, LONG_IDLE_TITLE, prMentions, type BoardHeld, type BoardNeed, type BoardOnYou, type BoardOverview, type BoardSession, type HomeBoard, type OnYouFits, type OverviewGroup, type BoardItem, type BoardChip, type BoardItemLink } from '../shared/home-board.js'
import type { BoardWho } from '../shared/home-who.js'
import { homeStatusName } from '../infra/home-status.js'
import { cutAtWord } from '../shared/text.js'
import { ticketRuns, type TicketLinks } from '../shared/tickets.js'
import { DEFAULT_LINE, fieldLine, type ItemField } from '../shared/home-layout.js'
import { arrow, BLANK, handoffTree, holderHead, holderSideWords, OLD_MOVE_MAX, stepNumber, TREE, type FeedChange, type Handoff, type HandoffStyle } from '../shared/feed.js'
import { byHolder, caseBlocks, caseCount, caseWords, type CaseBlock } from '../shared/case-blocks.js'
import { discordSubtext } from './discord-subtext.js'
import { linkFace } from '../shared/link-icons.js'
import { actFace, type Act } from '../shared/acts.js'

const SCOPE_OPTIONS = [{
  type: ApplicationCommandOptionType.String as const,
  name: 'scope',
  description: "In a session's thread, the board is that session and the ones it spawned; all shows every session",
  required: false,
  choices: [{ name: 'all', value: 'all' }],
}]

const WHO_OPTION = {
  type: ApplicationCommandOptionType.String as const,
  name: 'who',
  description: 'Show everything one holder owes (you, me, or a name)',
  required: false,
  autocomplete: true,
}

/** One command answers one question: `/action_items` what waits on whom, `/sessions` who is running. Each is a layout of the Home modules. */
export const HOME_COMMAND: ChatInputApplicationCommandData = { name: 'action_items', description: 'What waits on you, on me and on others, shown to you alone', options: [...SCOPE_OPTIONS, WHO_OPTION] }
export const SESSIONS_COMMAND: ChatInputApplicationCommandData = { name: 'sessions', description: 'Every session and where each is at, shown to you alone', options: SCOPE_OPTIONS }
/** The commands, each with its fixed layout: none for `/action_items`, which draws the gateway's default (hydra.toml may set it). */
export const HOME_COMMANDS: { command: ChatInputApplicationCommandData; layout?: HomeLayout }[] = [{ command: HOME_COMMAND }, { command: SESSIONS_COMMAND, layout: SESSIONS_LAYOUT }]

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

/**
 * Plain text as Discord markdown: every character that opens markup, a link or a mention escaped, @everyone and @here unpinged. An underscore between two letters
 * or digits (`DRY_RUN`, `dry_run`) is left as it is: it cannot open italics or underline, and a masked link's text draws its escape as a literal `\_`.
 */
const esc = (text: string): string => text.replace(/[\\*~`|[\]<>]|(?<![\p{L}\p{N}])_|_(?![\p{L}\p{N}])/gu, '\\$&').replace(/@(everyone|here)/g, '@\u200b$1')
/** Free text on one line: a heading, list or quote marker it starts a line with would be read as markup. */
const oneLine = (text: string): string => esc(text.replace(/\s*\n\s*/g, ' '))
const link = (url: string, text: string): string => url ? `[${esc(text)}](${url.replace(/\)/g, '%29')})` : esc(text)

/**
 * The CI marks a row draws: the legend at the foot says what each drawn mark means, so it is keyed off the marks the rows drew (a session's own words may hold a ✓),
 * not off a scan of the board's text. A row is drawn with its own `Ink`, which says each mark it lays down; the trial draws that fit an overview get a throwaway one.
 */
type Ink = (mark: string) => string
/** The order of an item's fields in each module that draws items as lines (HomeBoard.line). */
type BoardLines = HomeBoard['line']
const inkOf = (): { marks: Set<string>; ink: Ink } => { const marks = new Set<string>(); return { marks, ink: m => { if (m) marks.add(m); return m } } }

/** A link as the line shows it: masked under a short name, never bare (Discord would draw a thread as a wrapping channel chip). A PR carries its CI mark. */
const linkText = (l: BoardItemLink, ink: Ink): string => `${linkFace(l, false, t => `[${esc(t)}](<${l.url}>)`)}${l.mark ? ` ${ink(l.mark)}` : ''}`

/** A builder as a chip: its emoji and name linking to its thread, a ❗ after it when it holds a need open. A name no live session answers to is plain text. */
const chipText = (c: BoardChip): string => `${c.emoji ? `${c.emoji} ` : ''}${c.url ? `[${esc(c.name)}](<${c.url}>)` : esc(c.name)}${c.holderWords ? ` · ${esc(c.holderWords)}` : ''}${c.trouble ? ` (${esc(c.trouble)})` : ''}${c.needs ? ' ❗' : ''}`
/** What a builder holds open for the operator, one line each under the item (or the line of other builders) that draws it. */
const needLines = (c: BoardChip): string[] => (c.lines ?? []).map(t => `  ↳ ${esc(c.name)}: ${oneLine(t)}`)

/** A move as the line shows it: escaped text on one line, masked under its `move_url` when the item has one. */
const moveText = (move: string, moveUrl?: string, mark?: string): string => moveUrl ? `[${oneLine(move)}](<${moveUrl}>)${mark ? ` ${mark}` : ''}` : oneLine(move)

/** Where the move is done, after a move that links to the message explaining it: ` · [PR #12 ↗](url) ✓`, or with its kind's icon ` · 🔗 [Slack](url)` (linkFace). */
const directText = (l: BoardItemLink, ink: Ink, act?: Act): string => ` · ${directLinkText(l, act)}${l.mark ? ` ${ink(l.mark)}` : ''}`
/** A direct link as linkFace draws it: the icon before the link, or ↗ after its name. */
const directLinkText = (l: { url: string; label: string }, act?: Act): string => linkFace(l, true, t => `[${esc(t)}](<${l.url}>)`, act)
/** An act's bold label before its move (shared/acts.ts): `**Send Slack** `; nothing without one. */
const actLabel = (act?: Act): string => { const f = actFace(act, ''); return f ? `**${f.label}** ` : '' }

/** The key of an item, as its line draws it: linked to its page when it has one; with no name beside it, the key is the item's name, in bold. */
const keyPart = (key: string, url: string | undefined, name?: string): string => name ? (url ? `[${esc(key)}](<${url}>)` : esc(key)) : `**${esc(key)}**`
const namePart = (name?: string): string | undefined => name ? `**${esc(name)}**` : undefined
/** Where the act links: its `move_url`; with none, the item's own page when no name lets the key link there (the key stands in the name's place, so the act is the one tap). */
const actUrl = (i: { moveUrl?: string; url?: string; name?: string }): string | undefined => i.moveUrl ?? (i.name ? undefined : i.url)
/** A tag in code. */
const codeTag = (text: string): string => `\`${text.replaceAll('`', "'")}\``
/** Where an item stands, as its line's label field: its phase's dot, then its tag in code (shared/phases.ts tagOf). */
const tagPart = (i: { label?: string; phase?: Phase[] }): { label?: string } => { const t = tagOf(i); return t.text ? { label: `${t.dot ? `${t.dot} ` : ''}${codeTag(t.text)}` } : {} }

/** An item on one line, its fields in the order of the module's `line` (the default: "- [KEY](url) **Name** · `phase` · the bank · [the move](move_url) · ⚠ 2d · 🛠 worker-a · PR #12 ✓"), then under it its wait/meanwhile and what its builder holds open. */
function itemLine(i: BoardItem, kind: OverviewGroup['kind'], ink: Ink, line: readonly ItemField[]): string {
  const links = (i.links ?? []).map(l => linkText(l, ink)).join(' · ')
  const builder = i.notStarted ? (i.chip ? `no builder yet · ${chipText(i.chip)}` : 'no builder yet') : i.chip ? chipText(i.chip) : undefined
  const text = fieldLine(line, {
    ...(i.derived ? {} : { key: keyPart(i.key, i.url, i.name), name: namePart(i.name), ...tagPart(i) }),
    ...(kind === 'others' && typeof i.holder === 'object' ? { holder: `**${esc(i.holder.external)}**` } : {}),
    move: `${actLabel(i.act)}${moveText(i.move, actUrl(i), i.moveMark ? ink(i.moveMark) : undefined)}${i.direct ? directText(i.direct, ink, i.act) : ''}`,
    ...(i.wait ? { since: i.wait } : {}), ...(builder ? { builder } : {}), ...(links ? { links } : {}),
  })
  return [`- ${text}`, ...(i.waitLine ? [`  ${i.waitLine}`] : []), ...(i.meanwhile ? [`  Meanwhile: ${oneLine(i.meanwhile)}`] : []), ...(i.chip ? needLines(i.chip) : [])].join('\n')
}

/** A feed's line: an item's line with what changed as old → new, and the session at its end. A session's own turn is named by the session, in bold, linked to its thread. */
export function changeLine(c: FeedChange, line: readonly ItemField[]): string {
  const holder = arrow(c.holder, h => esc(holderSideWords(h, holderWords)))
  const label = arrow(c.label, codeTag)
  const move = arrow(c.move, (m, side) => side === 'to' ? moveText(m, c.moveUrl) : oneLine(cutAtWord(m, OLD_MOVE_MAX)))
  return fieldLine(line, {
    key: c.turn && c.url ? `**[${esc(c.key)}](<${c.url}>)**` : keyPart(c.key, c.url, c.name || c.url), name: namePart(c.name),
    ...(label ? { label } : {}), ...(holder ? { holder } : {}), ...(move ? { move } : {}), ...(c.chip ? { builder: chipText(c.chip) } : {}),
  })
}

/**
 * A case of a hand-off feed (shared/feed.ts handoffTree): the case's key linked to its page and its name as the board's line draws them, a step linked to the
 * message that carries it and then to where it is done. A small feed is Discord's subtext, every line.
 */
export function handoffLines(h: Handoff, emoji: string, style: HandoffStyle): string {
  const lines = handoffTree(h, emoji, style, {
    head: c => fieldLine(['key', 'name'], { key: keyPart(c.key, c.url, c.name || c.url), name: namePart(c.name) }),
    bold: name => `**${esc(name)}**`,
    code: text => `\`${text}\``,
    move: s => moveText(s.move, s.url),
    direct: directLinkText,
  }).join('\n')
  return style.size === 'small' ? discordSubtext(lines) : lines
}

/** A group's title and its count, in the form every group has (`🫵 On you · 7`, `· nothing` when empty), over its items, then how many are listed in the top On you. In a session's row (`compact`) the holder groups are the board's outer level, not the row's: the row draws its items, one line each, and no title. */
function groupLines(g: OverviewGroup, ink: Ink, compact: boolean, line: BoardLines): string[] {
  const items = g.items.map(i => itemLine(i, g.kind, ink, compact ? line.tree : g.kind === 'not_started' ? line.on_others : line[`on_${g.kind}`]))
  if (compact) return items
  const count = g.items.length + (g.above ?? 0)
  // An empty group says so in its title (`· nothing`), once: no second line.
  const suffix = g.kind === 'not_started' ? `${count} case${count === 1 ? '' : 's'}` : `${count || 'nothing'}`
  return [`**${esc(g.title)} · ${suffix}**`, ...items, ...(g.above ? [`_+${g.above} listed above_`] : [])]
}

/** An overview as lines: the lead, then each group's title over its items, then what was cut. Its counts are the groups' own (and `+N listed above` where the top block holds some), so no line repeats them. */
function overviewLines(o: BoardOverview, hidden: number, ink: Ink, line: BoardLines): string[] {
  return [
    ...(o.lead ? [oneLine(o.lead)] : []),
    ...o.groups.flatMap(g => groupLines(g, ink, o.compact, line)),
    ...(hidden ? [`_+${hidden} more_`] : []),
    ...(o.others ? [`+${o.others.length} other builder${o.others.length === 1 ? '' : 's'}: ${o.others.map(chipText).join(' · ')}`, ...o.others.flatMap(needLines)] : []),
  ]
}

/** A session's description on one line, each ticket key in it linked to its page when `[tickets] url` is set. */
const described = (text: string, tickets: TicketLinks | undefined): string => ticketRuns(text.replace(/\s*\n\s*/g, ' '), tickets).map(r => r.url ? link(r.url, r.text) : esc(r.text)).join('')

/** A session's row: its text, and the CI marks it drew. */
function rowText(s: BoardSession, tickets: TicketLinks | undefined, line: BoardLines): Row {
  const { marks, ink } = inkOf()
  const parent = s.parent ? ` ← ${link(s.parent.url, s.parent.name)}` : ''
  // The board's own session, with an overview, has no header: the title names it. A status that nothing else on the row says (blocked, disconnected) takes its place.
  const lines = ownOverview(s) ? (ownStatusShown(s) ? [`**${homeStatusName(s.status.state)}**`] : []) : [`${s.emoji} **${link(s.url, s.name)}**${parent} — ${described(s.description, tickets)} · _${s.age}_${inTrouble(s.status.state) ? ` · ${homeStatusName(s.status.state)}` : ''}`]
  const p = s.progress
  if (p) {
    const linked = (text: string) => prMentions(text, p.prs).map(r => r.url ? link(r.url, r.text) : esc(r.text)).join('')
    // What the session itself is on, one item line, with the PRs it names linked.
    const selfLines = (limit: number) => {
      const own = p.self
      if (!own) return []
      const move = cutAtWord(own.move, limit)
      const tag = tagPart(own).label
      return [
        `- ${tag ? `${tag} · ` : ''}${own.declared ? `${esc(holderWords(own.holder, s.name))} · ` : ''}${actLabel(own.act)}${own.moveUrl ? moveText(move, own.moveUrl) : linked(move)}`,
        ...(own.waitLine ? [`  ${own.waitLine}`] : []),
        ...(own.meanwhile ? [`  Meanwhile: ${oneLine(cutAtWord(own.meanwhile, limit))}`] : []),
      ]
    }
    // The watched PRs no drawn item holds, on one line (labelled when an overview is drawn above it); then the flag when the progress is stale, which stays last.
    const restOf = (o: BoardOverview | undefined, at: Ink): string[] => {
      const ci = looseCi(p.ci, o?.groups ?? []).map(c => `${at(ciMark(c.check))} ${link(c.url, `#${c.number}`)}`.trim()).join(' · ')
      return [...(ci ? [`${o && holdsLinks(o.groups) ? 'Other PRs' : 'PRs'}: ${ci}`] : []), ...(p.stale ? [`_⚠ progress last updated ${p.stale}_`] : [])]
    }
    // The overview comes first and takes what the rest of the row leaves: unpinned items cut from the end, then what a folded session said cut at a word (fitOverview).
    const trial = inkOf().ink   // the trial draws that fit the overview are not the row
    const fitted = p.overview ? fitOverview(p.overview, (o, hidden, sl) => [...lines, ...selfLines(sl), ...overviewLines(o, hidden, trial, line), ...restOf(o, trial)].join('\n').length <= ROW_MAX) : undefined
    // What the session is on comes first: the counts and items under it are about the work it carries.
    lines.push(...selfLines(fitted?.selfLimit ?? Infinity))
    if (fitted) lines.push(...overviewLines(fitted.overview, fitted.hidden, ink, line))
    lines.push(...restOf(fitted?.overview, ink))
  } else {
    lines.push(...s.links.map(l => {
      switch (l.kind) {
        case 'watch': return `${link(l.url, l.label)} ${ink(ciMark(l.check))}`.trimEnd()
        case 'artifact': return `📎 ${link(l.url, l.label)}`
        case 'context': return `🔗 ${link(l.url, l.label)}`
        case 'channel': return `🔗 #${esc(l.name)}`
      }
    }))
  }
  return { text: lines.join('\n'), marks }
}

/** A row of a module: its text, and the CI marks it drew (the legend names those left on the board). */
type Row = { text: string; marks?: ReadonlySet<string>; /** How many asks (item lines) this row holds, when it is a slice of a longer list: what is left off is counted in asks, not in slices. */ count?: number }
const plain = (text: string): Row => ({ text })

/** `each`: how many sessions one of its rows stands for, when not one (the idle line names them all), so what does not fit is counted in sessions. */
type Group = { title: string; rows: Row[]; each?: number; /** The board's sessions: the group whose heading counts its rows, and the sessions the board counted without a row are counted in. */ sessions?: true }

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

const onYouLine = (n: BoardNeed, line: readonly ItemField[]): string => {
  const c = chipOfNeed(n)
  const builder = n.notStarted ? (c ? `no builder yet · ${chipText(c)}` : 'no builder yet') : c ? chipText(c) : undefined
  const head = `- ${fieldLine(line, {
    ...(n.key ? { key: keyPart(n.key, n.url, n.name), name: namePart(n.name) } : {}), ...tagPart(n),
    ...(n.holder ? { holder: `**${esc(n.holder)}**` } : {}), move: `${actLabel(n.act)}${moveText(n.text, n.key ? actUrl(n) : n.moveUrl)}${n.direct ? directText(n.direct, m => m, n.act) : ''}`,
    ...(n.wait ? { since: n.wait } : {}), ...(builder ? { builder } : {}),
  })}`
  return [head, ...(n.waitLine ? [`  ${n.waitLine}`] : []), ...(n.meanwhile ? [`  Meanwhile: ${oneLine(n.meanwhile)}`] : [])].join('\n')
}
/** One line per need, oldest first; the builder or the session that sent it is the chip at its end. */
const onYouText = (needs: BoardNeed[], more: number, pastDay: number, line: readonly ItemField[] = DEFAULT_LINE): string =>
  [...oldestFirst(needs).map(n => onYouLine(n, line)), ...(more ? [`_${moreText(more, pastDay)}_`] : [])].join('\n')

/** Whether one row has room for the On you with these `needs` listed, `more` counted past them (`pastDay` of those past a day). */
export const onYouFits: OnYouFits = (needs, more, pastDay) => onYouText(needs, more, pastDay).length <= ROW_MAX

/** Discord cuts no group: what waits on the operator is drawn whole, a session's run of lines being one row, and the pages take as many embeds as it needs. When the pages run out, rows come off the end of the board, On others and On me before On you. */
const never: OnYouFits = () => true

/** How Discord draws the board: rows with their builders rolled into them (no nesting), the default layout of `/action_items`. */
export const HOME_DRAWING: HomeDrawing = { fits: never, surface: 'discord', layout: NEEDS_LAYOUT, nests: false, uncut: true, change: changeLine, handoff: handoffLines }

/** A group's text as rows of at most ROW_MAX, cut between lines: one row when it fits (the common case), else as many as it takes, each carried to the next embed or page rather than cut. */
function chunked(text: string): Row[] {
  const rows: Row[] = []
  let cur = ''
  for (const line of text.split('\n')) {
    if (cur && cur.length + 1 + line.length > ROW_MAX) { rows.push(plain(cur)); cur = line } else cur = cur ? `${cur}\n${line}` : line
  }
  rows.push(plain(cur))
  return rows.map(r => ({ ...r, count: r.text.split('\n').filter(l => l.startsWith('- ')).length }))
}

/** The On you as one group (none when the board's own row draws it): its title says how many, and under it one line per thing waiting, oldest first, then the counts of the rest. */
function onYouGroup(o: BoardOnYou | null, line: readonly ItemField[]): Group {
  if (!o) return { title: '', rows: [] }
  const total = o.needs.length + o.more
  return { title: `${holderTitle('you')} · ${total || 'nothing'}`, rows: total ? chunked(onYouText(o.needs, o.more, o.pastDay, line)) : [] }
}

/** On me or On others as one group (none when nothing is held, or the board's own row draws it): its title says how many, and under it one line per item, oldest first, then the count of the rest. */
function heldGroup(kind: 'me' | 'others', h: BoardHeld | null, line: readonly ItemField[], agent?: string): Group {
  if (!h || !(h.items.length + h.more)) return { title: '', rows: [] }
  return { title: `${holderTitle(kind, agent)} · ${h.items.length + h.more}`, rows: chunked(onYouText(h.items, h.more, h.pastDay, line)) }
}

/** Not started as one group (none when nothing is queued, or the board's own row draws it): drawn after On others as `Not started · N cases`. */
function notStartedGroup(h: BoardHeld | null | undefined, line: readonly ItemField[]): Group {
  if (!h || !(h.items.length + h.more)) return { title: '', rows: [] }
  return { title: casesTitle('Not started', h.items.length, h.more), rows: chunked(onYouText(h.items, h.more, h.pastDay, line)) }
}

/** The small board's marks: the small hand-off feed's (shared/feed.ts TREE), so a case reads the same on the board and in the feed. */
const SMALL = TREE.small
/** A block marker Discord reads at the start of a line: a heading, subtext, a list item or a quote. */
const BLOCK_START = /^(?:#{1,3} |-# |[-+] |\d+[.)] )/
/** A line that starts with session text, made inert: its leading block marker escaped, so `# Approve` or `1. pick` draws as written. */
const lineSafe = (line: string): string => line.replace(BLOCK_START, m => /^\d/.test(m) ? m.replace(/[.)]/, '\\$&') : `\\${m}`)
/** How far in a line of the small board sits: two blanks a level. */
const indent = (depth: number): string => BLANK.repeat(2 * depth)
/** A chip without its emoji, for the end of a block's head (its emoji starts the head). */
const chipName = ({ emoji: _, ...c }: BoardChip): string => chipText(c)
/** A decision card's act: the operator decides, on the card. */
const CARD_ACT = { verb: 'decide', via: 'card' } as const
/**
 * A step's act, move and where it is done: the act's icon, else its kind's (linkFace), else a short word with ↗, never a raw host. Then its wait, and its builder
 * when not the block's. A decision card is the act Decide on its question, ➢ 🗳️ the card.
 */
function smallStep(n: BoardNeed, chip?: BoardChip): string {
  if (n.decision && !n.key) return smallStep({ ...n, decision: undefined, act: CARD_ACT, moveUrl: undefined, ...(n.moveUrl ? { direct: { url: n.moveUrl, label: 'card' } } : {}) } as BoardNeed, chip)
  const direct = n.direct ? `${SMALL.direct}${directLinkText({ url: n.direct.url, label: linkLabel(n.direct.url, false) }, n.act)}${n.direct.mark ? ` ${n.direct.mark}` : ''}` : ''
  const own = chipOfNeed(n)
  const other = own && own.name.toLowerCase() !== chip?.name.toLowerCase() ? ` · ${chipText(own)}` : ''
  return `${actLabel(n.act)}${moveText(n.text, n.key ? actUrl(n) : n.moveUrl)}${direct}${n.wait ? ` · ${n.wait}` : ''}${other}`
}
/** What heads the block of decision cards with no case. */
const DECISIONS_HEAD = `${actFace(CARD_ACT, '')!.icon} **Decisions**`
/**
 * A case as a block of the small board, its head at `depth` and its steps a level in: the head is the emoji of the session whose case it is (as a hand-off
 * feed heads a case), the key linked to the case's page (a Slack tag's key is "Slack ask"), the name, the phase's dot and tag, and the builder; each step on its
 * numbered ◦ line, a decision card among them. A need with no key is its head alone; the cards with no case are one block headed Decisions.
 */
function blockLines(b: CaseBlock, depth: number): string[] {
  const c = b.head.chip
  const emoji = b.head.emoji ?? c?.emoji
  const start = `${indent(depth)}${emoji ? `${emoji} ` : ''}`
  const waitLines = (n: BoardNeed): string[] => [
    ...(n.waitLine ? [`${indent(depth + 1)}${n.waitLine}`] : []),
    ...(n.meanwhile ? [`${indent(depth + 1)}Meanwhile: ${oneLine(n.meanwhile)}`] : []),
  ]
  const steps = (chip?: BoardChip) => b.steps.flatMap((n, i) => [`${indent(depth + 1)}◦ ${stepNumber(i, 'circles')} ${smallStep(n, chip)}`, ...waitLines(n)])
  if (b.head.decisions) return [`${indent(depth)}${DECISIONS_HEAD}`, ...steps()]
  const tail = [tagPart(b.head).label, ...(b.head.notStarted ? ['no builder yet'] : []), ...(c ? [chipName(c)] : [])].filter(Boolean)
  // A head at the left edge with no emoji before it starts with session text: made inert.
  if (!b.head.key) return [lineSafe([`${start}${smallStep(b.steps[0]!, c)}`, ...tail].join(' · ')), ...waitLines(b.steps[0]!)]
  const head = fieldLine(['key', 'name'], { key: keyPart(caseWords(b.head.key), b.head.url, b.head.name), name: namePart(b.head.name) })
  return [lineSafe([`${start}${head}`, ...tail].join(' · ')), ...steps(c)]
}
/** A unit of a small group: lines that stay together in one row, and how many cases they hold. */
type Unit = { text: string; cases: number }
/** Units as rows of at most ROW_MAX, cut between units: one row when it fits, else each row counting the cases it holds. */
function packed(units: Unit[]): Row[] {
  const rows: Row[] = []
  let cur: Unit[] = []
  const flush = () => { if (cur.length) rows.push({ text: cur.map(u => u.text).join('\n'), count: cur.reduce((n, u) => n + u.cases, 0) }); cur = [] }
  for (const u of units) { if (cur.length && [...cur, u].map(x => x.text).join('\n').length > ROW_MAX) flush(); cur.push(u) }
  flush()
  return rows
}
/** A holder group's title counting its cases: `🫵 On you · 3 cases`, `· nothing` when empty. */
const casesTitle = (title: string, cases: number, more: number): string => `${title} · ${cases + more ? `${cases + more} case${cases + more === 1 ? '' : 's'}` : 'nothing'}`
const moreUnit = (more: number, pastDay: number): Unit[] => more ? [{ text: `_${moreText(more, pastDay)}_`, cases: 0 }] : []
/** On you or On me drawn small: one block per case, oldest first, a card under its case and those with no case last. `elsewhere`: the board's other groups, where a case only a card names here finds its name. */
function smallCasesGroup(title: string, needs: BoardNeed[], more: number, pastDay: number, elsewhere: readonly BoardNeed[]): Group {
  const blocks = caseBlocks(needs, elsewhere)
  return { title: casesTitle(title, blocks.length, more), rows: blocks.length + more ? packed([...blocks.map(b => ({ text: blockLines(b, 0).join('\n'), cases: 1 })), ...moreUnit(more, pastDay)]) : [] }
}
/** On others drawn small: each person on a line of their own (a session by name, anyone outside hydra tagged `External`, then ›), their cases a level in. */
function smallOthersGroup(h: BoardHeld | null, elsewhere: readonly BoardNeed[]): Group {
  if (!h || !(h.items.length + h.more)) return { title: '', rows: [] }
  const people = byHolder(h.items, elsewhere)
  const units = people.flatMap(p => p.blocks.map((b, i) => ({ text: [...(i === 0 ? [holderHead(p.holder, 'small', { bold: t => `**${esc(t)}**`, code: codeTag })] : []), ...blockLines(b, 1)].join('\n'), cases: 1 })))
  return { title: casesTitle(holderTitle('others'), caseCount(people.flatMap(p => p.blocks)), h.more), rows: packed([...units, ...moreUnit(h.more, h.pastDay)]) }
}

/** A case block split into rows of at most ROW_MAX so `who` in small mode never clips a block with `…` and no count. */
function splitBlock(b: CaseBlock): Unit[] {
  const c = b.head.chip
  const emoji = b.head.emoji ?? c?.emoji
  const start = emoji ? `${emoji} ` : ''
  const waitLines = (n: BoardNeed): string[] => [
    ...(n.waitLine ? [`${indent(1)}${n.waitLine}`] : []),
    ...(n.meanwhile ? [`${indent(1)}Meanwhile: ${oneLine(n.meanwhile)}`] : []),
  ]
  if (!b.head.decisions && !b.head.key) {
    const tail = [tagPart(b.head).label, ...(b.head.notStarted ? ['no builder yet'] : []), ...(c ? [chipName(c)] : [])].filter(Boolean)
    return [{ text: [lineSafe([`${start}${smallStep(b.steps[0]!, c)}`, ...tail].join(' · ')), ...waitLines(b.steps[0]!)].join('\n'), cases: 1 }]
  }
  const head = b.head.decisions
    ? DECISIONS_HEAD
    : lineSafe([`${start}${fieldLine(['key', 'name'], { key: keyPart(caseWords(b.head.key!), b.head.url, b.head.name), name: namePart(b.head.name) })}`, tagPart(b.head).label, ...(b.head.notStarted ? ['no builder yet'] : []), ...(c ? [chipName(c)] : [])].filter(Boolean).join(' · '))
  const chip = b.head.decisions ? undefined : c
  const stepChunks = b.steps.map((n, i) => [`${indent(1)}◦ ${stepNumber(i, 'circles')} ${smallStep(n, chip)}`, ...waitLines(n)].join('\n'))
  const whole = [head, ...stepChunks].join('\n')
  if (whole.length <= ROW_MAX) return [{ text: whole, cases: b.head.decisions ? b.steps.length : 1 }]
  const units: Unit[] = []
  let cur: string[] = []
  let first = true
  const flush = () => {
    if (!cur.length) return
    units.push({ text: [first ? head : `${head} (cont.)`, ...cur].join('\n'), cases: cur.length })
    cur = []
    first = false
  }
  for (const s of stepChunks) {
    const prefix = first ? head : `${head} (cont.)`
    if (cur.length && [prefix, ...cur, s].join('\n').length > ROW_MAX) flush()
    cur.push(s)
  }
  flush()
  return units
}

/** Small-mode group for `/action_items who`: counts decision cards accurately in the title and splits oversized blocks across rows. */
function smallWhoGroup(title: string, needs: BoardNeed[], elsewhere: readonly BoardNeed[]): Group {
  const blocks = caseBlocks(needs, elsewhere)
  if (!blocks.length) return { title: `${title} · nothing`, rows: [] }
  const dec = blocks.find(b => b.head.decisions)
  const cases = blocks.length - (dec ? 1 : 0)
  const parts = [
    ...(cases ? [`${cases} case${cases === 1 ? '' : 's'}`] : []),
    ...(dec ? [`${dec.steps.length} decision${dec.steps.length === 1 ? '' : 's'}`] : []),
  ]
  return { title: `${title} · ${parts.join(', ')}`, rows: packed(blocks.flatMap(splitBlock)) }
}

/** The groups for a `/action_items who` filtered board: only the matched holder(s), or one escaped no-match line. */
function whoGroups(board: HomeBoard, w: BoardWho): { groups: Group[]; footer: string } {
  const scopeTag = w.scope ? ` (in ${w.scope})` : ''
  const elsewhere = [...board.onYou?.needs ?? [], ...board.onMe?.items ?? [], ...board.onOthers?.items ?? []]
  const ns = board.notStarted ? board.notStarted.items.length + board.notStarted.more : 0
  const liveHints = w.kind === 'others'
    ? (w.liveSessions ?? []).map(h => `_${esc(h.name)} is a live session — ${h.meCount} other item${h.meCount === 1 ? '' : 's'} under \`me\`_`)
    : []
  const footer = [
    ...liveHints,
    ...(ns ? [`_+${ns} not started (no holder yet)_`] : []),
    ...(board.more ? [`_+${board.more} sessions not read_`] : []),
    `Updated <t:${Math.floor(board.at / 1000)}:t>`,
  ].join('\n')
  if (w.kind === 'you') {
    const title = `${holderTitle('you')}${scopeTag}`
    if (board.size === 'small') return { groups: [board.onYou ? smallWhoGroup(title, board.onYou.needs, [...board.onMe?.items ?? [], ...board.onOthers?.items ?? []]) : { title: `${title} · nothing`, rows: [] }], footer }
    const total = board.onYou ? board.onYou.needs.length + board.onYou.more : 0
    return { groups: [{ title: `${title} · ${total || 'nothing'}`, rows: total && board.onYou ? chunked(onYouText(board.onYou.needs, board.onYou.more, board.onYou.pastDay, board.line.on_you)) : [] }], footer }
  }
  if (w.kind === 'me') {
    const base = w.scope && board.agent?.toLowerCase() === w.scope.toLowerCase() ? holderTitle('me') : holderTitle('me', board.agent)
    const title = `${base}${scopeTag}`
    if (board.size === 'small') return { groups: [board.onMe && board.onMe.items.length + board.onMe.more ? smallWhoGroup(title, board.onMe.items, elsewhere) : { title: `${title} · nothing`, rows: [] }], footer }
    const total = board.onMe ? board.onMe.items.length + board.onMe.more : 0
    return { groups: [{ title: `${title} · ${total || 'nothing'}`, rows: total && board.onMe ? chunked(onYouText(board.onMe.items, board.onMe.more, board.onMe.pastDay, board.line.on_me)) : [] }], footer }
  }
  if (w.kind === 'others') {
    const groups = w.holders.map(h => {
      const title = `${HOLDER_MARKS.others} ${h.name}${scopeTag}`
      return board.size === 'small'
        ? smallWhoGroup(title, h.items, elsewhere)
        : { title: `${title} · ${h.items.length}`, rows: chunked(onYouText(h.items, 0, 0, board.line.on_others)) }
    })
    return { groups, footer }
  }
  const echoed = esc(cutAtWord(w.query.replace(/\s*\n\s*/g, ' '), 100))
  const where = w.scope ? ` in ${esc(w.scope)}'s tree (use scope: all for every session)` : ''
  const live = w.liveSession ? ` — ${esc(w.liveSession.name)} is a live session (${w.liveSession.meCount} item${w.liveSession.meCount === 1 ? '' : 's'} under \`me\`)` : ''
  const list = w.available.length ? `Current holders: ${w.available.map(esc).join(', ')}.` : 'Nothing is held right now.'
  return { groups: [{ title: '', rows: [plain(`No items held by "${echoed}"${where}${live}. ${list}`)] }], footer }
}

/** The board as titled groups of rows (its sessions, those idle over a day, then the finished ones), and the line that closes it. */
function groupsOf(board: HomeBoard): { groups: Group[]; footer: string } {
  if (board.who) return whoGroups(board, board.who)
  const count = board.sessions.length + board.more + board.longIdle.length
  // The heading is left out when there is nothing under it; once drawn, discordHomePages counts the rows that fit under it.
  const heading = board.sessions.length || board.more || !count ? board.title.slice(0, EMBED_LIMITS.title) : ''
  const outside = board.outside ? [`_+${board.outside.count} more outside ${esc(board.outside.root)}_`] : []
  const sessions: Group = { title: heading, rows: count ? [...board.sessions.map(s => rowText(s, board.tickets, board.line)), ...outside.map(plain)] : [board.outside ? '_Nothing in this tree is running._' : '_No sessions running._', ...outside].map(plain), sessions: true }
  const of: Record<string, () => Group[]> = {
    // A small board draws each case as a block of numbered steps, as a small hand-off feed draws it.
    on_you: () => [board.size !== 'small' ? onYouGroup(board.onYou, board.line.on_you) : board.onYou ? smallCasesGroup(holderTitle('you'), board.onYou.needs, board.onYou.more, board.onYou.pastDay, [...board.onMe?.items ?? [], ...board.onOthers?.items ?? []]) : { title: '', rows: [] }],
    on_me: () => [board.size !== 'small' ? heldGroup('me', board.onMe, board.line.on_me, board.agent) : board.onMe && board.onMe.items.length + board.onMe.more ? smallCasesGroup(holderTitle('me', board.agent), board.onMe.items, board.onMe.more, board.onMe.pastDay, [...board.onYou?.needs ?? [], ...board.onOthers?.items ?? []]) : { title: '', rows: [] }],
    on_others: () => [
      board.size !== 'small' ? heldGroup('others', board.onOthers, board.line.on_others) : smallOthersGroup(board.onOthers, [...board.onYou?.needs ?? [], ...board.onMe?.items ?? []]),
      ...(board.notStarted && board.notStarted.items.length + board.notStarted.more
        ? [board.size !== 'small' ? notStartedGroup(board.notStarted, board.line.on_others) : smallCasesGroup('Not started', board.notStarted.items, board.notStarted.more, board.notStarted.pastDay, [...board.onYou?.needs ?? [], ...board.onMe?.items ?? [], ...board.onOthers?.items ?? []])]
        : []),
    ],
    tree: () => [sessions],
    idle: () => board.longIdle.length ? [{ title: `${LONG_IDLE_TITLE} (${board.longIdle.length})`, rows: [plain(longIdleRow(board.longIdle))], each: board.longIdle.length }] : [],
    recent: () => board.recent.length ? [{ title: `Recent (${board.recent.length})`, rows: board.recent.map(r => plain(`${link(r.url, r.name)} — ${oneLine(r.description)}${r.duration ? ` · _${r.duration}_` : ''}`)) }] : [],
  }
  return { groups: board.layout.flatMap(m => of[m]!()), footer: `${footnoteText(board, esc) ? `_${footnoteText(board, esc)}_\n` : ''}Updated <t:${Math.floor(board.at / 1000)}:t>` }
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

/** One row of the board, with `head` (its group's title) over it when it is the first of its group in an embed. */
type Piece = { group: number; text: string; count?: number; marks?: ReadonlySet<string>; head?: string; /** A module that goes on into this embed: its heading says so. */ cont?: true }
type Embed = Piece[]
const pieceText = (p: Piece, count = ''): string => p.head ? `## ${esc(p.head)}${p.cont ? ' (cont.)' : count}${p.text ? `\n${p.text}` : ''}` : p.text
/** Room kept in a heading for the count of rows drawn under it, which is known only when the pages are done. */
const COUNT_ROOM = ' (000)'

/** What did not fit, by group: "Not shown: 152 more in Active Sessions, 5 in Recent". */
function notShown(groups: Group[], hidden: number[]): string | undefined {
  const parts = groups.flatMap((g, i) => hidden[i] ? [`${hidden[i]} ${i === hidden.findIndex(Boolean) ? 'more ' : ''}in ${oneLine(g.title.replace(/ (\(\d+\)| · \d+(?: cases?)?)$/, ''))}${g.title.startsWith(holderTitle('you')) ? ' (all on /sessions)' : ''}`] : [])
  return parts.length ? `_Not shown: ${parts.join(', ')}_` : undefined
}

/** What each CI mark drawn on the board means, for the marks that are drawn: said once, at the foot, not at every PR. */
const MARKS = [['✓', 'checks passed'], ['✗', 'checks failed'], ['⏳', 'checks running']] as const
const legendOf = (kept: readonly Piece[]): string | undefined => {
  const seen = new Set(kept.flatMap(p => [...(p.marks ?? [])]))
  const said = MARKS.filter(([mark]) => seen.has(mark))
  return said.length ? `_${said.map(([mark, what]) => `${mark} ${what}`).join(' · ')}_` : undefined
}

/**
 * The board as one embed: each module is a heading over its rows, one after another. It is split only when Discord's limits force it
 * (4096 characters an embed, 6000 a message, 10 embeds a message), and then at a module boundary: a module that does not fit what is left
 * of the embed starts the next one, and only a module longer than a whole embed goes on over its rows into the next. A row is never
 * split (one too big for any embed is clipped). Embeds past `maxPages` messages, and the sessions the board counted without a row, are counted
 * by module on the last embed, then the legend of the CI marks and the footer: rows come off the end until all fit.
 */
export function discordHomePages(board: HomeBoard, maxPages = MAX_PAGES): APIEmbed[][] {
  const { groups, footer } = groupsOf(board)
  const pages: Embed[][] = [[[]]]
  const sessionsAt = groups.findIndex(g => g.sessions)
  const hidden = groups.map((_, i) => i === sessionsAt ? board.more : 0)
  const page = () => pages.at(-1)!
  const here = () => page().at(-1)!
  const descOf = (e: Embed, extra: string[] = []): string => [...e.map(p => pieceText(p, p.group === sessionsAt ? COUNT_ROOM : '')), ...extra].join(ROW_GAP)
  const pageSize = (p: Embed[]) => p.reduce((n, e) => n + descOf(e).length, 0)
  const room = (e: Embed, p: Embed[], add: Piece[]) => descOf([...e, ...add]).length <= EMBED_LIMITS.description && pageSize(p) - descOf(e).length + descOf([...e, ...add]).length <= EMBED_LIMITS.total - MORE_ROOM
  /** A new embed to take `first` (`need`: the length of all it is to take), on a new page when this one has no room for it; false when there is no page left. */
  const next = (first: Piece, need = descOf([first]).length): boolean => {
    if (page().length === EMBED_LIMITS.embeds || pageSize(page()) + need > EMBED_LIMITS.total - MORE_ROOM) {
      if (pages.length === maxPages) return false
      pages.push([])
    }
    page().push([])
    return true
  }
  let full = false
  groups.forEach((g, gi) => {
    const rows = g.rows.map(r => ({ ...r, text: clipRow(r.text) }))
    if (!g.title && !rows.length) return
    const each = g.each ?? 1
    // The heading goes over the module's first row; a module that goes on into the next embed says "(cont.)" in a heading there.
    let started = false
    const headed = (row: Row, goesOn = false): Piece => ({ group: gi, text: row.text, ...(row.count ? { count: row.count } : {}), ...(row.marks ? { marks: row.marks } : {}), ...(g.title ? (!started ? { head: g.title } : goesOn ? { head: g.title.replace(/ (\(\d+\)| · \d+(?: cases?)?)$/, ''), cont: true as const } : {}) : {}) })
    const whole = (rows.length ? rows : [plain('')]).map((row, k): Piece => ({ group: gi, text: row.text, ...(row.count ? { count: row.count } : {}), ...(row.marks ? { marks: row.marks } : {}), ...(k === 0 && g.title ? { head: g.title } : {}) }))
    // A module that fits an embed and a page whole is never split: it starts the next embed (or page) when what is left does not hold it. Only a module longer than that goes on over embeds.
    if (!full && here().length && !room(here(), page(), whole) && room([], [[]], whole)) next(whole[0]!, descOf(whole).length)
    for (const row of rows.length ? rows : [plain('')]) {
      let piece = headed(row)
      if (!full && !room(here(), page(), [piece]) && here().length) { piece = headed(row, true); full = !next(piece) }
      if (full) hidden[gi] += rows.length ? row.count ?? each : 0
      else { here().push(piece); started = true }
    }
  })
  // The count, the legend and the footer go last; a row comes off the end (and is counted) until they fit.
  const extras = () => [notShown(groups, hidden), legendOf(pages.flat(2)), footer].filter((x): x is string => !!x)
  for (;;) {
    const last = here()
    if (descOf(last, extras()).length <= EMBED_LIMITS.description && pageSize(page()) - descOf(last).length + descOf(last, extras()).length <= EMBED_LIMITS.total) break
    // The count, the legend and the footer take an embed of their own on this page when there is room, before a row is given up for them; never a page of their own.
    if (last.length && page().length < EMBED_LIMITS.embeds && pageSize(page()) + descOf([], extras()).length <= EMBED_LIMITS.total) { page().push([]); continue }
    const from = [...page()].reverse().find(e => e.some(p => p.text))
    if (!from) break
    const at = from.findLastIndex(p => p.text)
    const [gone] = from.splice(at, 1)
    hidden[gone!.group] += gone!.count ?? groups[gone!.group]!.each ?? 1
    if (gone!.head && at < from.length && from[at]!.group === gone!.group) from[at] = { ...from[at]!, head: gone!.head }
    if (!last.length && page().length > 1) page().pop()
  }
  const lastEmbed = here()
  // The sessions heading counts the rows drawn under it: those left off the pages are in the line that counts what did not fit.
  const drawn = pages.flat(2).filter(p => p.group === sessionsAt && p.text).length
  const count = drawn && board.sessions.length && !board.scoped ? ` (${drawn})` : ''
  return pages.map(p => p.map(e => {
    const description = [...e.map(x => pieceText(x, x.group === sessionsAt ? count : '')), ...(e === lastEmbed ? extras() : [])].join(ROW_GAP)
    return { color: COLOR, ...(description ? { description } : {}) }
  }))
}

/** Answers one `/action_items`: deferred at once (Discord waits 3 s for a first answer), then the handler's board or refusal, seen by the asker alone. */
export async function answerHomeCommand(interaction: ChatInputCommandInteraction, handler: (req: HomeRequest) => Promise<void>, layout?: HomeLayout): Promise<void> {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral })
  let shown = false
  try {
    const who = layout ? undefined : interaction.options.getString('who') ?? undefined
    await handler({
      userId: interaction.user.id,
      channelId: interaction.channelId,
      all: interaction.options.getString('scope') === 'all',
      ...(who ? { who } : {}),
      rows: HOME_ROWS,
      ...(layout ? { layout } : {}),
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

/** Answers Discord autocomplete for `/action_items`'s `who` option: current holders, capped at Discord's 25-choice limit. */
export async function answerHomeAutocompleteCommand(
  interaction: AutocompleteInteraction,
  handler: (req: HomeAutocompleteRequest) => Promise<string[]>,
): Promise<void> {
  const focused = interaction.options.getFocused(true)
  if (focused.name !== 'who') { await interaction.respond([]); return }
  const choices = await handler({
    userId: interaction.user.id,
    channelId: interaction.channelId,
    all: interaction.options.getString('scope') === 'all',
    query: String(focused.value ?? ''),
  })
  await interaction.respond(choices.slice(0, 25).map(name => ({ name: name.slice(0, 100), value: name.slice(0, 100) })))
}

/** Routes a non-button Discord interaction to `/action_items` or `/sessions` (command or `who` autocomplete). */
export function dispatchHomeInteraction(
  interaction: Interaction,
  home: { handler: (req: HomeRequest) => Promise<void>; autocomplete?: (req: HomeAutocompleteRequest) => Promise<string[]> },
): void {
  if (interaction.isAutocomplete?.()) {
    if (interaction.commandName === HOME_COMMAND.name && home.autocomplete) {
      answerHomeAutocompleteCommand(interaction, home.autocomplete).catch(e => process.stderr.write(`discord gateway: /${HOME_COMMAND.name} autocomplete failed: ${e}\n`))
    }
    return
  }
  const cmd = interaction.isChatInputCommand() ? HOME_COMMANDS.find(h => h.command.name === interaction.commandName) : undefined
  if (cmd && interaction.isChatInputCommand()) {
    answerHomeCommand(interaction, home.handler, cmd.layout).catch(e => process.stderr.write(`discord gateway: /${cmd.command.name} failed: ${e}\n`))
  }
}

/** The board as messages in a channel, one per page, the first replying to `replyTo`: the typed `sessions` command, which answers as the slash command does but to everyone there. */
export async function postHomePages(ch: TextBasedChannel, board: HomeBoard, replyTo?: string): Promise<void> {
  if (!('send' in ch)) return   // a group DM cannot be sent to
  for (const [i, embeds] of discordHomePages(board).entries()) await ch.send({ embeds, allowedMentions: NO_MENTIONS, ...(i === 0 && replyTo ? { reply: { messageReference: replyTo, failIfNotExists: false as const } } : {}) })
}

/** The registered command is ours as we set it: name, description and options. Fields Discord fills in itself (contexts, integration types) are not compared, or every restart would edit it. */
function sameAsOurs(c: ApplicationCommand, ours: ChatInputApplicationCommandData): boolean {
  return c.name === ours.name && c.description === ours.description && ApplicationCommand.optionsEqual(c.options, ours.options ?? [])
}

/** Registers `/action_items` and `/sessions` in one guild if one of `operators` is in it, where it is missing or differs. True when it is there now. Throws what Discord refuses. */
export async function registerHomeIn(guild: Guild, operators: string[]): Promise<boolean> {
  const member = await Promise.any(operators.map(id => guild.members.fetch(id))).catch(() => null)
  if (!member) return false
  const commands = await guild.commands.fetch()
  for (const { command } of HOME_COMMANDS) {
    const existing = commands.find(c => c.name === command.name)
    if (!existing) await guild.commands.create(command)
    else if (!sameAsOurs(existing, command)) await existing.edit(command)
  }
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
