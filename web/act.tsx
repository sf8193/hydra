// What the operator can do about a session from outside its chat: answer by typing, and restart it. And what of that did not arrive.

import type { ComponentChildren } from 'preact'
import { Outcome } from './merge.js'
import { appendWords, Mic } from './mic.js'
import { OtherDraft, useDraft, type ReaderHandle } from './reader.js'
import type { Outgoing } from './store.js'

/** A session's restart: whether one can be asked for, and how the last one went. */
export type Fix = { label: string; run: () => void; state?: 'restarting' | { error: string } }

export function Restart({ fix }: { fix: Fix }) {
  return <div class="acts">
    <button class="btn" disabled={fix.state === 'restarting'} onClick={fix.run}>{fix.label}</button>
    <span role="status" class="sm">{fix.state === 'restarting' ? 'Restarting…' : fix.state?.error}</span>
  </div>
}

/**
 * Beside a box once there is something to send. Pressing it leaves the box its focus, so a phone's keyboard stays up:
 * never `disabled`, since a press on a disabled button takes the focus and runs nothing.
 */
export function Go({ label, ready, run, busy = false, arrow }: { label: string; ready: boolean; run: () => void; busy?: boolean; /** Drawn as an arrow, which keeps its place while there is nothing to send. */ arrow?: true }) {
  const off = busy || !ready
  return ready || arrow ? <button class="btn pri" title={arrow && label} aria-disabled={off} onMouseDown={e => e.preventDefault()} onClick={() => { if (!off) run() }}>{arrow
    ? <><span class="vh">{label}</span><svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true"><path d="M9 14.5v-11M4.5 8L9 3.5 13.5 8" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" /></svg></>
    : label}</button> : null
}

/** A box that writes to the session's chat. The draft is the chat's own, so it is the same there. */
export function Reply({ reader, thread, name, send, last }: {
  reader: ReaderHandle; thread: string; name: string; send: (text: string) => void
  /** The newest answer to the questions shown; one that did not arrive is in Unsent. */
  last: Outgoing | undefined
}) {
  const [draft, setDraft, getDraft] = useDraft(reader, thread)
  const submit = () => { const text = getDraft().trim(); if (text) { send(text); setDraft('') } }
  return <>
    <div class="go" data-draft={thread}><input class="reply" enterkeyhint="send" aria-label={`Reply to ${name}`} placeholder={`Reply to ${name}`} value={draft} onInput={e => setDraft(e.currentTarget.value)}
      onKeyDown={e => { if (e.key === 'Enter' && !e.isComposing) submit() }} /><Mic onText={text => setDraft(prev => appendWords(prev, text))} hints={[name]} /><Go label="Send" ready={!!draft.trim()} run={submit} /></div>
    <OtherDraft reader={reader} thread={thread} />
    {(last?.state === 'sending' || last?.state === 'sent') && <p class="sm mute sent" role="status">{last.state === 'sent' ? `Sent: ${last.text}` : 'Sending…'}</p>}
  </>
}

/** What became of a send, in the same words wherever it is shown. */
export function wordsFor(o: Outgoing): ComponentChildren {
  const merge = o.act?.kind === 'merge' ? o.act : undefined
  switch (o.state) {
    case 'held': return ''
    case 'sent': return 'Sent'
    // A refused merge says itself what did not happen.
    case 'failed': return merge ? o.error : `Not sent: ${o.error}`
    case 'unsure': return merge ? <Outcome thread={o.thread} url={merge.url} /> : "Couldn't confirm it was sent."
    // With no error and a time, another tab is sending it: stored as waiting.
    case 'waiting': return o.error ? 'Waiting for signal' : o.at ? 'Sending…' : 'Waiting to send'
    case 'sending': return 'Sending…'
  }
}

/** A message's words and the names of its files. */
const said = (o: Outgoing) => [o.text, ...o.files?.map(f => f.name) ?? []].filter(Boolean).join(', ')

/** It waits, and is not on its way: one tried with no error may be in another tab's hands. */
export const cancellable = (o: Outgoing) => o.state === 'waiting' && (!!o.error || !o.at)

/** Every send that waits, was refused or got no answer, wherever it was typed: it stays until it goes, or is cancelled or dismissed. */
export function Unsent({ outbox, nameOf, retry, dismiss }: {
  outbox: Outgoing[]; nameOf: (thread: string) => string
  retry: (out: Outgoing) => void; dismiss: (out: Outgoing) => void
}) {
  return <>{outbox.filter(cancellable).map(o => <div key={o.key} class="unsent sm mute" role="status">
    <span class="sent">To {nameOf(o.thread)}: {said(o)}</span><span>{wordsFor(o)}</span><button class="btn" onClick={() => dismiss(o)}>Cancel</button>
  </div>)}{outbox.filter(o => o.state === 'failed' || o.state === 'unsure').map(o => <div key={o.key} class="unsent sm failed" role="alert">
    <span class="sent">To {nameOf(o.thread)}: {said(o)}</span>
    <span>{wordsFor(o)}</span>
    {/* A tap is made again only where what it acts on is shown. */}
    {!o.command && !o.act && <button class="btn" onClick={() => retry(o)}>Try again</button>}<button class="btn" onClick={() => dismiss(o)}>Dismiss</button>
  </div>)}</>
}
