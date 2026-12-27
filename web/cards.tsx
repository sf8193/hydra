// The buttons of a chat's open decision cards. Typing an answer works as before.

import { useRef } from 'preact/hooks'
import type { Act, Card } from '../shared/web-api.js'
import { useLetters } from './letters.js'
import type { Outgoing } from './store.js'

export function Cards({ cards, asks, outbox, tap, lettersFor }: { /** The chat whose card the letters answer; absent where none do. */ lettersFor?: string; /** The lines above the buttons: a card's own question is not said twice. */ asks: string[]; cards: Card[]; outbox: Outgoing[]; tap: (label: string, act: Act) => void }) {
  // One tap a card: until it is refused or taken back, its buttons are gone.
  const open = cards.filter(c => !outbox.some(o => o.act?.kind === 'answer' && o.act.id === c.id && o.state !== 'failed'))
  // Only the oldest takes letters, and none while a tap is on its way: a second press must not answer the next question.
  const lettered = !!lettersFor && !outbox.some(o => o.act && o.thread === lettersFor && (o.state === 'held' || o.state === 'sending' || o.state === 'waiting'))
  const first = useRef<HTMLDivElement>(null)
  const answer = (c: Card, letter: string) => { const o = c.options.find(o => o.choice === letter); if (o) tap(o.label, { kind: 'answer', id: c.id, choice: o.choice }) }
  useLetters(first, lettered && open.length > 0, letter => answer(open[0]!, letter))
  return <>{open.map((c, n) => <div key={c.id} ref={n ? undefined : first} class="card" role="group" aria-label={c.question}>
    {/* With two cards each says its question, or nothing tells their buttons apart. */}
    {(cards.length > 1 || !asks.includes(c.question)) && <p class="sm">{c.question}</p>}
    {c.context && <p class="sm">{c.context}</p>}
    <div class="acts">{c.options.map(o => <button key={o.choice} class={o.pick ? 'btn pri' : 'btn'} title={o.pick ? "The session's pick" : undefined}
      aria-keyshortcuts={lettered && !n ? o.choice : undefined} onClick={() => answer(c, o.choice)}>{lettered && !n && <kbd aria-hidden="true">{o.choice}</kbd>}<span>{o.label}</span>{o.pick && <><span class="pick" aria-hidden="true">pick</span><span class="vh"> (the session's pick)</span></>}</button>)}</div>
  </div>)}</>
}
