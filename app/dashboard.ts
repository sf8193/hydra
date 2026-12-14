/**
 * Dashboard — the Home board: auto-updating in Slack's App Home tab, and on demand where a gateway offers it (Discord's `/home`).
 */

import { gateway, PLATFORM } from '../infra/config.js'
import type { HomeTabBlock } from '../gateways/gateway.js'
import { registry, threadRegistry, type SessionInfo, type SessionProgress } from '../sessions/registry.js'
import { emojiOf, sessionUrl } from '../sessions/anchor-state.js'
import { transport } from '../sessions/bridge-transport.js'
import { formatDuration } from '../infra/util.js'
import { operatorIds } from '../sessions/access.js'
import { getWatchesBySession, type WatchEntry } from '../connectors/github/pr-watch.js'
import { assembleContextLines, checkStatusEmoji } from '../infra/artifacts.js'
import { sessionLiveAsync } from '../sessions/session-activity.js'
import { homeRecoverable, homeStatus, homeStatusAccessory, type HomeStatus } from '../infra/home-status.js'
import { confirmedStuckState, homeActionable } from './pane-probe.js'
import type { BlockingState } from '../engines/engine-adapter.js'
import { occupancy } from '../sessions/session-reachability.js'
import { daemonPastOrphanGrace, occupied } from '../sessions/occupancy.js'
import { timed } from '../shared/loop-watch.js'
import { firstChars, linkPrs, progressAge, progressFields } from './progress.js'
import { homeScope } from './home-scope.js'
const DEBOUNCE_MS = 2000
const PERIODIC_REFRESH_MS = 5 * 60 * 1000
const STATUS_CHECK_MS = 20_000
// Each session = up to 3 blocks (section + context + divider). Slack caps views at 100.
// Fixed blocks: header, dividers, spacer, input, timestamp, recent header = ~10.
// Active: up to 25 sessions × 3 blocks = 75. Recent: up to 5 × 2 = 10. Total ≤ 100.
const MAX_SESSION_BLOCKS = 25
const MAX_RECENT_BLOCKS = 5
let debounceTimer: ReturnType<typeof setTimeout> | null = null

type SessionRow = {
  name: string
  sessionId: string
  emoji: string
  desc: string
  age: string
  status: HomeStatus | null
  actionable: boolean
  url: string
  watches: WatchEntry[]
  contextLinks: string[]
  artifacts: string[]
  sessionType: string
  parent?: { name: string; url: string }
  oauthUrl: string | null
  progress?: SessionProgress
  now: number
}

async function sessionStatus(s: SessionInfo): Promise<{ status: HomeStatus; actionable: boolean; oauthUrl: string | null }> {
  const { live, working } = await sessionLiveAsync(s)
  const stuck = confirmedStuckState(s.tmuxName)
  const status = homeStatus({
    connected: transport.has(s.sessionId),
    live,
    working,
    stuck: stuck?.kind ?? null,
    lastReplyAt: s.lastReplyAt,
    lastUserMessageAt: s.lastUserMessageAt,
  })
  return { status, ...buttonTarget(status, stuck, s.sessionType, daemonPastOrphanGrace()) }
}

function buttonTarget(status: HomeStatus, stuck: BlockingState | null, sessionType: string, daemonWarm: boolean): { actionable: boolean; oauthUrl: string | null } {
  return {
    actionable: status === 'disconnected' ? homeRecoverable(sessionType, stuck, daemonWarm) : !stuck || homeActionable(stuck),
    oauthUrl: status === 'login_required' ? stuck?.oauthUrl ?? null : null,
  }
}

/** The live sessions, newest first, `first` (when given) ahead of the rest; a status is read for the first `limit`. */
async function getActiveSessions(limit: number = MAX_SESSION_BLOCKS, include: (s: SessionInfo) => boolean = () => true, first?: string): Promise<SessionRow[]> {
  const all = [...registry.values()].filter(include)
  const now = Date.now()

  all.sort((a, b) => Number(b.sessionId === first) - Number(a.sessionId === first) || b.lastActive - a.lastActive)

  const rows: SessionRow[] = []
  const live = all.filter(s => occupied(occupancy(s)))
  const statuses = await Promise.all(live.slice(0, limit).map(sessionStatus))
  for (const [i, s] of live.entries()) {
    const rawDesc = s.description || s.topic || s.tmuxName
    const desc = rawDesc.length > 80 ? rawDesc.slice(0, 77) + '...' : rawDesc
    const url = sessionUrl(s)
    const parentInfo = s.parentId ? registry.get(s.parentId) : undefined
    rows.push({
      name: s.tmuxName,
      sessionId: s.sessionId,
      emoji: emojiOf(s),
      desc,
      age: formatDuration(now - s.createdAt),
      status: statuses[i]?.status ?? null,
      actionable: statuses[i]?.actionable ?? false,
      url,
      oauthUrl: statuses[i]?.oauthUrl ?? null,
      watches: getWatchesBySession(s.sessionId),
      contextLinks: s.contextLinks ?? [],
      artifacts: s.artifacts ?? [],
      sessionType: s.sessionType,
      progress: s.progress,
      now,
      parent: parentInfo ? { name: parentInfo.tmuxName, url: sessionUrl(parentInfo) } : undefined,
    })
  }

  return rows
}

type RecentRow = {
  name: string
  desc: string
  duration: string
  model: string
  url: string
}

function getRecentCompleted(limit: number = MAX_RECENT_BLOCKS, include: (sessionId: string) => boolean = () => true): RecentRow[] {
  const now = Date.now()
  const threads = [...threadRegistry.values()]
    .filter(t => t.sessionHistory.some(h => h.endedAt != null) && include(t.sessionHistory.at(-1)!.sessionId))
    .sort((a, b) => b.lastActive - a.lastActive)
    .slice(0, limit)

  return threads.map(t => {
    const last = t.sessionHistory[t.sessionHistory.length - 1]
    const duration = last?.endedAt && last?.startedAt
      ? formatDuration(last.endedAt - last.startedAt)
      : last?.endedAt ? formatDuration(now - t.createdAt) : '?'
    const model = last?.model?.replace(/^claude-/, '').replace(/\[1m\]$/, '') || ''
    return {
      name: last?.tmuxName ?? t.topic?.split('\n')[0].slice(0, 20) ?? '?',
      desc: (t.description || t.topic || '').slice(0, 60),
      duration,
      model,
      url: t.threadUrl ?? '',
    }
  })
}

function escapeMrkdwn(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/[*~`]/g, '')
}

function buildSessionText(s: SessionRow): string {
  const link = s.url ? `<${s.url}|${s.name}>` : s.name
  const parent = s.parent ? ` ← ${s.parent.url ? `<${s.parent.url}|${s.parent.name}>` : s.parent.name}` : ''
  return `${s.emoji} *${link}*${parent} — ${escapeMrkdwn(s.desc)} · _${s.age}_`
}

const PROGRESS_LINE_MAX = 140   // characters of a field, before escaping and links
const PROGRESS_TEXT_MAX = 2900  // the joined progress text, under Slack's 3000 for one context element
const CI_WATCHES_MAX = 10
const clip = (t: string) => Array.from(t).length > PROGRESS_LINE_MAX ? firstChars(t, PROGRESS_LINE_MAX - 1) + '…' : t
const ICON = { 'In flight': '▶️', Next: '⏭️', 'Needs you': '🙋' } as const

/**
 * A row's progress, in place of its links section: one bullet per field (clipped, then escaped, then the PRs it names linked to the session's own
 * watches and deliverables), one line with each watched PR's CI mark and number, then its age. Whole lines are dropped from the end until
 * the text fits one context element; the age line stays last.
 */
function progressContextLines(p: SessionProgress, s: SessionRow): string[] {
  const prs = [...s.watches.map(w => w.prUrl), ...s.artifacts]
  const ci = s.watches.slice(0, CI_WATCHES_MAX).map(w => `${checkStatusEmoji(w.lastCheckStatus)} <${w.prUrl}|#${w.prNumber}>`.trim()).join(' · ')
  const lines = [...progressFields(p).map(f => `• ${ICON[f.label]} *${f.label}:* ${linkPrs(escapeMrkdwn(clip(f.text)), prs)}`), ...(ci ? [ci] : [])]
  const age = `_updated ${progressAge(p, s.now)}_`
  while (lines.length && [...lines, age].join('\n').length > PROGRESS_TEXT_MAX) lines.pop()
  return [...lines, age]
}

/** `max`: the most sessions shown (Slack's view holds 25); `title`: what the board is of, ahead of its count. */
function buildHomeBlocks(sessions: SessionRow[], recent: RecentRow[] = [], opts: { max?: number; title?: string } = {}): HomeTabBlock[] {
  const max = opts.max ?? MAX_SESSION_BLOCKS
  const blocks: HomeTabBlock[] = [
    {
      type: 'header',
      text: { type: 'plain_text', text: `${opts.title ?? 'Active Sessions'} (${sessions.length})` },
    },
  ]

  if (sessions.length === 0) {
    blocks.push({
      type: 'section',
      text: { type: 'mrkdwn', text: '_No sessions running._' },
    })
  } else {
    const shown = sessions.slice(0, max)
    for (let i = 0; i < shown.length; i++) {
      const s = shown[i]
      blocks.push({
        type: 'section',
        text: { type: 'mrkdwn', text: buildSessionText(s) },
        ...(s.status ? { accessory: homeStatusAccessory(s.status, s.sessionId, s.oauthUrl ?? s.url, s.actionable) } : {}),
      })
      // Progress replaces the links section; only its watched PRs' CI marks stay, on one line.
      const contextLines = s.progress
        ? progressContextLines(s.progress, s)
        : assembleContextLines({ watches: s.watches, artifacts: s.artifacts, contextLinks: s.contextLinks })
      if (contextLines.length > 0) {
        blocks.push({
          type: 'context',
          elements: [{ type: 'mrkdwn', text: contextLines.join('\n') }],
        })
      }
      if (i < shown.length - 1) blocks.push({ type: 'divider' })
    }
    if (sessions.length > max) {
      blocks.push({
        type: 'context',
        elements: [{ type: 'mrkdwn', text: `_+${sessions.length - max} more not shown_` }],
      })
    }
  }

  if (recent.length > 0) {
    blocks.push({ type: 'divider' })
    blocks.push({
      type: 'header',
      text: { type: 'plain_text', text: `Recent (${recent.length})` },
    })
    for (const r of recent) {
      const link = r.url ? `<${r.url}|${escapeMrkdwn(r.name)}>` : escapeMrkdwn(r.name)
      const modelTag = r.model ? ` · \`${r.model}\`` : ''
      blocks.push({
        type: 'section',
        text: { type: 'mrkdwn', text: `${link} — ${escapeMrkdwn(r.desc)} · _${r.duration}_${modelTag}` },
      })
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
  blocks.push({
    type: 'context',
    elements: [{
      type: 'mrkdwn',
      text: `<!date^${Math.floor(Date.now() / 1000)}^Updated {time}|Updated just now>`,
    }],
  })

  return blocks
}

/**
 * The board on demand, asked for in `channelId`: from a session's thread, that session and every session it spawned at any depth
 * (homeScope), its own row first while it is live; anywhere else, or with `all`, every session. Every session is in it: the gateway that shows it fits it.
 */
export async function homeBlocksFor(channelId: string, all: boolean): Promise<HomeTabBlock[]> {
  const scope = all ? null : homeScope(channelId)
  if (!scope) return buildHomeBlocks(await getActiveSessions(Infinity), getRecentCompleted(), { max: Infinity })
  const sessions = await getActiveSessions(Infinity, s => scope.has(s.sessionId), registry.getByThread(channelId))
  return buildHomeBlocks(sessions, getRecentCompleted(MAX_RECENT_BLOCKS, scope.has), { max: Infinity, title: `${scope.rootName} · Active Sessions` })
}

function homeTabUser(): string | null {
  if (!gateway.publishHomeTab) return null
  return operatorIds()[0] ?? null
}

let publishedStatuses = ''
const statusKey = (rows: SessionRow[]) =>
  rows.slice(0, MAX_SESSION_BLOCKS).map(r => `${r.sessionId}=${r.status ?? ''}:${r.actionable}:${r.oauthUrl ?? ''}`).sort().join('|')

async function publish(onlyIfStatusChanged: boolean): Promise<void> {
  const userId = homeTabUser()
  if (!userId || !gateway.publishHomeTab) return
  const sessions = await getActiveSessions()
  const key = statusKey(sessions)
  if (onlyIfStatusChanged && key === publishedStatuses) return
  const blocks = buildHomeBlocks(sessions, getRecentCompleted())

  try {
    await gateway.publishHomeTab(userId, blocks)
    publishedStatuses = key
  } catch (err) {
    process.stderr.write(`dashboard: home tab publish failed for ${userId}: ${err}\n`)
  }
}

function coalesced(run: (onlyIfStatusChanged: boolean) => Promise<void>): (onlyIfStatusChanged?: boolean) => Promise<void> {
  let updating = false
  let queuedFull = false
  return async (onlyIfStatusChanged = false) => {
    if (updating) {
      if (!onlyIfStatusChanged) queuedFull = true
      return
    }
    updating = true
    let next = onlyIfStatusChanged
    for (;;) {
      queuedFull = false
      try {
        await run(next)
      } catch (err) {
        process.stderr.write(`dashboard: update failed: ${err}\n`)
      }
      if (!queuedFull) break
      next = false
    }
    updating = false
  }
}

const doUpdate = coalesced(publish)

export function refreshDashboard(): void {
  if (debounceTimer) clearTimeout(debounceTimer)
  debounceTimer = setTimeout(() => void doUpdate(), DEBOUNCE_MS)
}

export function refreshDashboardNow(): void {
  if (debounceTimer) clearTimeout(debounceTimer)
  void doUpdate()
}

/** Periodic fallback refresh — keeps the dashboard fresh even when no session changes occur. daemon.ts starts it once at boot. */
export function startDashboardTimers(): void {
  setInterval(() => timed('dashboard', () => void doUpdate()), PERIODIC_REFRESH_MS)

  setInterval(() => timed('dashboard-status', () => void doUpdate(true)), STATUS_CHECK_MS)
}

export const __test = process.env.NODE_ENV === 'test' ? { statusKey, coalesced, buttonTarget, buildHomeBlocks } : undefined
