// A tapped act on its way: a few seconds with Undo, then sending, or why it was refused.

import { useState } from 'preact/hooks'
import { nowMs } from '../shared/clock.js'
import { cancellable, wordsFor } from './act.js'
import { UNDO_MS } from './outbox.js'
import type { Outgoing } from './store.js'

/** What is left of the wait, running out. Placed once, so a redraw does not restart it. */
function Left({ goAt }: { goAt: number }) {
  const [delay] = useState(() => goAt - nowMs() - UNDO_MS)
  return <i class="left" aria-hidden="true" style={{ animationDuration: `${UNDO_MS}ms`, animationDelay: `${delay}ms` }} />
}

export function Held({ thread, nameOf, outbox, undo, chat }: {
  outbox: Outgoing[]; undo: (out: Outgoing) => void
  /** A chat has no Unsent beside it, so it also says what waits and what was refused. */
  chat?: boolean
} & (/** One chat's. */ { thread: string; nameOf?: undefined } | /** Every chat's, each with who it is to. */ { thread?: undefined; nameOf: (thread: string) => string })) {
  return <>{outbox.filter(o => o.act && (nameOf || o.thread === thread) && o.state !== 'sent' && (chat || o.state === 'held' || o.state === 'sending')).map(o => <div key={o.key} class={`unsent sm ${o.state === 'failed' ? 'failed' : 'mute'}`} role="status">
    <span class="sent">{nameOf && `To ${nameOf(o.thread)}: `}{o.text}</span>
    <span>{wordsFor(o)}</span>
    {o.state !== 'sending' && (o.state !== 'waiting' || cancellable(o)) && <button class="btn" onClick={() => undo(o)}>{o.state === 'held' ? 'Undo' : o.state === 'waiting' ? 'Cancel' : 'Dismiss'}</button>}
    {o.state === 'held' && <Left key={o.goAt} goAt={o.goAt!} />}
  </div>)}</>
}
