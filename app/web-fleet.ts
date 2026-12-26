// What the page's Fleet tab and "Since you left" read: the progress log, the watched PRs, usage and the schedules.

import { readFileSync } from 'fs'
import { listWatches } from '../connectors/github/pr-watch.js'
import { DEFAULT_SESSION_CHANNEL, STATE_DIR } from '../infra/config.js'
import { currentHydraConfig } from '../infra/hydra-config.js'
import { emojiOfName } from '../sessions/anchor-state.js'
import { registry, threadRegistry } from '../sessions/registry.js'
import { routeThreadId } from '../sessions/thread-route.js'
import { nowDate, nowMs } from '../shared/clock.js'
import { nextSlot } from '../shared/cron-local.js'
import { DAY_MS, dayOf } from '../shared/day-files.js'
import { parseProgressEntry, progressDayFile, type ProgressEntry } from '../shared/progress-log.js'
import { jobsFromSchedules } from '../shared/schedules.js'
import { oneLine } from '../shared/untrusted-text.js'
import { lanesOf, type FleetResponse, type SinceResponse } from '../shared/web-fleet.js'
import { currentUsage } from './usage-alerts.js'

/** How far back a turn still held today is looked for. */
const CARRY_DAYS = 7
/** The furthest back "since you left" reads: the log's own default retention. */
const SINCE_DAYS = 30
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

const threadOf = (e: ProgressEntry): string => {
  const live = registry.get(e.session_id)
  return e.session === 'main' ? DEFAULT_SESSION_CHANNEL : (live && routeThreadId(live)) ?? e.thread_id
}

/** When the session stopped, as hydra's history has it; undefined while it runs. */
function until(e: ProgressEntry): number | 'unknown' | undefined {
  const live = registry.get(e.session_id)
  if (e.session === 'main' || (live && !live.deadAt)) return undefined
  return threadRegistry.get(e.thread_id)?.sessionHistory.find(h => h.sessionId === e.session_id)?.endedAt ?? 'unknown'
}

export function fleetNow(): FleetResponse {
  const now = nowMs()
  const midnight = nowDate()
  midnight.setHours(0, 0, 0, 0)
  const { from, lanes } = lanesOf(progressSince(now - CARRY_DAYS * DAY_MS, now), midnight.getTime(), now, until)
  const prs = new Map(listWatches().map(w => [w.prUrl, { number: w.prNumber, repo: w.repo, ...(w.title && { title: w.title }), url: w.prUrl, check: w.lastCheckStatus }]))
  const coming = jobsFromSchedules(currentHydraConfig())
    .flatMap(j => { const next = j.paused ? undefined : nextSlot(j.schedule, nowDate(), j.timezone); return next ? [{ name: j.name, at: next.at.getTime() }] : [] })
    .sort((a, b) => a.at - b.at).slice(0, COMING)
  return { from, to: now, lanes: lanes.map(l => l.name === 'main' ? { ...l, emoji: '🐉', thread: DEFAULT_SESSION_CHANNEL } : { ...l, emoji: emojiOfName(l.name) }), prs: [...prs.values()], limits: currentUsage(), coming }
}

/** `from` and `to` are the browser's, so they are held to the days kept. */
export function changesSince(from: number, to: number): SinceResponse {
  const now = nowMs()
  const start = Math.max(Number.isFinite(from) ? from : now, now - SINCE_DAYS * DAY_MS)
  const end = Math.min(Number.isFinite(to) ? to : now, now)
  // By session: its newest line's time, and the newest next step it wrote in the stretch.
  const changed = new Map<string, { e: ProgressEntry; at: number; next?: string }>()
  for (const e of start < end ? progressSince(start, end) : []) {
    const at = Date.parse(e.ts)
    if (!e.turn || e.answered || !(at > start && at <= end)) continue
    const next = e.move?.to ?? changed.get(e.session_id)?.next
    changed.set(e.session_id, { e, at, ...(next && { next }) })
  }
  const all = [...changed.values()].flatMap(({ e, at, next }) => {
    const said = registry.get(e.session_id)?.progress?.inFlight || next
    return said ? [{ name: e.session, thread: threadOf(e), text: oneLine(said, 160), at }] : []
  }).sort((a, b) => b.at - a.at)
  return { changes: all.slice(0, BULLETS), more: Math.max(0, all.length - BULLETS) }
}
