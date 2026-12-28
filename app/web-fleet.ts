// What the page's Fleet tab and "Since you left" read: the progress log, the sessions, the watched PRs, usage and the clock's jobs.
// Main keeps no progress, so it is in neither.

import { endWords } from './web-chat.js'
import { readFileSync } from 'fs'
import { listWatches, watchedBy, type WatchEntry } from '../connectors/github/pr-watch.js'
import { DEFAULT_SESSION_CHANNEL, STATE_DIR } from '../infra/config.js'
import { standingProgress, turnSeenOf } from '../infra/home-status.js'
import { readDaemonState } from '../infra/job-files.js'
import { schedulesAreSource } from '../infra/schedule-source.js'
import { currentHydraConfig } from '../infra/hydra-config.js'
import { emojiOfName } from '../sessions/anchor-state.js'
import { occupied } from '../sessions/occupancy.js'
import { occupancy } from '../sessions/session-reachability.js'
import { registry, threadRegistry } from '../sessions/registry.js'
import { routeThreadId } from '../sessions/thread-route.js'
import { nowDate, nowMs } from '../shared/clock.js'
import { nextSlot } from '../shared/cron-local.js'
import { jobsToml, parseJobs, type Job } from '../shared/jobs.js'
import { DAY_MS, dayOf, KEEP_DAYS_DEFAULT } from '../shared/day-files.js'
import { parseProgressEntry, progressDayFile, type ProgressEntry } from '../shared/progress-log.js'
import { jobsFromSchedules } from '../shared/schedules.js'
import { oneLine } from '../shared/untrusted-text.js'
import { lanesOf, MAIN_EMOJI, type FleetResponse, type SinceResponse, type Watching } from '../shared/web-fleet.js'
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

/** `from` and `to` are the browser's, so they are held to the days kept and to now. */
export function changesSince(from: number, to?: number): SinceResponse {
  const now = nowMs()
  const end = to !== undefined && Number.isFinite(to) ? Math.min(to, now) : now
  const start = Math.max(Number.isFinite(from) ? from : now, now - KEEP_DAYS_DEFAULT * DAY_MS)
  // One per session in a chat: its newest time, its newest own words, and what hydra knows happened to it.
  const changed = new Map<string, { name: string; thread: string; at: number; said: string; fact: string }>()
  const note = (name: string, thread: string, at: number, said = '', fact = ''): void => {
    if (!(at > start && at <= end)) return
    const key = `${thread} ${name}`, was = changed.get(key)
    changed.set(key, { name, thread, at: Math.max(at, was?.at ?? 0), said: said || was?.said || '', fact: fact || was?.fact || '' })
  }
  if (start < end) {
    for (const e of progressSince(start, end)) note(e.session, threadOf(e.session_id, e.thread_id), Date.parse(e.ts), e.move?.to, e.answered ? 'answered' : '')
    // A start, an end and a new "in flight" line alone write nothing to the log.
    for (const s of registry.values()) {
      // Words said outside the stretch (a resume carries older ones) are not of it; a start inside it still is.
      const p = s.progress && s.progress.at > start && s.progress.at <= end ? s.progress : undefined
      note(s.tmuxName, threadOf(s.sessionId, s.threadId), Math.max(s.createdAt, p?.at ?? 0), p?.inFlight || p?.next, s.createdAt > start ? 'started' : '')
    }
    for (const t of threadRegistry.values()) for (const h of t.sessionHistory) if (h.endedAt) note(h.tmuxName, threadOf(h.sessionId, t.threadId), h.endedAt, '', h.endedAs === 'died from crash' ? 'crashed' : endWords(t.sessionHistory, { ...h, endedAt: h.endedAt }))
  }
  // A name with nothing to say of it says nothing changed, so it is left out.
  const all = [...changed.values()].sort((a, b) => b.at - a.at).flatMap(({ said, fact, ...c }) => said || fact ? [{ ...c, text: oneLine(said || fact, 160) }] : [])
  return { changes: all.slice(0, BULLETS), more: Math.max(0, all.length - BULLETS) }
}
