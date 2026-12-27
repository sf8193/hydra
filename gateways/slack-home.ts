/**
 * The Home board (shared/home-board.ts) as Slack's App Home tab: Block Kit, the board's plain text escaped here and nowhere else.
 */

import { tagOf, type Phase } from '../shared/phases.js'
import { moreText, footnoteText, ciMark, fitOverview, holderWords, holdsLinks, looseCi, ownOverview, ownStatusShown, inTrouble, chipOfNeed, oldestFirst, LONG_IDLE_TITLE, prMentions, type BoardLink, type BoardProgress, type BoardSession, type HomeBoard, type HomeStatus, type BoardNeed, type BoardOnYou, type BoardOverview, type OnYouFits, type OverviewGroup, type BoardItem, type BoardChip, type BoardHeld, type BoardItemLink } from '../shared/home-board.js'
import { cutAtWord, firstChars } from '../shared/text.js'
import { homeStatusAction, homeStatusLabel, homeStatusName, homeStatusTone } from '../infra/home-status.js'
import { esc, link, statusButton, type HomeTabBlock, type HomeTabButton } from './slack-blocks.js'
import { foldDeepest, rowCount } from '../shared/home-tree.js'
import { DEFAULT_LAYOUT, DEFAULT_LINE, fieldLine, type HomeModule, type ItemField, type LineModule } from '../shared/home-layout.js'
import type { HomeDrawing } from './gateway.js'
import { linkFace } from '../shared/link-icons.js'
import { actFace, type Act } from '../shared/acts.js'
import { arrow, handoffTree, holderSideWords, OLD_MOVE_MAX, type FeedChange, type Handoff, type HandoffStyle } from '../shared/feed.js'

/** A row's status as its button: pressing it confirms then acts (`actionable` and a status that acts), or else opens `url`. */
export function homeStatusAccessory(status: HomeStatus, sessionId: string, url: string, actionable = true): HomeTabButton {
  return statusButton({ status, label: homeStatusLabel(status), tone: homeStatusTone(status), action: actionable ? homeStatusAction(status) : undefined }, sessionId, url)
}


const HEADER_MAX = 150  // a header's text, Slack's limit
const SECTION_TEXT_MAX = 3000
const NAME_MAX = 100
const CONTEXT_TEXT_MAX = 2900  // the text of one context element, under Slack's 3000

/** A row's line. A name is cut before it is escaped (so no entity, link or emoji is cut through): 100 characters each, which stays under SECTION_TEXT_MAX. */
function rowText(s: BoardSession): string {
  const parent = s.parent ? ` ← ${link(s.parent.url, firstChars(s.parent.name, NAME_MAX))}` : ''
  return `${s.emoji} *${link(s.url, firstChars(s.name, NAME_MAX))}*${parent} — ${esc(cutAtWord(s.description, 80))} · _${s.age}_`
}

const url = (u: string): string => u.replace(/&/g, '&amp;').replace(/\|/g, '%7C')

/** A builder as a chip: its emoji and name linking to its thread, a ❗ after it when it holds a need open. A name no live session answers to is plain text. */
const chipText = (c: BoardChip): string => `${c.emoji ? `${c.emoji} ` : ''}${c.url ? `<${url(c.url)}|${esc(c.name)}>` : esc(c.name)}${c.holderWords ? ` · ${esc(c.holderWords)}` : ''}${c.trouble ? ` (${esc(c.trouble)})` : ''}${c.needs ? ' ❗' : ''}`
/** What a builder holds open for the operator, one line each under the item (or the line of other builders) that draws it. */
const needLines = (c: BoardChip): string[] => (c.lines ?? []).map(t => `   ↳ ${esc(c.name)}: ${esc(t)}`)

/** A move as the line shows it: escaped text, linked to its `move_url` when the item has one. */
/** Where the move is done, after a move that links to the message explaining it: ` · <url|PR #12 ↗> ✓`, or with its kind's icon ` · 🔗 <url|Slack>` (linkFace). */
const directText = (l: BoardItemLink, act?: Act): string => ` · ${linkFace(l, true, t => `<${url(l.url)}|${esc(t)}>`, act)}${l.mark ? ` ${l.mark}` : ''}`
/** An act's bold label before its move (shared/acts.ts), in the tab's mrkdwn: `*Send Slack* `; nothing without one. */
const actLabel = (act?: Act): string => { const f = actFace(act, ''); return f ? `*${f.label}* ` : '' }
const moveText = (move: string, moveUrl?: string, mark?: string): string => moveUrl ? `<${url(moveUrl)}|${esc(move)}>${mark ? ` ${mark}` : ''}` : esc(move)

/** An item on one line, its fields in the order of the module's `line` (the default: "• KEY Name `phase` · the move · ⚠ 2d · PR #12 ✓ · 🐸 frog"), then under it its wait/meanwhile and what its builder holds open. */
function itemLine(i: BoardItem, kind: OverviewGroup['kind'], line: readonly ItemField[]): string {
  const links = (i.links ?? []).map(l => `${linkFace(l, false, t => `<${url(l.url)}|${esc(t)}>`)}${l.mark ? ` ${l.mark}` : ''}`).join(' · ')
  const builder = i.notStarted ? (i.chip ? `no builder yet · ${chipText(i.chip)}` : 'no builder yet') : i.chip ? chipText(i.chip) : undefined
  const text = fieldLine(line, {
    ...(i.derived ? {} : { key: i.url ? `<${url(i.url)}|${esc(i.key)}>` : `*${esc(i.key)}*`, ...(i.name ? { name: esc(i.name) } : {}), ...tagPart(i) }),
    ...(kind === 'others' && typeof i.holder === 'object' ? { holder: `*${esc(i.holder.external)}*` } : {}),
    move: `${actLabel(i.act)}${moveText(i.move, i.moveUrl, i.moveMark)}${i.direct ? directText(i.direct, i.act) : ''}`,
    ...(i.wait ? { since: i.wait } : {}), ...(builder ? { builder } : {}), ...(links ? { links } : {}),
  })
  return [`• ${text}`, ...(i.waitLine ? [`   ${esc(i.waitLine)}`] : []), ...(i.meanwhile ? [`   Meanwhile: ${esc(i.meanwhile)}`] : []), ...(i.chip ? needLines(i.chip) : [])].join('\n')
}

/** A group's title over its items, then how many are listed in the top On you (a row, `compact`, draws only its items). */
function groupLines(g: OverviewGroup, compact: boolean, line: Readonly<Record<LineModule, readonly ItemField[]>>): string[] {
  const items = g.items.map(i => itemLine(i, g.kind, compact ? line.tree : g.kind === 'not_started' ? line.on_others : line[`on_${g.kind}` as LineModule]))
  // In a session's row the holder groups are the board's outer level, not the row's: the row draws its items, one line each, under its headline, and no group title.
  if (compact) return items
  const count = g.items.length + (g.above ?? 0)
  const head = g.kind === 'not_started' ? `*${g.title} · ${count} case${count === 1 ? '' : 's'}*` : `*${g.title}*`
  return [head, ...(items.length ? items : g.empty ? [`_${g.empty}_`] : []), ...(g.above ? [`_+${g.above} listed above_`] : [])]
}

/** An overview as lines: the headline, the lead, then each group's title over its items, then what was cut. */
function overviewLines(o: BoardOverview, hidden: number, line: Readonly<Record<LineModule, readonly ItemField[]>>): string[] {
  return [
    ...(o.headline ? [`*${esc(o.headline)}*`] : []),
    ...(o.lead ? [esc(o.lead)] : []),
    ...o.groups.flatMap(g => groupLines(g, o.compact, line)),
    ...(hidden ? [`_+${hidden} more_`] : []),
    ...(o.others ? [`+${o.others.length} other builder${o.others.length === 1 ? '' : 's'}: ${o.others.map(chipText).join(' · ')}`, ...o.others.flatMap(needLines)] : []),
  ]
}

/**
 * A row's progress: what it is on (escaped, then the PRs it names linked), then its overview, one line of CI marks, then the
 * flag when its progress is stale, which stays last. Lines are dropped to fit one context element, the fixed lines first kept: the overview takes what they leave, its items cut from the end.
 */
function progressLines(p: BoardProgress, line: Readonly<Record<LineModule, readonly ItemField[]>>): string[] {
  const linked = (text: string) => prMentions(esc(text), p.prs).map(r => r.url ? `<${r.url}|${r.text}>` : r.text).join('')
  // What the session itself is on, one item line, with the PRs it names linked.
  const selfLines = (limit: number) => {
    const s = p.self
    if (!s) return []
    const move = cutAtWord(s.move, limit)
    const tag = tagPart(s).label
    return [
      `• ${tag ? `${tag} · ` : ''}${s.declared ? `${esc(holderWords(s.holder))} · ` : ''}${actLabel(s.act)}${s.moveUrl ? moveText(move, s.moveUrl) : linked(move)}`,
      ...(s.waitLine ? [`   ${esc(s.waitLine)}`] : []),
      ...(s.meanwhile ? [`   Meanwhile: ${esc(cutAtWord(s.meanwhile, limit))}`] : []),
    ]
  }
  // The watched PRs no drawn item holds, on one line.
  const restOf = (o: BoardOverview | undefined, sl: number): string[] => {
    const ci = looseCi(p.ci, o?.groups ?? []).map(c => `${ciMark(c.check)} <${c.url}|#${c.number}>`.trim()).join(' · ')
    const rest = [...(ci ? [`${o && holdsLinks(o.groups) ? 'Other PRs: ' : ''}${ci}`] : [])]
    while (rest.length && size([...selfLines(sl), ...rest]) > CONTEXT_TEXT_MAX) rest.pop()
    return rest
  }
  const stale = p.stale ? [`_⚠ progress last updated ${p.stale}_`] : []
  const size = (lines: string[]) => [...lines, ...stale].join('\n').length
  // The overview takes what the fixed lines leave: unpinned items cut from the end, then what a folded session said cut at a word (fitOverview).
  const fitted = p.overview ? fitOverview(p.overview, (o, hidden, sl) => size([...selfLines(sl), ...overviewLines(o, hidden, line), ...restOf(o, sl)]) <= CONTEXT_TEXT_MAX) : undefined
  const sl = fitted?.selfLimit ?? Infinity
  return [...selfLines(sl), ...(fitted ? overviewLines(fitted.overview, fitted.hidden, line) : []), ...restOf(fitted?.overview, sl), ...stale]
}

/** One of a row's links as its context line. */
export function slackLinkLine(l: BoardLink): string {
  switch (l.kind) {
    case 'watch': return `• ${link(l.url, l.label)} ${ciMark(l.check)}`
    case 'artifact': return `• 📎 ${link(l.url, l.label)}`
    case 'context': return `• 🔗 ${link(l.url, l.label)}`
    case 'channel': return `• 🔗 <#${l.channelId}|${esc(l.name)}>`
  }
}

/** The sessions idle over a day, on one line, each name its link; the names past what one context element holds are counted. */
function longIdleLine(sessions: HomeBoard['longIdle']): string {
  const head = `_${LONG_IDLE_TITLE} (${sessions.length}):_ `
  const names: string[] = []
  for (const [i, s] of sessions.entries()) {
    const rest = sessions.length - i - 1
    const tail = rest ? `, +${rest} more` : ''
    if ((head + [...names, link(s.url, s.name)].join(', ') + tail).length > CONTEXT_TEXT_MAX) {
      names.push(`+${sessions.length - i} more`)
      break
    }
    names.push(link(s.url, s.name))
  }
  return head + names.join(', ')
}

/** Where an item stands, as its line's label field: its phase's dot, then its tag in code (shared/phases.ts tagOf). */
const tagPart = (i: { label?: string; phase?: Phase[] }): { label?: string } => { const t = tagOf(i); return t.text ? { label: `${t.dot ? `${t.dot} ` : ''}\`${esc(t.text)}\`` } : {} }
const onYouLine = (n: BoardNeed, line: readonly ItemField[]): string => {
  const c = chipOfNeed(n)
  const builder = n.notStarted ? (c ? `no builder yet · ${chipText(c)}` : 'no builder yet') : c ? chipText(c) : undefined
  const head = `• ${fieldLine(line, {
    ...(n.key ? { key: n.url ? `<${url(n.url)}|${esc(n.key)}>` : esc(n.key), ...(n.name ? { name: esc(n.name) } : {}) } : {}), ...tagPart(n),
    ...(n.holder ? { holder: `*${esc(n.holder)}*` } : {}), move: `${actLabel(n.act)}${moveText(n.text, n.moveUrl)}${n.direct ? directText(n.direct, n.act) : ''}`,
    ...(n.wait ? { since: n.wait } : {}), ...(builder ? { builder } : {}),
  })}`
  return [head, ...(n.waitLine ? [`   ${esc(n.waitLine)}`] : []), ...(n.meanwhile ? [`   Meanwhile: ${esc(n.meanwhile)}`] : [])].join('\n')
}
/** One line per need, oldest first; the builder or the session that sent it is the chip at its end. */
const onYouBody = (needs: BoardNeed[], more: number, pastDay: number, line: readonly ItemField[] = DEFAULT_LINE): string[] => [...oldestFirst(needs).map(n => onYouLine(n, line)), ...(more ? [`_${moreText(more, pastDay)}_`] : [])]

/** Whether the On you section has room for the On you with these `needs` listed, `more` counted past them (`pastDay` of those past a day) (its head line is the longest, 'nothing on you'). */
export const onYouFits: OnYouFits = (needs, more, pastDay) => ['*🫵 nothing on you*', ...onYouBody(needs, more, pastDay)].join('\n').length <= SECTION_TEXT_MAX

/** The On you as one section's text: how many, then one line per thing waiting, oldest first, then the counts of the rest. */
function onYouText(o: BoardOnYou, line: readonly ItemField[]): string {
  const total = o.needs.length + o.more
  return [`*🫵 ${total ? `${total} on you` : 'nothing on you'}*`, ...onYouBody(o.needs, o.more, o.pastDay, line)].join('\n')
}

/** Plain text as the Markdown `send` takes (a post, not the tab's mrkdwn): the marks that would open markup dropped, and no `<` or `@` that Slack would read as a link or a mention. */
const inert = (text: string): string => text.replace(/[*~`\\[\]]/g, '').replace(/\s*\n\s*/g, ' ').replace(/[<@]/g, '$&\u200b')
const mdLink = (text: string, to?: string): string => to ? `[${inert(text)}](<${to}>)` : inert(text)
/** An item's key as a feed draws it: linked to its page; with no name or page beside it, the key is the item's name, in bold. */
const keyPart = (key: string, url: string | undefined, named: boolean): string => named ? mdLink(key, url) : `**${mdLink(key, url)}**`
const namePart = (name?: string): string | undefined => name ? `**${inert(name)}**` : undefined

/** A feed's line: an item's line with what changed as old → new, and the session at its end. A session's own turn is named by the session, in bold, linked to its thread. */
export function changeLine(c: FeedChange, line: readonly ItemField[]): string {
  const holder = arrow(c.holder, h => inert(holderSideWords(h, holderWords)))
  const label = arrow(c.label, l => `\`${inert(l)}\``)
  const move = arrow(c.move, (m, side) => side === 'to' ? mdLink(m, c.moveUrl) : inert(cutAtWord(m, OLD_MOVE_MAX)))
  return fieldLine(line, {
    key: keyPart(c.key, c.url, !c.turn && !!(c.name || c.url)), name: namePart(c.name),
    ...(label ? { label } : {}), ...(holder ? { holder } : {}), ...(move ? { move } : {}), ...(c.chip ? { builder: `${c.chip.emoji ? `${c.chip.emoji} ` : ''}${mdLink(c.chip.name, c.chip.url)}` } : {}),
  })
}

/**
 * A case of a hand-off feed (shared/feed.ts handoffTree) as a post's `markdown_text`: the case's key linked to its page and its name as a feed's line draws them,
 * a step linked to the message that carries it and then to where it is done. A small feed is the same tree at the usual size: Slack's only small text is a
 * context block, which reads mrkdwn, not this Markdown, and holds 3,000 characters.
 */
export function handoffLines(h: Handoff, emoji: string, style: HandoffStyle): string {
  return handoffTree(h, emoji, style, {
    head: c => fieldLine(['key', 'name'], { key: keyPart(c.key, c.url, !!(c.name || c.url)), name: namePart(c.name) }),
    bold: name => `**${inert(name)}**`,
    code: text => `\`${text}\``,
    move: s => mdLink(s.move, s.url),
    direct: (d, act) => linkFace(d, true, t => mdLink(t, d.url), act),
  }).join('\n')
}

/** How the Slack gateway draws the board when `[home.slack]` sets a layout: sessions nested under their parent, each drawn once. It has no default layout: the tab is the classic board until `[home.slack]` sets one. */
export const SLACK_HOME_DRAWING: HomeDrawing = { fits: onYouFits, surface: 'slack', nests: true, change: changeLine, handoff: handoffLines }

/** Slack's block cap, less the one block of the spawn input's section kept apart. */
const BLOCK_BUDGET = 99

/** On me or On others as one section's text, or nothing when nothing is held. */
function heldBlocks(emoji: string, what: string, h: BoardHeld | null, line: readonly ItemField[]): HomeTabBlock[] {
  if (!h || !(h.items.length + h.more)) return []
  return [{ type: 'section', text: { type: 'mrkdwn', text: [`*${emoji} ${h.items.length + h.more} ${what}*`, ...onYouBody(h.items, h.more, h.pastDay, line)].join('\n') } }, { type: 'divider' }]
}

/** Not started as one section's text after On others, or nothing when empty. */
function notStartedBlocks(h: BoardHeld | null | undefined, line: readonly ItemField[]): HomeTabBlock[] {
  if (!h || !(h.items.length + h.more)) return []
  const total = h.items.length + h.more
  return [{ type: 'section', text: { type: 'mrkdwn', text: [`*Not started · ${total} case${total === 1 ? '' : 's'}*`, ...onYouBody(h.items, h.more, h.pastDay, line)].join('\n') } }, { type: 'divider' }]
}

/** A row's blocks: its line with its status button, then its progress or links. `depth` indents a child under the session that spawned it. */
function rowBlocks(s: BoardSession, depth: number, line: Readonly<Record<LineModule, readonly ItemField[]>>): HomeTabBlock[] {
  const indent = depth ? `${'\u2003'.repeat(depth)}↳ ` : ''
  const blocks: HomeTabBlock[] = []
  if (!ownOverview(s) || ownStatusShown(s)) blocks.push({
    type: 'section',
    text: { type: 'mrkdwn', text: ownOverview(s) ? `${indent}*${homeStatusName(s.status.state)}*` : `${indent}${rowText(s)}` },
    accessory: homeStatusAccessory(s.status.state, s.sessionId, s.status.url, s.status.actionable),
  })
  const lines = s.progress ? progressLines(s.progress, line) : s.links.map(slackLinkLine)
  if (lines.length > 0) blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: lines.join('\n') }] })
  return blocks
}

/** The sessions a collapsed row stands for, by that row's id: its whole subtree, named on one line. */
type Collapsed = ReadonlyMap<string, readonly BoardSession[]>

const treeBlocks = (rows: readonly BoardSession[], depth: number, collapsed: Collapsed, drawRow: (s: BoardSession, depth: number) => HomeTabBlock[]): HomeTabBlock[] => rows.flatMap(s => [...drawRow(s, depth), ...(collapsed.has(s.sessionId) ? namesBlock(`${'\u2003'.repeat(depth + 1)}↳ ${collapsed.get(s.sessionId)!.length} under ${esc(firstChars(s.name, NAME_MAX))}, folded to fit Slack's block limit:`, collapsed.get(s.sessionId)!) : treeBlocks(s.children ?? [], depth + 1, collapsed, drawRow))])

/** Every row of the trees, parents before the sessions under them. */
const flatRows = (rows: readonly BoardSession[]): BoardSession[] => rows.flatMap(s => [s, ...flatRows(s.children ?? [])])

/** One block that names `sessions`, links only: those in trouble first, so a cut ever reaches only quiet ones. The names fill up to ten elements; the rest are counted. */
function namesBlock(lead: string, sessions: readonly BoardSession[]): HomeTabBlock[] {
  const quiet = (s: BoardSession) => !inTrouble(s.status.state)
  const ordered = [...sessions.filter(s => !quiet(s)), ...sessions.filter(quiet)]
  const elements: string[] = []
  let cur: string[] = []
  const textOf = (names: string[], tail = ''): string => `${elements.length ? '' : `_${lead}_ `}${names.join(' · ')}${tail}`
  let at = 0
  while (at < ordered.length) {
    const name = link(ordered[at]!.url, firstChars(ordered[at]!.name, NAME_MAX))
    const rest = ordered.length - at - 1
    if (textOf([...cur, name], rest ? ` · +${rest} more` : '').length > CONTEXT_TEXT_MAX) {
      if (!cur.length || elements.length === 9) break
      elements.push(textOf(cur))
      cur = []
      continue
    }
    cur.push(name)
    at++
  }
  elements.push(textOf(cur, at < ordered.length ? `${cur.length ? ' · ' : ''}+${ordered.length - at} more` : ''))
  return [{ type: 'context', elements: elements.map(text => ({ type: 'mrkdwn', text })) }]
}

/** The tree as blocks: roots divided, each with its children under it. `folded` Working or Idle rows past the room are one line of count; `left` roots (with all under them) are named on one line. */
function sessionBlocks(roots: readonly BoardSession[], folded: number, more: number, left: readonly BoardSession[], collapsed: Collapsed, drawRow: (s: BoardSession, depth: number) => HomeTabBlock[]): HomeTabBlock[] {
  const out = roots.flatMap((s, i): HomeTabBlock[] => [...treeBlocks([s], 0, collapsed, drawRow), ...(i < roots.length - 1 ? [{ type: 'divider' as const }] : [])])
  if (folded) out.push({ type: 'context', elements: [{ type: 'mrkdwn', text: `_+${folded} working or idle session${folded === 1 ? '' : 's'} folded to fit Slack's block limit_` }] })
  if (left.length) out.push(...namesBlock(`${left.length} more session${left.length === 1 ? '' : 's'} past Slack's block limit:`, left))
  if (more) out.push({ type: 'context', elements: [{ type: 'mrkdwn', text: `_+${more} more not shown_` }] })
  return out
}

/** The board as the layout says: its modules in order, then the spawn input and the time. */
export function slackHomeBlocks(board: HomeBoard): HomeTabBlock[] {
  const heading = (roots: readonly BoardSession[], folded: number): HomeTabBlock[] => roots.length || board.more ? [{ type: 'header', text: { type: 'plain_text', text: firstChars(roots.length && !board.scoped ? `${board.title} (${rowCount(roots) + folded})` : board.title, HEADER_MAX) } }] : []
  const outside: HomeTabBlock[] = board.outside ? [{ type: 'context', elements: [{ type: 'mrkdwn', text: `_+${board.outside.count} more outside ${esc(board.outside.root)}_` }] }] : []
  const count = board.sessions.length + board.more + board.longIdle.length
  const tail: HomeTabBlock[] = [
    { type: 'divider' },
    { type: 'section', text: { type: 'mrkdwn', text: ' ' } },
    {
      type: 'input',
      dispatch_action: true,
      element: {
        type: 'plain_text_input',
        action_id: 'home:spawn',
        placeholder: { type: 'plain_text', text: 'describe task... (prefix wt:repo for worktree)' },
        max_length: 500,
        dispatch_action_config: { trigger_actions_on: ['on_enter_pressed'] },
      },
      label: { type: 'plain_text', text: 'Spawn Session' },
    },
    { type: 'context', elements: [{ type: 'mrkdwn', text: `${footnoteText(board, esc) ? `_${footnoteText(board, esc)}_\n` : ''}<!date^${Math.floor(board.at / 1000)}^Updated {time}|Updated just now>` }] },
  ]
  const idle: HomeTabBlock[] = board.longIdle.length ? [...(board.sessions.length ? [{ type: 'divider' as const }] : []), { type: 'context', elements: [{ type: 'mrkdwn', text: longIdleLine(board.longIdle) }] }] : []
  const recent: HomeTabBlock[] = board.recent.length ? [{ type: 'divider' }, { type: 'header', text: { type: 'plain_text', text: `Recent (${board.recent.length})` } }, ...board.recent.map((r): HomeTabBlock => ({ type: 'section', text: { type: 'mrkdwn', text: `${link(r.url, r.name)} — ${esc(r.description)}${r.duration ? ` · _${r.duration}_` : ''}` } }))] : []
  // Cache each row's drawn blocks by row object (each row sits at one depth). foldDeepest copies rows with children, so only childless rows are reused.
  const drawn = new Map<BoardSession, HomeTabBlock[]>()
  const drawRow = (s: BoardSession, depth: number): HomeTabBlock[] => {
    let blocks = drawn.get(s)
    if (!blocks) drawn.set(s, blocks = rowBlocks(s, depth, board.line))
    return blocks
  }
  const modules = board.layout
  type Shape = { roots: readonly BoardSession[]; folded: number; withRecent: boolean; divided: boolean; left: readonly BoardSession[]; collapsed: Collapsed }
  const build = ({ roots, folded, withRecent, divided, left, collapsed }: Shape): HomeTabBlock[] => {
    const of: Record<HomeModule, () => HomeTabBlock[]> = {
      on_you: () => board.onYou ? [{ type: 'section', text: { type: 'mrkdwn', text: onYouText(board.onYou, board.line.on_you) } }, { type: 'divider' }] : [],
      on_me: () => heldBlocks('🤖', 'on me', board.onMe, board.line.on_me),
      on_others: () => [...heldBlocks('🤼', 'on others', board.onOthers, board.line.on_others), ...notStartedBlocks(board.notStarted, board.line.on_others)],
      tree: () => [...heading(roots, folded + rowCount(left)), ...(count === 0 ? [{ type: 'section' as const, text: { type: 'mrkdwn' as const, text: board.outside ? '_Nothing in this tree is running._' : '_No sessions running._' } }] : sessionBlocks(roots, folded, board.more, left, collapsed, drawRow)), ...outside],
      idle: () => idle,
      recent: () => withRecent ? recent : board.recent.length ? [{ type: 'context', elements: [{ type: 'mrkdwn', text: `_+${board.recent.length} recent not shown to fit Slack's block limit_` }] }] : [],
    }
    const all = [...modules.flatMap(m => of[m]!()), ...tail]
    return divided ? all : all.filter(b => b.type !== 'divider')
  }
  const fits = (shape: Shape) => build(shape).length <= BLOCK_BUDGET
  // The deepest Working or Idle rows fold into a count until the blocks fit. Past that only rows that matter remain, and the page is bounded by construction, at every level: the dividers go, then Recent, then the sessions under one row (the widest first) are named on one line, then the last roots are, each in trouble named before any is counted.
  const { roots, folded } = foldDeepest(board.sessions, (rs, f) => fits({ roots: rs, folded: f, withRecent: true, divided: true, left: [], collapsed: new Map() }))
  let shape: Shape = { roots, folded, withRecent: true, divided: true, left: [], collapsed: new Map() }
  for (const step of [{ divided: false }, { withRecent: false }] as const) if (!fits(shape)) shape = { ...shape, ...step }
  while (!fits(shape)) {
    // The open row with the most sessions under it (a row already collapsed, or inside one, is not open).
    const open = (rows: readonly BoardSession[]): BoardSession[] => rows.flatMap(s => shape.collapsed.has(s.sessionId) ? [] : [...(s.children?.length ? [s] : []), ...open(s.children ?? [])])
    const widest = open(shape.roots).sort((a, b) => rowCount(b.children!) - rowCount(a.children!))[0]
    if (!widest) break
    shape = { ...shape, collapsed: new Map([...shape.collapsed, [widest.sessionId, flatRows(widest.children!)]]) }
  }
  let keep = shape.roots.length
  while (!fits(shape) && keep > 1) {
    keep--
    shape = { ...shape, roots: roots.slice(0, keep), left: flatRows(roots.slice(keep)) }
  }
  return build(shape)
}
