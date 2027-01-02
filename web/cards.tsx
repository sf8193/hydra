// A chat's open decision cards, one on screen at a time. Typing an answer works as before.

import type { ComponentChildren, RefObject } from 'preact'
import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import { nowMs } from '../shared/clock.js'
import type { Act, Card } from '../shared/web-api.js'
import { useLetters } from './letters.js'

/** A press this soon after a question came was meant for the one before it. */
export const SETTLE_MS = 500

/** The card last on screen in a chat, and the ones ahead of it. `chosen`: the operator stepped to it, or took its answer back; otherwise it came up by itself. */
export type Spot = { id: string; before: string[]; chosen: boolean }
const spotOn = (cards: readonly Card[], id: string, chosen: boolean): Spot => ({ id, before: cards.slice(0, cards.findIndex(c => c.id === id)).map(c => c.id), chosen })

/** The card on screen: the last one while it is open, so one closed elsewhere, or back unanswered, moves nothing under a finger; else the next after it. */
export const cardAt = (open: Card[], spot: Pick<Spot, 'id' | 'before'> | undefined): Card | undefined =>
  open.find(c => c.id === spot?.id) ?? open.find(c => !spot?.before.includes(c.id)) ?? open.at(-1)

export type Deck = {
  card: Card
  /** Its place in `open`, from 0. */
  at: number
  open: Card[]
  chosen: Spot['chosen']
  /** Letters answer it. */
  lettered: boolean
  /** Goes round at either end. */
  step: (by: 1 | -1) => void
  answer: (o: Card['options'][number]) => void
  /** Its question, which takes the focus its buttons had. */
  heading: RefObject<HTMLHeadingElement | null>
}

/** Keeps each chat's place among its cards, whatever screen shows them. */
export function useDecks() {
  const spots = useRef<Record<string, Spot>>({}), heading = useRef<HTMLHeadingElement>(null)
  const [, redraw] = useState(0)
  /** The operator asked for this card: it is next on screen, once it is open. */
  const choose = (thread: string, cards: readonly Card[], id: string) => {
    // Closed while its answer waited to go.
    if (!cards.some(c => c.id === id)) return
    spots.current[thread] = spotOn(cards, id, true)
    redraw(n => n + 1)
  }
  const deckOf = (thread: string, open: Card[], lettered: boolean, tap: (label: string, act: Act) => void): Deck | undefined => {
    const spot = spots.current[thread], card = cardAt(open, spot)
    if (!card) return undefined
    const at = open.indexOf(card), chosen = spot?.id === card.id && spot.chosen
    // Whatever is drawn holds the screen from here on.
    spots.current[thread] = spotOn(open, card.id, chosen)
    return {
      card, at, open, lettered, chosen, heading,
      step: by => choose(thread, open, open[(at + by + open.length) % open.length]!.id),
      answer: o => tap(o.label, { kind: 'answer', id: card.id, choice: o.choice }),
    }
  }
  return { deckOf, choose }
}

const Arrow = ({ label, d, go }: { label: string; d: string; go: () => void }) =>
  <button aria-label={label} onClick={go}><svg width="16" height="16" viewBox="0 0 18 18" aria-hidden="true"><path d={d} fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" /></svg></button>

/** The card on screen: which it is and the way to the others, on the line that `children` starts and `end` closes, then its question and context. */
export function Asked({ deck, children, end }: { deck: Deck; children?: ComponentChildren; end?: ComponentChildren }) {
  return <>
    <div class="asked">{children}{deck.open.length > 1 && <div class="cardnav" role="group" aria-label="Decisions">
      <Arrow label="Previous decision" d="M11 3.5L5.5 9l5.5 5.5" go={() => deck.step(-1)} />
      <span aria-live="polite">{deck.at + 1} of {deck.open.length}</span>
      <Arrow label="Next decision" d="M7 3.5L12.5 9 7 14.5" go={() => deck.step(1)} />
    </div>}{end}</div>
    {/* Said when it changes: the count alone does not say what is asked now. */}
    <h2 ref={deck.heading} tabIndex={-1} aria-live="polite">{deck.card.question}</h2>
    {deck.card.context && <p class="context sm mute">{deck.card.context}</p>}
  </>
}

/** What else waits in the chat, folded to a line so it is not taken for the card's question. */
export const Others = ({ asks, open }: { asks: ComponentChildren[]; open?: boolean }) => asks.length > 0 &&
  <details class="others sm" open={open}><summary>+ {asks.length} other item{asks.length > 1 && 's'}</summary><ul>{asks.map(a => <li>{a}</li>)}</ul></details>

/** The card's buttons; its question is over them (Asked). */
export function CardAnswers({ deck: { card, chosen, lettered, answer, heading } }: { deck: Deck }) {
  const box = useRef<HTMLDivElement>(null)
  /** When an answer was last pressed, or a card came up by itself under the finger. A ref: a second press can come before the next draw. */
  const settling = useRef(0), was = useRef(card.id)
  // Read before the buttons go: with them the focus would fall to the page. To the question, where Enter answers nothing.
  const focused = !!box.current?.contains(document.activeElement)
  useLayoutEffect(() => {
    if (was.current !== card.id) {
      settling.current = chosen ? 0 : nowMs()
      if (focused) heading.current?.focus()
    }
    was.current = card.id
  }, [card.id])
  const press = (choice: string) => {
    const o = card.options.find(o => o.choice === choice)
    if (!o || nowMs() - settling.current < SETTLE_MS) return
    settling.current = nowMs()
    answer(o)
  }
  useLetters(box, lettered, press)
  return <div key={card.id} ref={box} class="card" role="group" aria-label={card.question}>
    <div class="acts">{card.options.map(o => <button key={o.choice} class={o.pick ? 'btn pri' : 'btn'} title={o.pick ? "The session's pick" : undefined}
      aria-keyshortcuts={lettered ? o.choice : undefined} onClick={() => press(o.choice)}>{lettered && <kbd aria-hidden="true">{o.choice}</kbd>}<span>{o.label}</span>{o.pick && <><span class="pick" aria-hidden="true">pick</span><span class="vh"> (the session's pick)</span></>}</button>)}</div>
  </div>
}
