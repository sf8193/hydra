/**
 * The classic Slack Home tab's data: which sessions it lists, each one's status and row, the finished ones under
 * Recent. A frozen copy of the old app/dashboard.ts row-reading, deliberately not shared with it: the tab must keep
 * its look while the Home board other surfaces draw changes. Read-only: it publishes nothing (app/dashboard.ts does).
 */

import { registry, type SessionInfo, type SessionProgress, type ThreadMetadata } from '../sessions/registry.js'
import { emojiOf, sessionUrl } from '../sessions/anchor-state.js'
import { transport } from '../sessions/bridge-transport.js'
import { formatDuration } from '../infra/util.js'
import { getWatchesBySession, type WatchEntry } from '../connectors/github/pr-watch.js'
import { sessionLiveAsync } from '../sessions/session-activity.js'
import { withOneReadPerEngine } from '../sessions/engine-instances.js'
import { homeRecoverable } from '../infra/home-status.js'
import { confirmedStuckState, homeActionable } from './pane-probe.js'
import { boardNow, heldLive, saidOf, speaksItems } from './thread-board.js'
import { itemsListed, lendersOf } from './turn.js'
import type { BlockingState } from '../engines/engine-adapter.js'
import { occupancy } from '../sessions/session-reachability.js'
import { daemonPastOrphanGrace, occupied } from '../sessions/occupancy.js'
import { firstChars } from '../shared/text.js'
import { classicLinks } from './home-classic-links.js'
import { homeSpecialistOf, specialistFacts, threadsBySpecialist } from './home-classic-specialists.js'
import { classicSpecialistBlocks, classicStatus, classicStatusTone, type ClassicBoard, type ClassicSession, type ClassicSpecialist, type ClassicStatus } from '../shared/home-board-classic.js'
import { nowMs } from '../shared/clock.js'

/** The tab's rows. Each session is up to 3 blocks and Slack caps a view at 100: 25 sessions (75), 5 recent (10), the fixed blocks (~10). */
export const CLASSIC_MAX_SESSIONS = 25
const MAX_RECENT = 5
/** What Slack's 100 leave for sessions and specialists, past the fixed blocks, Recent, the "more" lines and the Specialists heading. */
const SHARED_BLOCKS = 85
const MAX_SPECIALIST_BLOCKS = 40
const MAX_SPECIALIST_SESSIONS = 5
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
  /** What its items ask of the operator, when it speaks by items. */
  asks?: string[]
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
  const statuses = await Promise.all(withOneReadPerEngine(() => shown.map(probe)))
  const items = boardNow(), lenders = lendersOf([...registry.values()].filter(heldLive()), [], now)
  const rows = shown.map((s, i): Row => {
    const rawDesc = s.description || s.topic || s.tmuxName, said = speaksItems(s) ? saidOf(s, items) : undefined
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
      ...(said ? { progress: said, asks: itemsListed(s, lenders, new Map(), items).items?.filter(i => i.holder === 'you').map(i => i.move) ?? [] } : { progress: s.progress }),
      now,
      parent: parentInfo ? { name: parentInfo.tmuxName, url: sessionUrl(parentInfo) } : undefined,
    }
  })
  return { rows, more: live.length - shown.length }
}

function recentCompleted(threads: ThreadMetadata[]): ClassicBoard['recent'] {
  const now = nowMs()
  return threads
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
        fields: [{ label: 'In flight' as const, text: p.inFlight }, { label: 'Next' as const, text: p.next }, ...[...r.asks ?? [], ...p.needsYou].map(text => ({ label: 'Needs you' as const, text }))]
          .filter(f => f.text || r.asks === undefined).map(f => ({ label: f.label, text: clip(f.text) })),
        prs: [...r.watches.map(w => w.prUrl), ...r.artifacts],
        ci: r.watches.slice(0, CI_WATCHES_MAX).map(w => ({ url: w.prUrl, number: w.prNumber, check: w.lastCheckStatus })),
        age: r.now - p.at < 60_000 ? 'just now' : `${formatDuration(r.now - p.at)} ago`,
      },
    } : {}),
    links: classicLinks({ watches: r.watches, artifacts: r.artifacts, contextLinks: r.contextLinks }),
  }
}

const NO_URGENCY = 3
/** How much a session wants the operator: in trouble, asking for something, their turn, neither. */
const urgency = (s: ClassicSession): number => {
  const tone = classicStatusTone(s.status.state)
  return tone === 'danger' ? 0 : s.progress?.fields.some(f => f.label === 'Needs you') ? 1 : tone === 'primary' ? 2 : NO_URGENCY
}

function withSessions(facts: ReturnType<typeof specialistFacts>, rows: Map<string | undefined, Row[]>): ClassicSpecialist[] {
  return facts.map(f => {
    const own = (rows.get(f.name) ?? []).map(classicSession).sort((a, b) => urgency(a) - urgency(b))
    return { ...f, sessions: own.slice(0, MAX_SPECIALIST_SESSIONS), more: Math.max(0, own.length - MAX_SPECIALIST_SESSIONS) }
  })
}

/** The specialists that fit, in their own order, and the sessions that fit beside them. When some must go, those that want the operator stay, then those with a session. */
function fitSpecialists(all: ClassicSpecialist[]): { shown: ClassicSpecialist[]; sessionLimit: number } {
  const kept = new Set<ClassicSpecialist>()
  let used = 0
  const most = (s: ClassicSpecialist) => Math.min(...s.sessions.map(urgency), NO_URGENCY + 1)
  for (const s of all.toSorted((a, b) => most(a) - most(b))) {
    const blocks = classicSpecialistBlocks(s)
    if (used + blocks > MAX_SPECIALIST_BLOCKS) continue
    kept.add(s)
    used += blocks
  }
  return { shown: all.filter(s => kept.has(s)), sessionLimit: Math.min(CLASSIC_MAX_SESSIONS, Math.floor((SHARED_BLOCKS - used) / 3)) }
}

function buildBoard(rows: Row[], more: number, recent: ClassicBoard['recent'], at = nowMs(), specialists: ClassicSpecialist[] = [], moreSpecialists = 0): ClassicBoard {
  return { title: 'Active Sessions', sessions: rows.map(classicSession), more, recent, specialists, moreSpecialists, at }
}

const statusKey = (rows: Row[]) => rows.map(r => `${r.sessionId}=${r.status}:${r.actionable}:${r.oauthUrl ?? ''}`).sort().join('|')

/** The tab's board now, and `key`: its sessions' statuses and each specialist's name, emoji, next run, and last thread and kind, which a caller compares to skip a publish when none changed. When a shared specialist was last active is not in it: every message moves that. */
export async function classicTab(): Promise<{ board: ClassicBoard; key: string }> {
  const live = liveSessions()
  const threads = threadsBySpecialist()
  const facts = specialistFacts(threads, nowMs())
  const specialistById = new Map(live.map(s => [s.sessionId, homeSpecialistOf(s)]))
  const { rows: theirRows } = await rowsOf(live.filter(s => specialistById.get(s.sessionId)), live.length, sessionStatus)
  const specialists = withSessions(facts, Map.groupBy(theirRows, r => specialistById.get(r.sessionId)))
  const { shown, sessionLimit } = fitSpecialists(specialists)
  const { rows, more } = await rowsOf(live.filter(s => !specialistById.get(s.sessionId)), sessionLimit, sessionStatus)
  return {
    board: buildBoard(rows, more, recentCompleted(threads.get(undefined) ?? []), nowMs(), shown, specialists.length - shown.length),
    key: [statusKey([...rows, ...theirRows]), ...facts.map(f => `${f.name}=${f.emoji}:${f.next}:${f.last?.kind}:${f.last?.url ?? ''}`)].join('|'),
  }
}

export const __test = process.env.NODE_ENV === 'test' ? { buildBoard, buttonTarget, rowsOf, recentCompleted, statusKey, withSessions, fitSpecialists } : undefined
