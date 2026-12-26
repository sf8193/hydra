// A tapped act on its way: a few seconds with Undo, then sending, or why it was refused.

import type { Outgoing } from './store.js'

/** How long a tap can be taken back. */
export const UNDO_MS = 5000

export function Held({ thread, outbox, undo, chat }: {
  thread: string; outbox: Outgoing[]; undo: (out: Outgoing) => void
  /** A chat has no Unsent beside it, so it also says what waits and what was refused. */
  chat?: boolean
}) {
  return <>{outbox.filter(o => o.act && o.thread === thread && o.state !== 'sent' && (chat || o.state === 'held' || o.state === 'sending')).map(o => <div key={o.key} class={`unsent sm ${o.state === 'failed' ? 'failed' : 'mute'}`} role="status">
    <span class="sent">{o.text}</span>
    <span>{o.state === 'failed' ? `Not ${o.act!.kind === 'answer' ? 'sent' : 'merged'}: ${o.error}` : o.state === 'held' ? '' : o.state === 'waiting' && o.error ? 'Waiting for signal' : 'Sending…'}</span>
    {o.state !== 'sending' && <button class="btn" onClick={() => undo(o)}>{o.state === 'held' ? 'Undo' : o.state === 'waiting' ? 'Cancel' : 'Dismiss'}</button>}
  </div>)}</>
}
