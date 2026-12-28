// What the page's Fleet tab and "Since you left" read: the progress log, the sessions, the watched PRs, usage and the clock's jobs.
// Main keeps no progress, so it is in neither.

import { endWords } from './web-chat.js'
import { readFileSync } from 'fs'
import { listWatches, watchedBy, type WatchEntry } from '../connectors/github/pr-watch.js'
import { DEFAULT_SESSION_CHANNEL, STATE_DIR } from '../infra/config.js'
import { openLines, standingProgress, turnSeenOf } from '../infra/home-status.js'
import { readDaemonState } from '../infra/job-files.js'
import { schedulesAreSource } from '../infra/schedule-source.js'
import { currentHydraConfig } from '../infra/hydra-config.js'
import { emojiOfName } from '../sessions/anchor-state.js'
import { occupied } from '../sessions/occupancy.js'
import { occupancy } from '../sessions/session-reachability.js'
import { authorityId, registry, threadRegistry, type SessionInfo } from '../sessions/registry.js'
import { routeThreadId } from '../sessions/thread-route.js'
import { nowDate, nowMs } from '../shared/clock.js'
import { nextSlot } from '../shared/cron-local.js'
import { jobsToml, parseJobs, type Job } from '../shared/jobs.js'
import { DAY_MS, dayOf, KEEP_DAYS_DEFAULT } from '../shared/day-files.js'
import { holderNeed, linesAreNeeds } from '../shared/home-board.js'
import { isCompletePhase } from '../shared/phases.js'
import { parseProgressEntry, progressDayFile, type ProgressEntry } from '../shared/progress-log.js'
import { jobsFromSchedules } from '../shared/schedules.js'
import { oneLine } from '../shared/untrusted-text.js'
import { lanesOf, MAIN_EMOJI, type FleetResponse, type SinceResponse, type Watching } from '../shared/web-fleet.js'
import type { Seen } from '../shared/web-reader.js'
import { engineLimits } from '../sessions/engine-instances.js'
import { currentUsage } from './usage-alerts.js'

/** How far back a turn still held today is looked for. */
const CARRY_DAYS = 7
const BULLETS = 12
const COMING = 5

/** The log's lines of the UTC days from `since` to now. A day with no file had no change. */
function progressSince(since: number, now: number): ProgressEntry[] {
  const out: ProgressEntry[] = []
  for (let at = since; dayOf(at) <= dayOf(now); at += DAY_MS) {
    let text: string
    try { text = readFileSync(progressDayFile(STATE_DIR, at), 'utf8') } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') process.stderr.write(`daemon: web: progress log unread: ${err}\n`)
      continue
    }
    for (const line of text.split('\n')) { const e = parseProgressEntry(line); if (e) out.push(e) }
  }
  return out
}

const threadOf = (sessionId: string, logged: string): string => {
  const live = registry.get(sessionId)
  return (live && routeThreadId(live)) ?? logged
}

/** When the session stopped, as hydra's history has it; undefined while it runs. */
function stoppedAt(e: ProgressEntry): number | 'unknown' | undefined {
  const live = registry.get(e.session_id)
  if (live && occupied(occupancy(live))) return undefined
  return threadRegistry.get(e.thread_id)?.sessionHistory.find(h => h.sessionId === e.session_id)?.endedAt ?? 'unknown'
}

/** The turn each running session holds now, from when hydra first saw it (not before the session existed: a resume carries its predecessor's): one held longer than the log is read still shows. */
function heldTurns(): ProgressEntry[] {
  return [...registry.values()].flatMap(s => {
    const p = occupied(occupancy(s)) ? standingProgress(s) : undefined
    return p?.holder ? [{ ts: new Date(Math.max(turnSeenOf(p), s.createdAt)).toISOString(), session: s.tmuxName, session_id: s.sessionId, thread_id: s.threadId, key: s.tmuxName, turn: true as const, holder: { to: p.holder } }] : []
  })
}

/** The jobs the clock is running: jobs.toml while it is the source (infra/schedule-source.ts), else hydra.toml's schedules. */
function clockJobs(): Job[] {
  const { state } = readDaemonState(STATE_DIR)
  if (schedulesAreSource(STATE_DIR, state)) return jobsFromSchedules(currentHydraConfig())
  // A missing or broken jobs.toml leaves the clock on its last good copy (connectors/clock/jobs-clock.ts), which says so itself.
  for (const read of [() => readFileSync(jobsToml(STATE_DIR), 'utf8'), () => state.lastGoodConfig ?? '']) {
    try { return parseJobs(read()) } catch {}
  }
  return []
}

/** The running sessions a watch delivers to. */
const watchers = (w: WatchEntry): Watching[] => w.to === 'main'
  ? [{ name: 'main', emoji: MAIN_EMOJI, thread: DEFAULT_SESSION_CHANNEL }]
  : [...registry.values()].filter(s => occupied(occupancy(s)) && watchedBy(w, s))
    .map(s => ({ name: s.tmuxName, emoji: emojiOfName(s.tmuxName), thread: routeThreadId(s) ?? s.threadId }))

export function fleetNow(): FleetResponse {
  const now = nowMs()
  const midnight = nowDate()
  midnight.setHours(0, 0, 0, 0)
  const { from, lanes } = lanesOf([...progressSince(now - CARRY_DAYS * DAY_MS, now), ...heldTurns()], midnight.getTime(), now, stoppedAt)
  const prs = new Map<string, FleetResponse['prs'][number]>()
  for (const w of listWatches()) {
    // A watch that only waits for the close never learns the checks.
    const known = prs.get(w.prUrl)
    const by = [...new Map([...known?.by ?? [], ...watchers(w)].map(s => [s.name, s])).values()]
    prs.set(w.prUrl, { number: w.prNumber, repo: w.repo, ...(w.title && { title: w.title }), url: w.prUrl, check: w.lastCheckStatus === 'unknown' ? known?.check ?? 'unknown' : w.lastCheckStatus, by })
  }
  const coming = clockJobs()
    .flatMap(j => { const next = j.paused ? undefined : nextSlot(j.schedule, nowDate(), j.timezone); return next ? [{ name: j.name, at: next.at.getTime() }] : [] })
    .sort((a, b) => a.at - b.at).slice(0, COMING)
  return { from, to: now, lanes: lanes.map(l => ({ ...l, emoji: emojiOfName(l.name), thread: threadOf(l.sessionId, l.thread) })), prs: [...prs.values()], limits: [...currentUsage(), ...engineLimits()], coming }
}

type SeenCursor = Pick<Seen, 'at'> & { marked?: number }

const readAt = (s?: SeenCursor): number => s ? Math.max(Date.parse(s.at) || 0, s.marked ?? 0) : 0

const needText = (ask?: string): string => ask ? `Needs you: ${ask}` : 'Needs you'

function sessionNeed(s: SessionInfo): string | undefined {
  const p = standingProgress(s)
  if (!p) return undefined
  const ask = (linesAreNeeds(p) && openLines(s) ? p.needsYou[0] : undefined)
    ?? holderNeed(p)
    ?? p.overview?.items.find(i => i.holder === 'you')?.move
  return ask ? needText(ask) : p.holder === 'you' && linesAreNeeds(p) ? 'Needs you' : undefined
}

const historyOf = (sessionId: string, threadId: string) =>
  threadRegistry.get(threadId)?.sessionHistory.findLast(h => h.sessionId === sessionId)

const isRootLive = (s: SessionInfo): boolean => s.sessionType !== 'thread_guest' && !authorityId(s)

function isRootSession(sessionId: string, threadId: string): boolean {
  const live = registry.get(sessionId)
  if (live) return isRootLive(live)
  const hist = historyOf(sessionId, threadId)
  return !!hist && !hist.parentId && !hist.spawnerThreadId
}

/** `from` and `to` are the browser's, so they are held to the days kept and to now. */
export function changesSince(from: number, to: number | undefined, seen: Readonly<Record<string, SeenCursor>>): SinceResponse {
  const now = nowMs()
  const end = to !== undefined && Number.isFinite(to) ? Math.min(to, now) : now
  const start = Math.max(Number.isFinite(from) ? from : now, now - KEEP_DAYS_DEFAULT * DAY_MS)
  // One per root session in a chat: highest-priority outcome in (start, end] (3: needs you, 2: crashed/ended, 1: finished/replied/answered).
  const changed = new Map<string, { name: string; thread: string; at: number; rank: number; text: string }>()
  const note = (name: string, thread: string, at: number, rank: number, text: string): void => {
    if (!(at > start && at <= end) || !text) return
    const key = `${thread} ${name}`, was = changed.get(key)
    const keep = !was || rank > was.rank || (rank === was.rank && at >= was.at)
    changed.set(key, { name, thread, at: Math.max(at, was?.at ?? 0), rank: keep ? rank : was.rank, text: keep ? text : was.text })
  }
  if (start < end) {
    for (const e of progressSince(start, end)) {
      if (!e.turn || !isRootSession(e.session_id, e.thread_id)) continue
      const live = registry.get(e.session_id), thread = threadOf(e.session_id, e.thread_id), at = Date.parse(e.ts)
      const liveNeed = live ? sessionNeed(live) : undefined
      if (e.holder?.to === 'you' && (live ? !!liveNeed : !historyOf(e.session_id, e.thread_id)?.endedAt)) note(e.session, thread, at, 3, liveNeed ?? needText(e.move?.to))
      else if (e.answered) note(e.session, thread, at, 1, 'answered')
      else if (isCompletePhase(e.phase?.to)) note(e.session, thread, at, 1, 'finished')
    }
    for (const s of registry.values()) {
      if (!isRootLive(s)) continue
      const thread = threadOf(s.sessionId, s.threadId), p = s.progress
      const need = p && p.at > start && p.at <= end ? sessionNeed(s) : undefined
      if (need) note(s.tmuxName, thread, p!.at, 3, need)
      if (s.lastReplyAt) note(s.tmuxName, thread, s.lastReplyAt, 1, 'replied')
    }
    for (const t of threadRegistry.values()) for (const h of t.sessionHistory) {
      if (!h.endedAt || !isRootSession(h.sessionId, t.threadId)) continue
      note(h.tmuxName, threadOf(h.sessionId, t.threadId), h.endedAt, 2, h.endedAs === 'died from crash' ? 'crashed' : endWords(t.sessionHistory, { ...h, endedAt: h.endedAt }))
    }
  }
  const all = [...changed.values()]
    .filter(c => !(readAt(seen[c.thread]) >= c.at))
    .sort((a, b) => b.at - a.at)
    .map(({ name, thread, at, text }) => ({ name, thread, at, text: oneLine(text, 160) }))
  return { changes: all.slice(0, BULLETS), more: Math.max(0, all.length - BULLETS) }
}
