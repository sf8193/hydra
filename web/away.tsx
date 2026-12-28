// "Since you left", at the top of Home: the sessions that changed while this hydra was on no screen of theirs, until "Got it".

import { useEffect, useState } from 'preact/hooks'
import type { SinceResponse } from '../shared/web-fleet.js'
import { ago } from './age.js'
import { chatScreen, useHydra } from './hydra.js'
import type { ReaderHandle } from './reader.js'

/** How often the time on screen is noted: well under what counts as having left. */
const BEAT_MS = 30_000

/**
 * Watched whatever screen of the hydra is open: time spent in a chat is not time away. `shown`: this hydra is the one on screen.
 * Only a page that is visible says it is here, so a phone locked with the app open does not end anyone's stretch away.
 */
export function useAway(reader: ReaderHandle, shown: boolean) {
  useEffect(() => {
    if (!shown) return
    // Each beat is an arrival: too soon after the last to open a stretch, unless every device was away meanwhile.
    const come = () => { if (!document.hidden) reader.said('here') }
    const turned = () => document.hidden ? reader.said('left') : come()
    come()
    document.addEventListener('visibilitychange', turned)
    const beat = setInterval(come, BEAT_MS)
    return () => { document.removeEventListener('visibilitychange', turned); clearInterval(beat); if (!document.hidden) reader.said('left') }
  }, [shown])
  /** The stretch was read. */
  const done = () => reader.said('got')
  return { from: reader.away?.from, to: reader.away?.to, done }
}

export function SinceYouLeft({ away: { from, to, done } }: { away: ReturnType<typeof useAway> }) {
  const hydra = useHydra()
  const [got, setGot] = useState<SinceResponse>()
  useEffect(() => {
    setGot(undefined)
    if (from === undefined) return
    let live = true
    // A read that fails shows nothing and keeps the stretch, to be asked again when Home is next opened.
    hydra.call<SinceResponse>(`/api/since?from=${from}${to === undefined ? '' : `&to=${to}`}`).then(r => {
      if (!live) return
      setGot(r)
      // With nothing to show there is no "Got it", so the stretch ends here.
      if (!r.changes.length) done()
    }, () => {})
    return () => { live = false }
  }, [from, to])
  if (from === undefined || !got?.changes.length) return null
  return <section class="away" aria-label="Since you left">
    <div class="away-head">
      <h2>Since you left, {ago(new Date(from).toISOString())} ago</h2>
      <button class="btn" onClick={done}>Got it</button>
    </div>
    <ul>
      {got.changes.map(c => <li key={c.url ?? `${c.thread} ${c.name}`}>
        {c.url && /^https?:/i.test(c.url)
          ? <a href={c.url} target="_blank" rel="noreferrer noopener">{c.name}</a>
          : <button onClick={() => hydra.go(chatScreen(c.thread))}>{c.name}</button>} {c.text}
      </li>)}
    </ul>
    {got.more > 0 && <p class="mute sm">{got.more} more changed.</p>}
  </section>
}
