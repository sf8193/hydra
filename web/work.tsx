// A stretch of the session's work between two messages: how long, folded over what it did.

import { useEffect, useState } from 'preact/hooks'
import { nowMs } from '../shared/clock.js'
import type { Activity } from '../shared/web-api.js'

export function lasted(ms: number): string {
  const seconds = Math.floor(ms / 1000), minutes = Math.floor(seconds / 60), hours = Math.floor(minutes / 60)
  if (!minutes) return `${seconds} s`
  return !hours ? `${minutes} min` : `${hours} h${minutes % 60 ? ` ${minutes % 60} min` : ''}`
}

/** How long a stretch has taken, as words; a running one's grows by the second. */
function useLasted(a: Activity): string {
  const [now, setNow] = useState(nowMs)
  useEffect(() => {
    if (!a.running) return
    const tick = setInterval(() => setNow(nowMs()), 1000)
    return () => clearInterval(tick)
  }, [a.running])
  // A running one's time is as of its last line; the rest has passed since.
  return lasted(a.running ? a.ms + Math.max(0, now - Date.parse(a.to)) : a.ms)
}

/** The step a running stretch is on, and for how long. */
export function Now({ name, a }: { name: string; a: Activity }) {
  const time = useLasted(a)
  return <><span class="what">{a.did.length ? `${name}: ${a.did.at(-1)}` : `${name} is on it`}</span><span class="for">· {time}</span></>
}

/** `toggled`: opening it changes where the end of the chat is. */
export function Work({ a, toggled }: { a: Activity; toggled: () => void }) {
  const time = useLasted(a)
  return <details class="m quiet" onToggle={toggled}>
    <summary>{a.running ? 'Working' : 'Worked'} for {time}</summary>
    <ul>
      {a.did.map(d => <li>{d}</li>)}
      {a.more !== undefined && <li>and {a.more} more</li>}
    </ul>
  </details>
}
