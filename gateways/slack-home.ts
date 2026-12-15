/**
 * The Home board (shared/home-board.ts) as Slack's App Home tab: Block Kit, the board's plain text escaped here and nowhere else.
 */

import { ciMark, LONG_IDLE_TITLE, prMentions, PROGRESS_ICON, type BoardLink, type BoardProgress, type BoardSession, type HomeBoard, type HomeStatus } from '../shared/home-board.js'
import { homeStatusAction, homeStatusLabel, homeStatusTone } from '../infra/home-status.js'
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

const CONTEXT_TEXT_MAX = 2900  // the text of one context element, under Slack's 3000

function rowText(s: BoardSession): string {
  const parent = s.parent ? ` ← ${link(s.parent.url, s.parent.name)}` : ''
  return `${s.emoji} *${link(s.url, s.name)}*${parent} — ${esc(s.description)} · _${s.age}_`
}

/** A row's progress: one bullet per field (escaped, then the PRs it names linked), one line of CI marks, then its age, which stays last when lines are dropped to fit. */
function progressLines(p: BoardProgress): string[] {
  const ci = p.ci.map(c => `${ciMark(c.check)} <${c.url}|#${c.number}>`.trim()).join(' · ')
  const linked = (text: string) => prMentions(esc(text), p.prs).map(r => r.url ? `<${r.url}|${r.text}>` : r.text).join('')
  const lines = [...p.fields.map(f => `• ${PROGRESS_ICON[f.label]} *${f.label}:* ${linked(f.text)}`), ...(ci ? [ci] : [])]
  const age = `_updated ${p.age}_`
  while (lines.length && [...lines, age].join('\n').length > CONTEXT_TEXT_MAX) lines.pop()
  return [...lines, age]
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

export function slackHomeBlocks(board: HomeBoard): HomeTabBlock[] {
  const count = board.sessions.length + board.more + board.longIdle.length
  const blocks: HomeTabBlock[] = [{ type: 'header', text: { type: 'plain_text', text: `${board.title} (${count})` } }]

  if (count === 0) {
    blocks.push({ type: 'section', text: { type: 'mrkdwn', text: '_No sessions running._' } })
  } else {
    board.sessions.forEach((s, i) => {
      blocks.push({
        type: 'section',
        text: { type: 'mrkdwn', text: rowText(s) },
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
