/**
 * The classic Home board (shared/home-board-classic.ts) as Slack's App Home tab: Block Kit, the board's plain text escaped here and nowhere else.
 */

import { ciMark, classicStatusAction, classicStatusLabel, classicStatusTone, prMentions, PROGRESS_ICON, type ClassicBoard, type ClassicLink, type ClassicProgress, type ClassicSession, type ClassicSpecialist, type ClassicStatus } from '../shared/home-board-classic.js'
import { esc, link, statusButton, type HomeTabBlock, type HomeTabButton } from './slack-blocks.js'

/** A row's status as its button: pressing it confirms then acts (`actionable` and a status that acts), or else opens `url`. */
export function classicStatusAccessory(status: ClassicStatus, sessionId: string, url: string, actionable = true): HomeTabButton {
  return statusButton({ status, label: classicStatusLabel(status), tone: classicStatusTone(status), action: actionable ? classicStatusAction(status) : undefined }, sessionId, url)
}


const PROGRESS_TEXT_MAX = 2900  // the joined progress text, under Slack's 3000 for one text

function rowText(s: ClassicSession): string {
  const parent = s.parent ? ` ← ${link(s.parent.url, s.parent.name)}` : ''
  return `${s.emoji} *${link(s.url, s.name)}*${parent} — ${esc(s.description)} · _${s.age}_`
}

/** One field of a row's progress: escaped, then the PRs it names linked. */
function fieldLine(f: ClassicProgress['fields'][number], prs: string[]): string {
  const text = prMentions(esc(f.text), prs).map(r => r.url ? `<${r.url}|${r.text}>` : r.text).join('')
  return `• ${PROGRESS_ICON[f.label]} *${f.label}:* ${text}`
}

/** A row's progress: one bullet per field, one line of CI marks, then its age, which stays last when lines are dropped to fit. */
function progressLines(p: ClassicProgress): string[] {
  const ci = p.ci.map(c => `${ciMark(c.check)} <${c.url}|#${c.number}>`.trim()).join(' · ')
  const lines = [...p.fields.map(f => fieldLine(f, p.prs)), ...(ci ? [ci] : [])]
  const age = `_updated ${p.age}_`
  while (lines.length && [...lines, age].join('\n').length > PROGRESS_TEXT_MAX) lines.pop()
  return [...lines, age]
}

/** One of a row's links as its context line. */
export function classicLinkLine(l: ClassicLink): string {
  switch (l.kind) {
    case 'watch': return `• ${link(l.url, l.label)} ${ciMark(l.check)}`
    case 'artifact': return `• 📎 ${link(l.url, l.label)}`
    case 'context': return `• 🔗 ${link(l.url, l.label)}`
    case 'channel': return `• 🔗 <#${l.channelId}|${esc(l.name)}>`
  }
}

/** A time as Slack words it for its reader: "Today at 9:00 AM", "Yesterday at …", linked when `url` is given. */
const when = (at: number, url = ''): string => `<!date^${Math.floor(at / 1000)}^{date_short_pretty} at {time}${url && `^${url}`}|${new Date(at).toISOString().slice(0, 16).replace('T', ' ')} UTC>`

const asksOf = (s: ClassicSession): string[] =>
  s.progress ? s.progress.fields.filter(f => f.label === 'Needs you').map(f => fieldLine(f, s.progress!.prs)) : []

/** A specialist's row: its first line, then what `s` asks of the operator, asks dropped from the end to fit. */
function withAsks(first: string, s: ClassicSession): string {
  const lines = [first, ...asksOf(s)]
  while (lines.length > 1 && lines.join('\n').length > PROGRESS_TEXT_MAX) lines.pop()
  return lines.join('\n')
}

const sessionButton = (s: ClassicSession): HomeTabButton => classicStatusAccessory(s.status.state, s.sessionId, s.status.url, s.status.actionable)

function specialistBlocks(s: ClassicSpecialist): HomeTabBlock[] {
  const only = s.sessions.length === 1 ? s.sessions[0] : undefined
  const last = s.last && `last ${s.last.kind === 'run' ? 'run' : 'active'}: ${when(s.last.at, s.last.url)}`
  const facts = [
    s.next === 'paused' ? 'schedule paused' : s.next !== undefined ? `next run: ${when(s.next)}` : '',
    last ?? 'no run on record',
    s.more ? `+${s.more} more running` : '',
  ].filter(Boolean)
  const line = `${s.emoji} *${link(only?.url ?? '', s.name)}* · ${facts.join(' · ')}`
  if (only) return [{ type: 'section', text: { type: 'mrkdwn', text: withAsks(line, only) }, accessory: sessionButton(only) }]
  return [
    { type: 'section', text: { type: 'mrkdwn', text: line } },
    ...s.sessions.map((c): HomeTabBlock => ({ type: 'section', text: { type: 'mrkdwn', text: withAsks(`↳ ${rowText(c)}`, c) }, accessory: sessionButton(c) })),
  ]
}

export function slackClassicHomeBlocks(board: ClassicBoard): HomeTabBlock[] {
  const count = board.sessions.length + board.more
  const blocks: HomeTabBlock[] = [{ type: 'header', text: { type: 'plain_text', text: `${board.title} (${count})` } }]

  if (count === 0) {
    blocks.push({ type: 'section', text: { type: 'mrkdwn', text: board.specialists.some(s => s.sessions.length > 0) ? '_No other sessions running._' : '_No sessions running._' } })
  } else {
    board.sessions.forEach((s, i) => {
      blocks.push({
        type: 'section',
        text: { type: 'mrkdwn', text: rowText(s) },
        accessory: sessionButton(s),
      })
      // Progress replaces the links section; only its watched PRs' CI marks stay, on one line.
      const lines = s.progress ? progressLines(s.progress) : s.links.map(classicLinkLine)
      if (lines.length > 0) blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: lines.join('\n') }] })
      if (i < board.sessions.length - 1) blocks.push({ type: 'divider' })
    })
    if (board.more) blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: `_+${board.more} more not shown_` }] })
  }

  if (board.specialists.length > 0) {
    blocks.push({ type: 'divider' })
    blocks.push({ type: 'header', text: { type: 'plain_text', text: `Specialists (${board.specialists.length + board.moreSpecialists})` } })
    blocks.push(...board.specialists.flatMap(specialistBlocks))
    if (board.moreSpecialists) blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: `_+${board.moreSpecialists} more not shown_` }] })
  }

  if (board.recent.length > 0) {
    blocks.push({ type: 'divider' })
    blocks.push({ type: 'header', text: { type: 'plain_text', text: `Recent (${board.recent.length})` } })
    for (const r of board.recent) {
      const model = r.model ? ` · \`${r.model}\`` : ''
      blocks.push({ type: 'section', text: { type: 'mrkdwn', text: `${link(r.url, r.name)} — ${esc(r.description)} · _${r.duration}_${model}` } })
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
