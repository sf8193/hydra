// What a chat's session needs of the operator, above the message box. It is answered by typing, or by a card's buttons (cards.tsx).

import type { ComponentChildren } from 'preact'
import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import { actFace } from '../shared/acts.js'
import { nowMs } from '../shared/clock.js'
import type { BoardNeed } from '../shared/home-board.js'
import type { ProjectedAsk } from '../shared/project-board.js'
import { Restart, type Fix } from './act.js'
import { Asked, Others, SETTLE_MS, type Deck } from './cards.js'

/** What kind of act a line is, in the words drawn ahead of it. Something to do says it in its own words. */
export const needVerb = (line: BoardNeed | undefined, ask: ProjectedAsk | undefined): string | undefined =>
  actFace(line?.act, '')?.label ?? (ask?.kind !== 'item' ? undefined : { answer: 'Answer', merge: 'Merge PR', do: undefined }[ask.ask])
/** Where a line is done, ahead of the message that says it. Only a web address is ever a link. */
export const needUrl = (line: BoardNeed | undefined): string | undefined => [line?.direct?.url, line?.moveUrl, line?.url].find(u => u && /^https?:\/\//i.test(u))

/** Plain reminders, with no card or merge to choose: a slim line each, with its own Later and Done, so it is not taken for a decision with its buttons missing. */
export function Reminder({ items, later }: { items: { text: string; /** The board's line for it, where it lists one. */ line: BoardNeed | undefined; verb: string | undefined; /** Its Later. */ put: ComponentChildren; /** It is put off. */ off: boolean; /** Absent where it would clear nothing. */ done: (() => void) | undefined }[]; /** Every one is put off. */ later: boolean }) {
  return <section class="remind" data-s={later ? 'later' : 'you'} aria-label={later ? CALLED.later : 'Reminder'}>
    <ul>{items.map(({ text, line, verb, put, off, done }) => {
      const url = needUrl(line)
      return <li data-s={off ? 'later' : 'you'}><b>{verb ?? (off ? CALLED.later : 'Reminder')}</b>
        {url ? <a href={url} target="_blank" rel="noreferrer noopener"><span>{text}</span> <span aria-hidden="true">↗</span></a> : <span>{text}</span>}
        <div class="ends">{put}{done && <button class="btn" aria-label={`Done: ${text}`} onClick={done}>Done</button>}</div></li>
    })}</ul>
  </section>
}

/** What a question's card is, over its words. */
const CALLED = { you: 'Needs your call', stuck: 'Stuck', later: 'Put off' }
/** With no card or merge to choose, what waits on the operator is something to do, not a call. */
const calledAs = (mark: keyof typeof CALLED, call: boolean): string => mark === 'you' && !call ? 'Action needed' : CALLED[mark]
export const Eyebrow = ({ mark, call }: { mark: keyof typeof CALLED; call: boolean }) => <span class="eyebrow">{calledAs(mark, call)}</span>

/** On a phone each question folds to two lines; under a card only its context folds, to three (layout.css). New ones start folded. */
export function Question({ deck, asks, call, stuck, later, fix, min, setMin, children }: { /** It is one line, until the operator opens it. */ min: boolean; setMin: (on: boolean) => void; /** A card or a merge here is for the operator to choose. */ call: boolean; /** Every question here is put off. */ later?: boolean; children?: ComponentChildren; /** The card to answer. */ deck: Deck | undefined; /** What waits, without what the cards ask. */ asks: string[]; stuck: boolean; /** Main's: every other session is restarted from Home, or by writing to it. */ fix: Fix | undefined }) {
  const showing = deck?.card.id ?? asks.join('\n')
  /** The card, or the questions, it was unfolded on, so the next one starts folded. */
  const [fullOn, setFullOn] = useState<string>()
  const full = !min && fullOn === showing, setFull = (on: boolean) => setFullOn(on ? showing : undefined)
  /** Folding cut some words, so there is something to unfold. */
  const [long, setLong] = useState(false)
  const box = useRef<HTMLElement>(null), toggle = useRef<HTMLButtonElement>(null)
  // Read before its buttons are hidden: with them the focus would fall to the page.
  const focused = !!box.current?.contains(document.activeElement)
  /** When the minimized card was opened, by a tap or by what is new: its answers come up under the finger, so a tap meant for the line presses none. */
  const shownAt = useRef(0)
  useLayoutEffect(() => {
    if (!min) return
    setFullOn(undefined)
    if (focused) toggle.current?.focus()
    return () => { shownAt.current = nowMs() }
  }, [min])
  useLayoutEffect(() => {
    if (full || min) return
    const measure = () => setLong([...box.current!.querySelectorAll('h2, p, .about')].some(h => h.scrollHeight > h.clientHeight + 1))
    measure()
    const resized = new ResizeObserver(measure)
    resized.observe(box.current!)
    return () => resized.disconnect()
  }, [full, min, showing])
  const mark = stuck ? 'stuck' : later ? 'later' : 'you'
  // With a phone's keyboard up this is one line: a tap on it puts the keyboard away and opens the whole. Its answers are hidden until then,
  // so the same tap cannot choose one.
  const keyboardUp = () => document.documentElement.hasAttribute('data-keyboard')
  const putAway = () => (document.activeElement as HTMLElement).blur()
  const show = () => { if (keyboardUp()) putAway(); setMin(false) }
  const settle = (e: MouseEvent) => { if (nowMs() - shownAt.current < SETTLE_MS && (e.target as Element).closest('.btn, .cardnav, a')) { e.preventDefault(); e.stopPropagation() } }
  const openUp = (e: MouseEvent) => {
    // A button does its own thing: the click reaches here after it, when "Show less" has already folded the card.
    if ((e.target as Element).closest('button, input')) return
    if (min) return show()
    if (full || !keyboardUp()) return
    putAway()
    setFull(true)
  }
  const unfold = <div class="acts"><button class="btn unfold" aria-expanded={full} onClick={() => { if (!full && keyboardUp()) putAway(); setFull(!full) }}>{full ? 'Show less' : deck ? 'Show more' : 'Read and answer'}</button></div>
  /** What else waits, which one line has no room to say. */
  const others = asks.length - (deck ? 0 : 1)
  const hide = <>{min && others > 0 && <span class="sm mute">+{others}</span>}<button ref={toggle} class="hide" aria-label={min ? 'Show question' : 'Hide question'} aria-expanded={!min} onClick={min ? show : () => setMin(true)}>{min ? 'Show' : 'Hide'}</button></>
  return <section ref={box} class={`ask pin${min ? ' min' : ''}${long ? ' long' : ''}${full ? ' full' : ''}`} data-s={mark} aria-label={calledAs(mark, call)} onClickCapture={settle} onClick={openUp}>
    <div>{deck ? <Asked deck={deck} end={hide}><Eyebrow mark={mark} call={call} /></Asked> : <><div class="asked"><Eyebrow mark={mark} call={call} />{hide}</div>{asks.map(a => <h2>{a}</h2>)}</>}</div>
    {/* By the words it unfolds. */}
    {deck && unfold}
    {fix && <Restart fix={fix} />}
    {children}
    {/* What is stuck is never only counted. */}
    {deck && <Others asks={asks} open={stuck} />}
    {!deck && unfold}
  </section>
}
