// A tapped act on its way: a few seconds with Undo, then sending, or why it was refused.

import { Outcome } from './merge.js'
import type { Outgoing } from './store.js'

/** How long a tap can be taken back. */
export const UNDO_MS = 5000

export function Held({ thread, outbox, undo, failures }: {
  thread: string; outbox: Outgoing[]; undo: (out: Outgoing) => void
  /** Where Unsent is on screen it says what was refused; a chat has none. */
  failures?: boolean
}) {
  return <>{outbox.filter(o => o.act && o.thread === thread && o.state !== 'sent' && (failures || (o.state !== 'failed' && o.state !== 'unsure'))).map(o => <div key={o.key} class={`unsent sm ${o.state === 'failed' ? 'failed' : 'mute'}`} role="status">
    <span class="sent">{o.text}</span>
    <span>{o.state === 'failed' ? o.act!.kind === 'answer' ? `Not sent: ${o.error}` : o.error : o.state === 'unsure' && o.act!.kind === 'merge' ? <Outcome thread={thread} url={o.act!.url} /> : o.state === 'held' ? '' : o.state === 'waiting' && o.error ? 'Waiting for signal' : 'Sending…'}</span>
    {(o.state === 'held' || o.state === 'failed' || o.state === 'unsure') && <button class="btn" onClick={() => undo(o)}>{o.state === 'held' ? 'Undo' : 'Dismiss'}</button>}
  </div>)}</>
}
