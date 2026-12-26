// "Since you left", at the top of Home: the sessions that changed while this hydra was off screen on this device, until "Got it".

import { useEffect, useState } from 'preact/hooks'
import { nowMs } from '../shared/clock.js'
import { arrived, type Away, type SinceResponse } from '../shared/web-fleet.js'
import { ago } from './age.js'
import { useHydra, type Hydra } from './hydra.js'
import { keep, recall } from './stored.js'

/** How often the time on screen is noted: well under what counts as having left. */
const BEAT_MS = 30_000

/** Watched whatever screen of the hydra is open: time spent in a chat is not time away. `shown`: this hydra is the one on screen. */
export function useAway(hydra: Hydra, shown: boolean) {
  const key = hydra.key('away')
  // Read each time: another tab writes it too.
  const read = () => recall<Away>(key, () => localStorage)
  const [away, set] = useState(read)
  const write = (next: Away) => { keep(key, next, () => localStorage); set(next) }
  useEffect(() => {
    if (!shown) return
    // Each beat is an arrival: too soon after the last to open a stretch, unless the Mac slept with the page showing.
    const come = () => { if (!document.hidden) write(arrived(read(), nowMs())) }
    const leave = () => { const was = read(); if (was) write({ ...was, seen: nowMs() }) }
    const turned = () => document.hidden ? leave() : come()
    come()
    document.addEventListener('visibilitychange', turned)
    const beat = setInterval(come, BEAT_MS)
    return () => { document.removeEventListener('visibilitychange', turned); clearInterval(beat); if (!document.hidden) leave() }
  }, [shown])
  /** The stretch was read. `seen` stays as it is when nobody said so: the tab may have been hidden meanwhile. */
  const done = (now: boolean) => write({ seen: now ? nowMs() : read()?.seen ?? nowMs() })
  return { from: away?.from, to: away?.to, done }
}

export function SinceYouLeft({ away: { from, to, done } }: { away: ReturnType<typeof useAway> }) {
  const hydra = useHydra()
  const [got, setGot] = useState<SinceResponse>()
  useEffect(() => {
    setGot(undefined)
    if (from === undefined) return
    let live = true
    // A read that fails shows nothing and keeps the stretch, to be asked again when Home is next opened.
    hydra.call<SinceResponse>(`/api/since?from=${from}`).then(r => {
      if (!live) return
      setGot(r)
      // With nothing to show there is no "Got it", so the stretch ends here.
      if (!r.changes.length) done(false)
    }, () => {})
    return () => { live = false }
  }, [from, to])
  if (from === undefined || !got?.changes.length) return null
  return <section class="away" aria-label="Since you left">
    <div>
      <h2>Since you left, {ago(new Date(from).toISOString())} ago</h2>
      <ul>
        {got.changes.map(c => <li key={`${c.thread} ${c.name}`}><button onClick={() => hydra.go(`/s/${encodeURIComponent(c.thread)}`)}>{c.name}</button> {c.text}</li>)}
      </ul>
      {got.more > 0 && <p class="mute sm">{got.more} more changed.</p>}
    </div>
    <button class="btn" onClick={() => done(true)}>Got it</button>
  </section>
}
