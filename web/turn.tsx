// The phone's question screen: one session that needs the operator at a time, the longest wait first.

import { useLayoutEffect, useState } from 'preact/hooks'
import type { ComponentChildren } from 'preact'
import { PrLinks } from './links.js'
import { Eyebrow } from './question.js'
import { doing, type Waiting } from './tree.js'

/** A skip holds only for the questions it was made on: a new one brings the session back. */
const skipKey = (w: Waiting) => `${w.id} ${w.asks.join(' ')}`

export function Turn({ place, queue, stale, unsent, home, open, controls }: {
  /** Whose questions, where the page shows another hydra. */
  place: string
  /** Undefined until the board has been read. */
  queue: Waiting[] | undefined
  /** The last read of the board failed, so an empty queue proves nothing. */
  stale: boolean
  unsent: ComponentChildren
  home: () => void
  /** Opens its chat, when hydra still has one. */
  open: (w: Waiting) => (() => void) | undefined
  /** The answer box and the restart button for it. */
  controls: (w: Waiting) => ComponentChildren
}) {
  const [skipped, setSkipped] = useState<ReadonlySet<string>>(new Set())
  // The session on screen stays until it is skipped or needs nothing: one that has waited longer must not replace it under the typing.
  const [held, setHeld] = useState<string>()
  const left = queue?.filter(w => !skipped.has(skipKey(w)))
  const q = left?.find(w => w.id === held) ?? left?.[0]
  useLayoutEffect(() => setHeld(q?.id), [q?.id])
  const chat = q && open(q)

  return <div class="turn">
    <header class="bar">
      <button class="back" aria-label="All sessions" onClick={home}><svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true"><path d="M11 3.5L5.5 9l5.5 5.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" /></svg></button>
      <div class="ttl"><h1>{place}{queue?.length ? `${queue.length} need${queue.length === 1 ? 's' : ''} you` : 'All sessions'}</h1></div>
    </header>
    {unsent}
    {!queue || (stale && !q) ? <div class="clear"><p class="mute" role="status">{stale ? "Couldn't read the sessions." : 'Reading the sessions…'}</p></div> : q ? <>
      <div class="qa" key={skipKey(q)}>
        <div class="who"><span class="em" aria-hidden="true">{q.row?.s.emoji}</span><span>{q.name}</span><span class="mute sm">{q.row?.s.age}</span></div>
        <section class="ask" data-s={q.mark}><Eyebrow mark={q.mark} />{q.asks.map(a => <h2>{a}</h2>)}</section>
        <dl class="ctx">
          <div><dt>Working on</dt><dd>{q.work}</dd></div>
          {q.row && doing(q.row.s) && <div><dt>So far</dt><dd>{doing(q.row.s)}</dd></div>}
          {q.row && <PrLinks s={q.row.s} />}
        </dl>
      </div>
      <div class="ans" key={q.id}>
        {controls(q)}
        <div class="rest"><button onClick={() => setSkipped(was => new Set(was).add(skipKey(q)))}>Skip for now</button>{chat && <button onClick={chat}>Open chat</button>}</div>
      </div>
    </> : <div class="clear">
      <h2>{queue.length ? `You skipped ${queue.length}` : 'Nothing needs you'}</h2>
      {queue.length > 0 && <button class="btn pri" onClick={() => setSkipped(new Set())}>Go through them</button>}
      <button class="btn" onClick={home}>All sessions</button>
    </div>}
  </div>
}
