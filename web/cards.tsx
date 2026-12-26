// The buttons of a chat's open decision cards. Typing an answer works as before.

import type { Act, Card } from '../shared/web-api.js'
import type { Outgoing } from './store.js'

export function Cards({ cards, asks, outbox, tap }: { /** The lines above the buttons: a card's own question is not said twice. */ asks: string[]; cards: Card[]; outbox: Outgoing[]; tap: (label: string, act: Act) => void }) {
  // One tap a card: until it is refused or taken back, its buttons are gone.
  const open = cards.filter(c => !outbox.some(o => o.act?.kind === 'answer' && o.act.id === c.id && o.state !== 'failed'))
  return <>{open.map(c => <div key={c.id} class="card" role="group" aria-label={c.question}>
    {(asks.length !== 1 || asks[0] !== c.question) && <p class="sm">{c.question}</p>}
    {c.context && <p class="sm">{c.context}</p>}
    <div class="acts">{c.options.map(o => <button key={o.choice} class={o.pick ? 'btn pri' : 'btn'} title={o.pick ? "The session's pick" : undefined}
      onClick={() => tap(o.label, { kind: 'answer', id: c.id, choice: o.choice })}>{o.label}{o.pick && <span class="vh"> (the session's pick)</span>}</button>)}</div>
  </div>)}</>
}
