// What a chat's session needs of the operator, above the message box. It is answered by typing, or by a card's buttons (cards.tsx).

import type { ComponentChildren } from 'preact'
import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import { actFace } from '../shared/acts.js'
import type { BoardNeed } from '../shared/home-board.js'
import { Restart, type Fix } from './act.js'

/** Plain reminders, with no card or merge to choose: a slim line each, with its own Later and Done, so it is not taken for a decision with its buttons missing. */
export function Reminder({ items, later }: { items: { text: string; /** The board's line for it, where it lists one. */ line: BoardNeed | undefined; /** Its Later. */ put: ComponentChildren; /** It is put off. */ off: boolean; /** Absent where it would clear nothing. */ done: (() => void) | undefined }[]; /** Every one is put off. */ later: boolean }) {
  return <section class="remind" data-s={later ? 'later' : 'you'} aria-label={later ? CALLED.later : 'Reminder'}>
    <ul>{items.map(({ text, line, put, off, done }) => {
      // Where it is done, ahead of the message that says it. Only a web address is ever a link.
      const url = [line?.direct?.url, line?.moveUrl, line?.url].find(u => u && /^https?:\/\//i.test(u))
      return <li data-s={off ? 'later' : 'you'}><b>{actFace(line?.act, '')?.label ?? (off ? CALLED.later : 'Reminder')}</b>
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

/** On a phone each question folds to two lines (layout.css). Its caller keys it by the questions, so new ones start folded. */
export function Question({ asks, call, stuck, later, fix, children }: { /** A card or a merge here is for the operator to choose. */ call: boolean; /** Every question here is put off. */ later?: boolean; children?: ComponentChildren; asks: string[]; stuck: boolean; /** Main's: every other session is restarted from Home, or by writing to it. */ fix: Fix | undefined }) {
  const [full, setFull] = useState(false)
  /** Folding cut some words, so there is something to unfold. */
  const [long, setLong] = useState(false)
  const box = useRef<HTMLElement>(null)
  useLayoutEffect(() => {
    if (full) return
    const measure = () => setLong([...box.current!.querySelectorAll('h2, p, .about')].some(h => h.scrollHeight > h.clientHeight + 1))
    measure()
    const resized = new ResizeObserver(measure)
    resized.observe(box.current!)
    return () => resized.disconnect()
  }, [full])
  const mark = stuck ? 'stuck' : later ? 'later' : 'you'
  // With a phone's keyboard up this is one line: a tap on it puts the keyboard away and opens the whole. Its answers are hidden until then,
  // so the same tap cannot choose one.
  const keyboardUp = () => document.documentElement.hasAttribute('data-keyboard')
  const putAway = () => (document.activeElement as HTMLElement).blur()
  const openUp = (e: MouseEvent) => {
    // A button does its own thing: the click reaches here after it, when "Show less" has already folded the card.
    if (full || !keyboardUp() || (e.target as Element).closest('button, input')) return
    putAway()
    setFull(true)
  }
  return <section ref={box} class={`ask pin${long ? ' long' : ''}${full ? ' full' : ''}`} data-s={mark} aria-label={calledAs(mark, call)} onClick={openUp}>
    <div><Eyebrow mark={mark} call={call} />{asks.map(a => <h2>{a}</h2>)}</div>
    {fix && <Restart fix={fix} />}
    {children}
    <div class="acts"><button class="btn unfold" aria-expanded={full} onClick={() => { if (!full && keyboardUp()) putAway(); setFull(!full) }}>{full ? 'Show less' : 'Read and answer'}</button></div>
  </section>
}
