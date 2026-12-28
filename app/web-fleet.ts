// What the page's Fleet tab and "Since you left" read: the progress log, the sessions, the watched PRs, usage and the clock's jobs.
// Main keeps no progress, so it is in neither.

import { readFileSync } from 'fs'
import { declaredSpecialist } from '../config/types.js'
import { listRecentMergedPrs } from '../connectors/github/merged-prs.js'
import { listWatches, watchedBy, type WatchEntry } from '../connectors/github/pr-watch.js'
import { DEFAULT_SESSION_CHANNEL, STATE_DIR } from '../infra/config.js'
import { answeredAt, cardsOf, openLines, standingProgress, turnSeenOf } from '../infra/home-status.js'
import { readDaemonState } from '../infra/job-files.js'
import { schedulesAreSource } from '../infra/schedule-source.js'
import { currentHydraConfig } from '../infra/hydra-config.js'
import { emojiOfName } from '../sessions/anchor-state.js'
import { occupied } from '../sessions/occupancy.js'
import { occupancy } from '../sessions/session-reachability.js'
import { isRootSession } from '../sessions/lineage.js'
import { registry, threadRegistry } from '../sessions/registry.js'
import { getSpecialist } from '../sessions/specialists.js'
import { routeThreadId } from '../sessions/thread-route.js'
import { nowDate, nowMs } from '../shared/clock.js'
import { nextSlot } from '../shared/cron-local.js'
import { jobsToml, parseJobs, type Job } from '../shared/jobs.js'
import { DAY_MS, dayOf, KEEP_DAYS_DEFAULT } from '../shared/day-files.js'
import { needsOf, turnsUnder } from '../shared/home-board.js'
import { parseProgressEntry, progressDayFile, type ProgressEntry } from '../shared/progress-log.js'
import { jobsFromSchedules } from '../shared/schedules.js'
import { oneLine } from '../shared/untrusted-text.js'
import { lanesOf, MAIN_EMOJI, type FleetResponse, type SinceChange, type SinceResponse, type Watching } from '../shared/web-fleet.js'
import { readAt, type Mark } from '../shared/web-reader.js'
import { engineLimits } from '../sessions/engine-instances.js'
import { readCards, toBoardDecisions } from './dashboard.js'
import { lendersOf, liveNamesOf } from './turn.js'
import { currentUsage } from './usage-alerts.js'

/** How far back a turn still held today is looked for. */
const CARRY_DAYS = 7
const BULLETS = 12
const MAX_TEXT = 160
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

const resolveThread = (target: string): string => {
  if (target === 'main') return DEFAULT_SESSION_CHANNEL
  const specId = declaredSpecialist(currentHydraConfig(), target)?.id ?? target
  const spec = getSpecialist(specId)
  if (spec?.threadId) return spec.threadId
  const liveId = registry.getByThread(target)
  return liveId ? threadOf(liveId, target) : target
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

const RANK = { outcome: 1, pr: 2, crashed: 3, needsYou: 4 } as const

/** `from` and `to` are the browser's, so they are held to the days kept and to now. */
export function changesSince(from: number, to: number | undefined, seen: Readonly<Record<string, Mark>>): SinceResponse {
  const now = nowMs()
  const end = to !== undefined && Number.isFinite(to) ? Math.min(to, now) : now
  const start = Math.max(Number.isFinite(from) ? from : now, now - KEEP_DAYS_DEFAULT * DAY_MS)
  // One per root session in a chat (or canonical merged PR URL): highest-priority unread outcome in (start, end].
  const changed = new Map<string, { rank: number; change: SinceChange }>()
  const keyOf = (thread: string, name: string): string => `${thread} ${name}`
  const note = (name: string, thread: string, at: number, rank: number, text: string): void => {
    if (!(at > start && at <= end) || !text || at <= readAt(seen[thread])) return
    const key = keyOf(thread, name), was = changed.get(key)
    if (!was || rank > was.rank || (rank === was.rank && at >= was.change.at)) changed.set(key, { rank, change: { kind: 'session', name, thread, at, text } })
  }
  if (start < end) {
    const ended = new Set([...threadRegistry.values()].flatMap(t => t.sessionHistory.filter(h => h.endedAt != null).map(h => h.sessionId)))
    const live = [...registry.values()].filter(s => !ended.has(s.sessionId) && occupied(occupancy(s)))
    const lenders = lendersOf(live, [], now), names = liveNamesOf(live), cards = readCards(now)
    for (const s of live) {
      if (!isRootSession(s.sessionId, s.threadId)) continue
      const thread = routeThreadId(s) ?? s.threadId, p = standingProgress(s), need = RANK.needsYou, answered = answeredAt(s)
      for (const n of needsOf({ sessionId: s.sessionId, name: s.tmuxName, url: '', openLines: openLines(s), ...(p ? { progress: p } : {}), decisions: toBoardDecisions(cardsOf(cards, s), s.tmuxName), turns: turnsUnder(s.sessionId, lenders), names })) {
        const text = oneLine(n.text, MAX_TEXT)
        if (text) note(s.tmuxName, thread, n.since, need, `Needs you: ${text}`)
      }
      if (s.attentionAt && s.attentionAt > answered && changed.get(keyOf(thread, s.tmuxName))?.rank !== need)
        note(s.tmuxName, thread, s.attentionAt, need, 'Needs you')
      if (s.lastReplyAt && s.lastReplyAt > answered) note(s.tmuxName, thread, s.lastReplyAt, RANK.outcome, oneLine(s.lastReplyGist, MAX_TEXT))
    }
    for (const { thread: t, last: h } of threadRegistry.unseenCrashes()) {
      if (!isRootSession(h.sessionId, t.threadId)) continue
      const desc = oneLine(t.description, MAX_TEXT)
      note(h.tmuxName, threadOf(h.sessionId, t.threadId), h.endedAt!, RANK.crashed, desc ? `crashed: ${desc}` : 'crashed')
    }
    for (const m of listRecentMergedPrs(start, end, now)) {
      if (m.threadIds.length > 0 && m.threadIds.every(tid => m.at <= readAt(seen[resolveThread(tid)]))) continue
      const title = oneLine(m.title, MAX_TEXT)
      changed.set(`pr ${m.prUrl}`, { rank: RANK.pr, change: { kind: 'pr', name: `#${m.prNumber}`, url: m.prUrl, at: m.at, text: title ? `merged: ${title}` : 'merged' } })
    }
  }
  const sorted = [...changed.values()].sort((a, b) => b.rank - a.rank || b.change.at - a.change.at)
  const changes: SinceChange[] = sorted.slice(0, BULLETS).map(({ change }) => ({ ...change, text: oneLine(change.text, MAX_TEXT) }))
  return { changes, more: Math.max(0, sorted.length - BULLETS) }
}
