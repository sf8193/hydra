/**
 * The Home board (shared/home-board.ts) as Slack's App Home tab: Block Kit, the board's plain text escaped here and nowhere else.
 */

import { ciMark, fitOverview, holderWords, holdsLinks, looseCi, ownOverview, ownStatusShown, runsOf, LONG_IDLE_TITLE, prMentions, type BoardLink, type BoardProgress, type BoardSession, type HomeBoard, type HomeStatus, type BoardNeed, type BoardOnYou, type BoardOverview, type OnYouFits, type OverviewGroup, type BoardItem, type BoardChip } from '../shared/home-board.js'
import { cutAtWord, firstChars } from '../shared/text.js'
import { homeStatusAction, homeStatusLabel, homeStatusName, homeStatusTone } from '../infra/home-status.js'
import { HOME_STATUS_ACTION_PREFIX } from '../shared/constants.js'

/** The Block Kit the Home tab is drawn in. */
export type HomeTabPlainText = { type: 'plain_text'; text: string; emoji?: boolean }
export type HomeTabMrkdwnText = { type: 'mrkdwn'; text: string }
export type HomeTabButton = {
  type: 'button'
  action_id: string
  text: HomeTabPlainText
  style?: 'primary' | 'danger'
  value?: string
  url?: string
  confirm?: {
    title: HomeTabPlainText
    text: HomeTabPlainText
    confirm: HomeTabPlainText
    deny: HomeTabPlainText
  }
}
export type HomeTabBlock =
  | { type: 'header'; text: HomeTabPlainText }
  | { type: 'section'; text: HomeTabMrkdwnText; accessory?: HomeTabButton }
  | { type: 'context'; elements: HomeTabMrkdwnText[] }
  | { type: 'divider' }
  | {
      type: 'input'
      dispatch_action: true
      element: {
        type: 'plain_text_input'
        action_id: string
        placeholder: HomeTabPlainText
        max_length: number
        dispatch_action_config: { trigger_actions_on: ['on_enter_pressed'] }
      }
      label: HomeTabPlainText
    }

/** A row's status as its button: pressing it confirms then acts (`actionable` and a status that acts), or else opens `url`. */
export function homeStatusAccessory(status: HomeStatus, sessionId: string, url: string, actionable = true): HomeTabButton {
  const style = homeStatusTone(status)
  const action = actionable ? homeStatusAction(status) : undefined
  return {
    type: 'button',
    action_id: `${HOME_STATUS_ACTION_PREFIX}${sessionId}`,
    text: { type: 'plain_text', text: homeStatusLabel(status), emoji: true },
    ...(style ? { style } : {}),
    ...(action
      ? {
          value: status,
          confirm: {
            title: { type: 'plain_text', text: action.title },
            text: { type: 'plain_text', text: action.text },
            confirm: { type: 'plain_text', text: action.confirm },
            deny: { type: 'plain_text', text: 'Cancel' },
          },
        }
      : url ? { url } : {}),
  }
}

/** Plain text as mrkdwn: Slack's three entities escaped, and the marks that would open bold, strike or code dropped. */
const esc = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/[*~`]/g, '')
const link = (url: string, text: string): string => url ? `<${url}|${esc(text)}>` : esc(text)

const HEADER_MAX = 150  // a header's text, Slack's limit
const SECTION_TEXT_MAX = 3000
const NAME_MAX = 100
const CONTEXT_TEXT_MAX = 2900  // the text of one context element, under Slack's 3000

/** A row's line. A name is cut before it is escaped (so no entity, link or emoji is cut through): 100 characters each, which stays under SECTION_TEXT_MAX. */
function rowText(s: BoardSession): string {
  const parent = s.parent ? ` ← ${link(s.parent.url, firstChars(s.parent.name, NAME_MAX))}` : ''
  return `${s.emoji} *${link(s.url, firstChars(s.name, NAME_MAX))}*${parent} — ${esc(s.description)} · _${s.age}_`
}

const url = (u: string): string => u.replace(/&/g, '&amp;').replace(/\|/g, '%7C')

/** A builder as a chip: its emoji and name linking to its thread, a ❗ after it when it holds a need open. A name no live session answers to is plain text. */
const chipText = (c: BoardChip): string => `${c.emoji ? `${c.emoji} ` : ''}${c.url ? `<${url(c.url)}|${esc(c.name)}>` : esc(c.name)}${c.holderWords ? ` · ${esc(c.holderWords)}` : ''}${c.trouble ? ` (${esc(c.trouble)})` : ''}${c.needs ? ' ❗' : ''}`
/** What a builder holds open for the operator, one line each under the item (or the line of other builders) that draws it. */
const needLines = (c: BoardChip): string[] => (c.lines ?? []).map(t => `   ↳ ${esc(c.name)}: ${esc(t)}`)

/** A move as the line shows it: escaped text, linked to its `move_url` when the item has one. */
const moveText = (move: string, moveUrl?: string, mark?: string): string => moveUrl ? `<${url(moveUrl)}|${esc(move)}>${mark ? ` ${mark}` : ''}` : esc(move)

/** An item on one line: "• KEY Name · the move · ⚠ 2d · PR #12 ✓ · 🐸 frog", then under it what its builder holds open. */
function itemLine(i: BoardItem, kind: OverviewGroup['kind']): string {
  const key = i.url ? `<${url(i.url)}|${esc(i.key)}>` : `*${esc(i.key)}*`
  const parts = [...(i.derived ? [] : [`${key}${i.name ? ` ${esc(i.name)}` : ''}${i.label ? ` \`${i.label.replaceAll('`', "'")}\`` : ''}`]), ...(kind === 'others' && typeof i.holder === 'object' ? [`*${esc(i.holder.external)}*`] : []), moveText(i.move, i.moveUrl, i.moveMark),
    ...(i.wait ? [i.wait] : []), ...(i.chip ? [chipText(i.chip)] : []), ...(i.links ?? []).map(l => `<${url(l.url)}|${esc(l.label)}>${l.mark ? ` ${l.mark}` : ''}`)]
  return [`• ${parts.join(' · ')}`, ...(i.chip ? needLines(i.chip) : [])].join('\n')
}

/** A group's title over its items, then how many are listed in the top On you. */
function groupLines(g: OverviewGroup): string[] {
  const items = g.items.map(i => itemLine(i, g.kind))
  return [`*${g.title}*`, ...(items.length ? items : g.empty ? [`_${g.empty}_`] : []), ...(g.above ? [`_+${g.above} listed above_`] : [])]
}

/** An overview as lines: the headline, the lead, then each group's title over its items, then what was cut. */
function overviewLines(o: BoardOverview, hidden: number): string[] {
  return [
    ...(o.headline ? [`*${esc(o.headline)}*`] : []),
    ...(o.lead ? [esc(o.lead)] : []),
    ...o.groups.flatMap(groupLines),
    ...(hidden ? [`_+${hidden} more_`] : []),
    ...(o.others ? [`+${o.others.length} other builder${o.others.length === 1 ? '' : 's'}: ${o.others.map(chipText).join(' · ')}`, ...o.others.flatMap(needLines)] : []),
  ]
}

/**
 * A row's progress: what it is on (escaped, then the PRs it names linked), then its overview, one line of CI marks, then the
 * flag when its progress is stale, which stays last. Lines are dropped to fit one context element, the fixed lines first kept: the overview takes what they leave, its items cut from the end.
 */
function progressLines(p: BoardProgress): string[] {
  const linked = (text: string) => prMentions(esc(text), p.prs).map(r => r.url ? `<${r.url}|${r.text}>` : r.text).join('')
  // What the session itself is on, one item line, with the PRs it names linked.
  const selfLines = (limit: number) => {
    const s = p.self
    if (!s) return []
    const move = cutAtWord(s.move, limit)
    return [`• ${s.declared ? `${esc(holderWords(s.holder))} · ` : ''}${s.moveUrl ? moveText(move, s.moveUrl) : linked(move)}`]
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
  const fitted = p.overview ? fitOverview(p.overview, (o, hidden, sl) => size([...selfLines(sl), ...overviewLines(o, hidden), ...restOf(o, sl)]) <= CONTEXT_TEXT_MAX) : undefined
  const sl = fitted?.selfLimit ?? Infinity
  return [...selfLines(sl), ...(fitted ? overviewLines(fitted.overview, fitted.hidden) : []), ...restOf(fitted?.overview, sl), ...stale]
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

const onYouLine = (n: BoardNeed): string => `• ${n.key ? `${n.url ? `<${url(n.url)}|${esc(n.key)}>` : esc(n.key)}${n.name ? ` ${esc(n.name)}` : ''}${n.label ? ` \`${n.label.replaceAll('`', "'")}\`` : ''} · ${moveText(n.text, n.moveUrl)}` : moveText(n.text, n.moveUrl)}${n.wait ? ` · ${n.wait}` : ''}${n.chip ? ` · ${chipText(n.chip)}` : ''}`
/** One line per need, a session's run under its name once. */
const onYouBody = (needs: BoardNeed[], more: number, older: number): string[] => [...runsOf(needs).flatMap(r => [...(r.session ? [`*${link(r.session.url, r.session.name)}*`] : []), ...r.needs.map(onYouLine)]), ...(more ? [`_+${more} more_`] : []), ...(older ? [`_+${older} older_`] : [])]

/** Whether the On you section has room for the On you with these `needs` listed, `more` counted past them and `older` folded (its head line is the longest, 'nothing on you'). */
export const onYouFits: OnYouFits = (needs, more, older) => ['*🫵 nothing on you*', ...onYouBody(needs, more, older)].join('\n').length <= SECTION_TEXT_MAX

/** The On you as one section's text: how many, then one line per thing waiting, oldest first, then the counts of the rest. */
function onYouText(o: BoardOnYou): string {
  const total = o.needs.length + o.more + o.older
  return [`*🫵 ${total ? `${total} on you` : 'nothing on you'}*`, ...onYouBody(o.needs, o.more, o.older)].join('\n')
}

export function slackHomeBlocks(board: HomeBoard): HomeTabBlock[] {
  const count = board.sessions.length + board.more + board.longIdle.length
  // No On you section when the board's own row draws it all.
  const blocks: HomeTabBlock[] = board.onYou ? [{ type: 'section', text: { type: 'mrkdwn', text: onYouText(board.onYou) } }, { type: 'divider' }] : []
  // The heading counts the rows on a board of every session (a scoped board's title names its session, and says no count), and is left out when there is nothing under it.
  if (board.sessions.length || board.more) blocks.push({ type: 'header', text: { type: 'plain_text', text: firstChars(board.sessions.length && !board.scoped ? `${board.title} (${board.sessions.length})` : board.title, HEADER_MAX) } })

  if (count === 0) {
    blocks.push({ type: 'section', text: { type: 'mrkdwn', text: '_No sessions running._' } })
  } else {
    board.sessions.forEach((s, i) => {
      // The own row with an overview has no header section; a status nothing else on it says keeps a section for its button.
      if (!ownOverview(s) || ownStatusShown(s)) blocks.push({
        type: 'section',
        text: { type: 'mrkdwn', text: ownOverview(s) ? `*${homeStatusName(s.status.state)}*` : rowText(s) },
        accessory: homeStatusAccessory(s.status.state, s.sessionId, s.status.url, s.status.actionable),
      })
      // Progress replaces the links section; only its watched PRs' CI marks stay, on one line.
      const lines = s.progress ? progressLines(s.progress) : s.links.map(slackLinkLine)
      if (lines.length > 0) blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: lines.join('\n') }] })
      if (i < board.sessions.length - 1) blocks.push({ type: 'divider' })
    })
    if (board.longIdle.length) {
      if (board.sessions.length) blocks.push({ type: 'divider' })
      blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: longIdleLine(board.longIdle) }] })
    }
    if (board.more) blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: `_+${board.more} more not shown_` }] })
  }

  if (board.recent.length > 0) {
    blocks.push({ type: 'divider' })
    blocks.push({ type: 'header', text: { type: 'plain_text', text: `Recent (${board.recent.length})` } })
    for (const r of board.recent) {
      const duration = r.duration ? ` · _${r.duration}_` : ''
      blocks.push({ type: 'section', text: { type: 'mrkdwn', text: `${link(r.url, r.name)} — ${esc(r.description)}${duration}` } })
    }
  }

  blocks.push({ type: 'divider' })
  blocks.push({ type: 'section', text: { type: 'mrkdwn', text: ' ' } })
  blocks.push({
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
  })
  blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: `<!date^${Math.floor(board.at / 1000)}^Updated {time}|Updated just now>` }] })
  return blocks
}
