// What the operator can do about a session from outside its chat: answer by typing, and restart it.

import type { Outgoing } from './store.js'

/** A session's restart: whether one can be asked for, and how the last one went. */
export type Fix = { label: string; run: () => void; state?: 'starting' | { error: string } }

export function Restart({ fix }: { fix: Fix }) {
  return <div class="acts">
    <button class="btn" disabled={fix.state === 'starting'} onClick={fix.run}>{fix.label}</button>
    <span role="status" class="sm">{fix.state === 'starting' ? 'Restarting…' : fix.state?.error}</span>
  </div>
}

/** A box that writes to the session's chat. The draft is the chat's own, so it is the same there. */
export function Reply({ name, draft, setDraft, send, last, retry }: {
  name: string; draft: string; setDraft: (text: string) => void; send: (text: string) => void
  /** The newest thing sent from this page to that chat. */
  last: Outgoing | undefined; retry: (out: Outgoing) => void
}) {
  return <>
    <input class="reply" aria-label={`Reply to ${name}`} placeholder={`Reply to ${name}`} value={draft} onInput={e => setDraft(e.currentTarget.value)}
      onKeyDown={e => { if (e.key === 'Enter' && !e.isComposing && draft.trim()) { send(draft.trim()); setDraft('') } }} />
    {last && (last.state === 'failed' || last.state === 'unsure'
      ? <p class="sm failed" role="alert">{last.state === 'failed' ? `Not sent: ${last.error}` : "Couldn't confirm it was sent."} <button class="btn" onClick={() => retry(last)}>Try again</button></p>
      : <p class="sm mute" role="status">{last.state === 'sending' ? 'Sending…' : `Sent: ${last.text}`}</p>)}
  </>
}
