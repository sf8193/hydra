/**
 * The classic Slack Home tab's data: which sessions it lists, each one's status and row, the finished ones under
 * Recent. A frozen copy of the old app/dashboard.ts row-reading, deliberately not shared with it: the tab must keep
 * its look while the Home board other surfaces draw changes. Read-only: it publishes nothing (app/dashboard.ts does).
 */

import { registry, threadRegistry, type SessionInfo, type SessionProgress } from '../sessions/registry.js'
import { emojiOf, sessionUrl } from '../sessions/anchor-state.js'
import { transport } from '../sessions/bridge-transport.js'
import { formatDuration } from '../infra/util.js'
import { getWatchesBySession, type WatchEntry } from '../connectors/github/pr-watch.js'
import { sessionLiveAsync } from '../sessions/session-activity.js'
import { homeRecoverable } from '../infra/home-status.js'
import { confirmedStuckState, homeActionable } from './pane-probe.js'
import type { BlockingState } from '../engines/engine-adapter.js'
import { occupancy } from '../sessions/session-reachability.js'
import { daemonPastOrphanGrace, occupied } from '../sessions/occupancy.js'
import { firstChars } from '../shared/text.js'
import { classicLinks } from './home-classic-links.js'
import { classicStatus, type ClassicBoard, type ClassicSession, type ClassicStatus } from '../shared/home-board-classic.js'
import { nowMs } from '../shared/clock.js'

/** The tab's rows. Each session is up to 3 blocks and Slack caps a view at 100: 25 sessions (75), 5 recent (10), the fixed blocks (~10). */
export const CLASSIC_MAX_SESSIONS = 25
const MAX_RECENT = 5
const PROGRESS_LINE_MAX = 140
const CI_WATCHES_MAX = 10

type Row = {
  name: string
  sessionId: string
  emoji: string
  desc: string
  age: string
  status: ClassicStatus
  actionable: boolean
  url: string
  watches: WatchEntry[]
  contextLinks: string[]
  artifacts: string[]
  parent?: { name: string; url: string }
  oauthUrl: string | null
  progress?: SessionProgress
  now: number
}

type Probe = (s: SessionInfo) => Promise<{ status: ClassicStatus; actionable: boolean; oauthUrl: string | null }>

function buttonTarget(status: ClassicStatus, stuck: BlockingState | null, sessionType: string, daemonWarm: boolean): { actionable: boolean; oauthUrl: string | null } {
  return {
    actionable: status === 'disconnected' ? homeRecoverable(sessionType, stuck, daemonWarm) : !stuck || homeActionable(stuck),
    oauthUrl: status === 'login_required' ? stuck?.oauthUrl ?? null : null,
  }
}

const sessionStatus: Probe = async s => {
  const { live, working } = await sessionLiveAsync(s)
  const stuck = confirmedStuckState(s.tmuxName)
  const status = classicStatus({
    connected: transport.has(s.sessionId),
    live,
    working,
    stuck: stuck?.kind ?? null,
    lastReplyAt: s.lastReplyAt,
    lastUserMessageAt: s.lastUserMessageAt,
  })
  return { status, ...buttonTarget(status, stuck, s.sessionType, daemonPastOrphanGrace()) }
}

/** The live sessions, newest first. */
const liveSessions = (): SessionInfo[] =>
  [...registry.values()].sort((a, b) => b.lastActive - a.lastActive).filter(s => occupied(occupancy(s)))

async function rowsOf(live: SessionInfo[], limit: number, probe: Probe): Promise<{ rows: Row[]; more: number }> {
  const now = nowMs()
  const shown = live.slice(0, limit)
  const statuses = await Promise.all(shown.map(probe))
  const rows = shown.map((s, i): Row => {
    const rawDesc = s.description || s.topic || s.tmuxName
    const parentInfo = s.parentId ? registry.get(s.parentId) : undefined
    return {
      name: s.tmuxName,
      sessionId: s.sessionId,
      emoji: emojiOf(s),
      desc: rawDesc.length > 80 ? rawDesc.slice(0, 77) + '...' : rawDesc,
      age: formatDuration(now - s.createdAt),
      ...statuses[i]!,
      url: sessionUrl(s),
      watches: getWatchesBySession(s.sessionId),
      contextLinks: s.contextLinks ?? [],
      artifacts: s.artifacts ?? [],
      progress: s.progress,
      now,
      parent: parentInfo ? { name: parentInfo.tmuxName, url: sessionUrl(parentInfo) } : undefined,
    }
  })
  return { rows, more: live.length - shown.length }
}

function recentCompleted(): ClassicBoard['recent'] {
  const now = nowMs()
  return [...threadRegistry.values()]
    .filter(t => t.sessionHistory.some(h => h.endedAt != null))
    .sort((a, b) => b.lastActive - a.lastActive)
    .slice(0, MAX_RECENT)
    .map(t => {
      const last = t.sessionHistory[t.sessionHistory.length - 1]
      const duration = last?.endedAt && last?.startedAt
        ? formatDuration(last.endedAt - last.startedAt)
        : last?.endedAt ? formatDuration(now - t.createdAt) : '?'
      return {
        name: last?.tmuxName ?? t.topic?.split('\n')[0].slice(0, 20) ?? '?',
        description: (t.description || t.topic || '').slice(0, 60),
        duration,
        model: last?.model?.replace(/^claude-/, '').replace(/\[1m\]$/, '') || '',
        url: t.threadUrl ?? '',
      }
    })
}

const clip = (t: string) => Array.from(t).length > PROGRESS_LINE_MAX ? firstChars(t, PROGRESS_LINE_MAX - 1) + '…' : t

function classicSession(r: Row): ClassicSession {
  const p = r.progress
  return {
    sessionId: r.sessionId,
    name: r.name,
    emoji: r.emoji,
    url: r.url,
    ...(r.parent ? { parent: r.parent } : {}),
    description: r.desc,
    age: r.age,
    status: { state: r.status, actionable: r.actionable, url: r.oauthUrl ?? r.url },
    ...(p ? {
      progress: {
        fields: [{ label: 'In flight' as const, text: p.inFlight }, { label: 'Next' as const, text: p.next }, ...p.needsYou.map(text => ({ label: 'Needs you' as const, text }))]
          .map(f => ({ label: f.label, text: clip(f.text) })),
        prs: [...r.watches.map(w => w.prUrl), ...r.artifacts],
        ci: r.watches.slice(0, CI_WATCHES_MAX).map(w => ({ url: w.prUrl, number: w.prNumber, check: w.lastCheckStatus })),
        age: r.now - p.at < 60_000 ? 'just now' : `${formatDuration(r.now - p.at)} ago`,
      },
    } : {}),
    links: classicLinks({ watches: r.watches, artifacts: r.artifacts, contextLinks: r.contextLinks }),
  }
}

function buildBoard(rows: Row[], more: number, recent: ClassicBoard['recent'], at = nowMs()): ClassicBoard {
  return { title: 'Active Sessions', sessions: rows.map(classicSession), more, recent, at }
}

const statusKey = (rows: Row[]) => rows.map(r => `${r.sessionId}=${r.status}:${r.actionable}:${r.oauthUrl ?? ''}`).sort().join('|')

/** The tab's board now, and `key`: its sessions' statuses, which a caller compares to skip a publish when none changed. */
export async function classicTab(): Promise<{ board: ClassicBoard; key: string }> {
  const { rows, more } = await rowsOf(liveSessions(), CLASSIC_MAX_SESSIONS, sessionStatus)
  return { board: buildBoard(rows, more, recentCompleted()), key: statusKey(rows) }
}

export const __test = process.env.NODE_ENV === 'test' ? { buildBoard, buttonTarget, rowsOf, recentCompleted, statusKey } : undefined
