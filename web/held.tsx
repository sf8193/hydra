// A tapped act on its way: a few seconds with Undo, then sending, or why it was refused.

import { useState } from 'preact/hooks'
import { nowMs } from '../shared/clock.js'
import { Outcome } from './merge.js'
import type { Outgoing } from './store.js'

/** How long a tap can be taken back. */
export const UNDO_MS = 3000

/** What is left of the wait, running out. Placed once, so a redraw does not restart it. */
function Left({ goAt }: { goAt: number }) {
  const [delay] = useState(() => goAt - nowMs() - UNDO_MS)
  return <i class="left" aria-hidden="true" style={{ animationDuration: `${UNDO_MS}ms`, animationDelay: `${delay}ms` }} />
}

export function Held({ thread, outbox, undo, chat }: {
  thread: string; outbox: Outgoing[]; undo: (out: Outgoing) => void
  /** A chat has no Unsent beside it, so it also says what waits and what was refused. */
  chat?: boolean
}) {
  return <>{outbox.filter(o => o.act && o.thread === thread && o.state !== 'sent' && (chat || o.state === 'held' || o.state === 'sending')).map(o => <div key={o.key} class={`unsent sm ${o.state === 'failed' ? 'failed' : 'mute'}`} role="status">
    <span class="sent">{o.text}</span>
    <span>{o.state === 'failed' ? o.act!.kind === 'answer' ? `Not sent: ${o.error}` : o.error : o.state === 'unsure' && o.act!.kind === 'merge' ? <Outcome thread={thread} url={o.act!.url} /> : o.state === 'held' ? '' : o.state === 'waiting' && o.error ? 'Waiting for signal' : 'Sending…'}</span>
    {o.state !== 'sending' && <button class="btn" onClick={() => undo(o)}>{o.state === 'held' ? 'Undo' : o.state === 'waiting' ? 'Cancel' : 'Dismiss'}</button>}
    {o.state === 'held' && <Left key={o.goAt} goAt={o.goAt!} />}
  </div>)}</>
}
