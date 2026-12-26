// A stretch of the session's work between two messages: how long, folded over what it did.

import { useEffect, useState } from 'preact/hooks'
import { nowMs } from '../shared/clock.js'
import type { Activity } from '../shared/web-api.js'

export function lasted(ms: number): string {
  const seconds = Math.floor(ms / 1000), minutes = Math.floor(seconds / 60), hours = Math.floor(minutes / 60)
  if (!minutes) return `${seconds} s`
  return !hours ? `${minutes} min` : `${hours} h${minutes % 60 ? ` ${minutes % 60} min` : ''}`
}

/** `toggled`: opening it changes where the end of the chat is. */
export function Work({ a, toggled }: { a: Activity; toggled: () => void }) {
  const [now, setNow] = useState(nowMs)
  useEffect(() => {
    if (!a.running) return
    const tick = setInterval(() => setNow(nowMs()), 1000)
    return () => clearInterval(tick)
  }, [a.running])
  // A running one's time is as of its last line; the rest has passed since.
  // A running one's time is as of its last line; the rest has passed since.
  const ms = a.running ? a.ms + Math.max(0, now - Date.parse(a.to)) : a.ms
  return <details class="m quiet" onToggle={toggled} aria-live={a.running ? 'off' : undefined}>
    <summary>{a.running ? 'Working' : 'Worked'} for {lasted(ms)}</summary>
    <ul>
      {a.did.map(d => <li>{d}</li>)}
      {a.more !== undefined && <li>and {a.more} more</li>}
    </ul>
  </details>
}
