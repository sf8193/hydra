// A stretch of the session's work between two messages: how long, folded over what it did.

import { useEffect, useState } from 'preact/hooks'
import { nowMs } from '../shared/clock.js'
import type { Activity } from '../shared/web-api.js'

export function lasted(ms: number): string {
  const seconds = Math.floor(ms / 1000), minutes = Math.floor(seconds / 60), hours = Math.floor(minutes / 60)
  if (!minutes) return `${seconds} s`
  return !hours ? `${minutes} min` : `${hours} h${minutes % 60 ? ` ${minutes % 60} min` : ''}`
}

/** The times in `opened` that are of this stretch. Its end is where the next one can start, which is that one's. */
export const openedIn = (opened: Iterable<string>, a: Pick<Activity, 'from' | 'to'>): string[] => [...opened].filter(at => at >= a.from && (at < a.to || at === a.from))

/** `toggled`: opening it changes where the end of the chat is. `opened`: where in time the reader has lists open, since a later read can
 * split the work into stretches differently, and the one they opened then has another id. */
export function Work({ a, opened, toggled }: { a: Activity; opened: Set<string>; toggled: () => void }) {
  const [now, setNow] = useState(nowMs)
  useEffect(() => {
    if (!a.running) return
    const tick = setInterval(() => setNow(nowMs()), 1000)
    return () => clearInterval(tick)
  }, [a.running])
  // A running one's time is as of its last line; the rest has passed since.
  // A running one's time is as of its last line; the rest has passed since.
  const ms = a.running ? a.ms + Math.max(0, now - Date.parse(a.to)) : a.ms
  const held = () => openedIn(opened, a)
  return <details class="m quiet" open={held().length > 0} onToggle={e => {
    if (!e.currentTarget.open) held().forEach(at => opened.delete(at))
    else if (!held().length) opened.add(a.from)
    toggled()
  }} aria-live={a.running ? 'off' : undefined}>
    <summary>{a.running ? 'Working' : 'Worked'} for {lasted(ms)}</summary>
    <ul>
      {a.did.map(d => <li>{d}</li>)}
      {a.more !== undefined && <li>and {a.more} more</li>}
    </ul>
  </details>
}
