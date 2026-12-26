// "Since you left", at the top of Home: the sessions that changed while the app was off screen on this device, until "Got it".

import { useEffect, useState } from 'preact/hooks'
import { nowMs } from '../shared/clock.js'
import { arrived, type Away, type SinceResponse } from '../shared/web-fleet.js'
import { ago } from './age.js'
import { call } from './call.js'
import { keep, recall } from './stored.js'

const KEY = 'hydra.away'
/** How often the time on screen is noted: well under what counts as having left. */
const BEAT_MS = 30_000

const read = () => recall<Away>(KEY, () => localStorage)
const write = (away: Away) => keep(KEY, away, () => localStorage)
const listeners = new Set<() => void>()

// Watched from the page's load, whatever screen is open: time spent in a chat is not time away.
if (typeof document !== 'undefined') {
  const come = () => { write(arrived(read(), nowMs())); for (const l of listeners) l() }
  const beat = () => { const was = read(); if (was && !document.hidden) write({ ...was, seen: nowMs() }) }
  if (!document.hidden) come()
  document.addEventListener('visibilitychange', () => { if (!document.hidden) come(); else { const was = read(); if (was) write({ ...was, seen: nowMs() }) } })
  // A Mac that slept with the page showing has been away too: a late beat is an arrival.
  setInterval(() => { const was = read(); if (was && !document.hidden && nowMs() - was.seen > 3 * BEAT_MS) come(); else beat() }, BEAT_MS)
}

export function SinceYouLeft() {
  const [away, setAway] = useState(read)
  const [got, setGot] = useState<SinceResponse>()
  useEffect(() => {
    const on = () => setAway(read())
    listeners.add(on)
    return () => void listeners.delete(on)
  }, [])
  const done = () => { const next = { seen: nowMs() }; write(next); setAway(next) }
  const { from, to } = away ?? {}
  useEffect(() => {
    setGot(undefined)
    if (from === undefined) return
    let live = true
    // A read that fails shows nothing and keeps the stretch, to be asked again when Home is next opened.
    call<SinceResponse>(`/api/since?from=${from}`).then(r => {
      if (!live) return
      setGot(r)
      // With nothing to show there is no "Got it", so the stretch ends here.
      if (!r.changes.length) done()
    }, () => {})
    return () => { live = false }
  }, [from, to])
  if (from === undefined || !got?.changes.length) return null
  return <section class="away" aria-label="Since you left">
    <div>
      <h2>Since you left, {ago(new Date(from).toISOString())} ago</h2>
      <ul>
        {got.changes.map(c => <li key={`${c.thread} ${c.name}`}><button onClick={() => { location.hash = `/s/${encodeURIComponent(c.thread)}` }}>{c.name}</button> {c.text}</li>)}
      </ul>
      {got.more > 0 && <p class="mute sm">{got.more} more changed.</p>}
    </div>
    <button class="btn" onClick={done}>Got it</button>
  </section>
}
