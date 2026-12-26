// The buttons of a chat's open decision cards. Typing an answer works as before.

import { useRef } from 'preact/hooks'
import type { Act, Card } from '../shared/web-api.js'
import { LETTER_KEYS, useLetters } from './letters.js'
import type { Outgoing } from './store.js'

export function Cards({ cards, asks, outbox, tap, keys }: { /** The chat whose card the letters answer; absent where none do. */ keys?: string; /** The lines above the buttons: a card's own question is not said twice. */ asks: string[]; cards: Card[]; outbox: Outgoing[]; tap: (label: string, act: Act) => void }) {
  // One tap a card: until it is refused or taken back, its buttons are gone.
  const open = cards.filter(c => !outbox.some(o => o.act?.kind === 'answer' && o.act.id === c.id && o.state !== 'failed'))
  // Only the oldest takes letters, and none while a tap is on its way: a second press must not answer the next question.
  const lettered = !!keys && !outbox.some(o => o.act && o.thread === keys && (o.state === 'held' || o.state === 'sending' || o.state === 'waiting'))
  const first = useRef<HTMLDivElement>(null)
  const answer = (c: Card, at: number) => { const o = c.options[at]; if (o) tap(o.label, { kind: 'answer', id: c.id, choice: o.choice }) }
  useLetters(first, lettered && open.length > 0, at => answer(open[0]!, at))
  return <>{open.map((c, n) => <div key={c.id} ref={n ? undefined : first} class="card" role="group" aria-label={c.question}>
    {(asks.length !== 1 || asks[0] !== c.question) && <p class="sm">{c.question}</p>}
    {c.context && <p class="sm">{c.context}</p>}
    <div class="acts">{c.options.map((o, i) => <button key={o.choice} class={o.pick ? 'btn pri' : 'btn'} title={o.pick ? "The session's pick" : undefined}
      aria-keyshortcuts={lettered && !n ? LETTER_KEYS[i] : undefined} onClick={() => answer(c, i)}>{lettered && !n && <kbd aria-hidden="true">{LETTER_KEYS[i]}</kbd>}{o.label}{o.pick && <span class="vh"> (the session's pick)</span>}</button>)}</div>
  </div>)}</>
}
