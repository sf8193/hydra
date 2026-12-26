// The question screen: one session that needs the operator at a time, the longest wait first, with what it said when it asked. The next
// comes by itself after an answer. The same at a desk and on a phone; its keys and its swipe are here too.

import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks'
import { Fragment, type ComponentChildren, type RefObject } from 'preact'
import type { ChatMessage } from '../shared/chat-entry.js'
import { Text } from './chat.js'
import { Held } from './held.js'
import { elsewhere } from './letters.js'
import { PrLinks } from './links.js'
import type { useLive } from './live.js'
import type { useOutbox } from './outbox.js'
import { Eyebrow } from './question.js'
import { unanswered, askedBy } from './store.js'
import { useSwipe } from './swipe.js'
import type { Waiting } from './tree.js'

/** A press this soon after a question came was meant for the one before it. */
const SETTLE_MS = 500

/** A skip holds only for the questions it was made on: a new one brings the session back. */
const skipKey = (w: Waiting) => `${w.id} ${w.asks.join(' ')}`

/** The words a question came with, cut to a few lines until asked for. */
function Said({ message }: { message: ChatMessage }) {
  const [full, setFull] = useState(false), [long, setLong] = useState(false)
  const words = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (full) return
    const seen = new ResizeObserver(() => setLong(words.current!.scrollHeight > words.current!.clientHeight + 1))
    seen.observe(words.current!)
    return () => seen.disconnect()
  }, [full])
  return <section class="reason" aria-label="What it said when it asked">
    <span class="sm mute">What it said when it asked</span>
    <div ref={words} class={full ? 'words' : long ? 'words few cut' : 'words few'}><Text text={message.text} /></div>
    {(long || full) && <button aria-expanded={full} onClick={() => setFull(!full)}>{full ? 'Show less' : 'Show all of it'}</button>}
  </section>
}

export function Turn({ place, queue, stale, unsent, home, leave, next, open, live, outbox, nameOf, controls, later }: {
  /** Whose questions, where the page shows another hydra. */
  place: string
  /** Undefined until the board has been read. */
  queue: Waiting[] | undefined
  /** The last read of the board failed, so an empty queue proves nothing. */
  stale: boolean
  unsent: ComponentChildren
  home: () => void
  /** Back to where this was opened from. */
  leave: () => void
  /** Set here: goes on to the next question. */
  next: RefObject<() => void>
  /** Opens its chat, when hydra still has one. */
  open: (w: Waiting) => (() => void) | undefined
  live: ReturnType<typeof useLive>
  outbox: ReturnType<typeof useOutbox>
  nameOf: (thread: string) => string
  /** The answer box and the restart button for it. */
  controls: (w: Waiting) => ComponentChildren
  /** The button that puts it off. */
  later: (w: Waiting) => ComponentChildren
}) {
  const [skipped, setSkipped] = useState<ReadonlySet<string>>(new Set())
  // The session on screen stays until it is skipped or needs nothing: one that has waited longer must not replace it under the typing.
  const [held, setHeld] = useState<string>()
  const threadOf = (w: Waiting) => live.board?.threadOf(w.id)
  // An answer on its way has answered: its question goes now, not when the board next says so.
  const waiting = queue?.flatMap(w => { const asks = unanswered(outbox.all, threadOf(w), w.asks); return asks.length ? [{ ...w, asks }] : [] })
  const left = waiting?.filter(w => !skipped.has(skipKey(w)))
  const q = left?.find(w => w.id === held) ?? left?.[0]
  const after = left?.find(w => w !== q)
  const key = q && skipKey(q)
  useLayoutEffect(() => setHeld(q?.id), [q?.id])

  // The questions each has had since it last needed nothing, so that one back with its second says so.
  const had = useRef(new Map<string, string[]>())
  if (waiting) had.current = new Map(waiting.map(w => [w.id, [...new Set([...had.current.get(w.id) ?? [], ...w.asks.filter(a => w.answers.includes(a))])]]))
  const all = q ? had.current.get(q.id)! : []

  // A second press of a letter or a tap must not answer the question that has just come.
  const [settled, setSettled] = useState(key)
  useEffect(() => { const wait = setTimeout(() => setSettled(key), SETTLE_MS); return () => clearTimeout(wait) }, [key])
  const early = settled !== undefined && settled !== key

  // The chat on screen and the next one's are read, once a question, and no other.
  const said = q && askedBy(q, live.chats[threadOf(q)!])
  const read = useRef(new Set<string>())
  useEffect(() => {
    for (const w of [q, after]) {
      const to = w && threadOf(w)
      if (!to || read.current.has(skipKey(w))) continue
      read.current.add(skipKey(w))
      live.loadChat(to)
    }
  }, [key, after && skipKey(after)])

  const chat = q && open(q)
  const again = () => setSkipped(new Set())
  const skip = () => q && setSkipped(was => new Set(was).add(skipKey(q)))
  next.current = q ? skip : again
  /** The one skipped last that still waits. */
  const last = [...skipped].findLast(k => waiting?.some(w => skipKey(w) === k))
  const back = last === undefined ? undefined : () => {
    setHeld(waiting!.find(w => skipKey(w) === last)!.id)
    setSkipped(was => { const less = new Set(was); less.delete(last); return less })
  }
  const box = useRef<HTMLDivElement>(null), deck = useRef<HTMLDivElement>(null)
  const onTouchStart = useSwipe(deck, { left: q && skip, right: back })

  const press = useRef((_: KeyboardEvent) => {})
  press.current = e => {
    const typing = elsewhere(e.target) || !!box.current!.closest('[inert]')
    const plain = !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && !e.repeat && !e.isComposing && !e.defaultPrevented
    if (e.key === 'Escape' && plain) {
      // From the reply box, first out of the box.
      if (box.current!.contains(e.target as Node) && (e.target as Element).matches('input')) (e.target as HTMLElement).blur()
      else if (!typing) leave()
      return
    }
    if (typing || !plain) return
    if (e.key === 'Enter') {
      if ((e.target as Element).closest?.('button, a')) return
      e.preventDefault()
      return box.current!.querySelector<HTMLElement>('input.reply')?.focus()
    }
    const to = { s: '.skip', l: '.putoff', o: '.tochat' }[e.key.toLowerCase()]
    if (to) box.current!.querySelector<HTMLElement>(to)?.click()
  }
  useEffect(() => {
    const on = (e: KeyboardEvent) => press.current(e)
    addEventListener('keydown', on)
    return () => removeEventListener('keydown', on)
  }, [])

  /** The last answer tapped, while it is on its way. */
  const tapped = outbox.all.findLast(o => o.act && (o.state === 'held' || o.state === 'sending'))
  const merges = q ? live.data?.merges?.filter(m => m.thread === threadOf(q)).map(m => m.url) : undefined
  return <div class="turn" ref={box} onTouchStart={onTouchStart}>
    <header class="bar">
      <button class="back" aria-label="All sessions" onClick={home}><svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true"><path d="M11 3.5L5.5 9l5.5 5.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" /></svg></button>
      <div class="ttl"><h1>{place}{waiting?.length ? `${waiting.length} need${waiting.length === 1 ? 's' : ''} you` : 'All sessions'}</h1></div>
      <button class="leave sm mute" onClick={leave}><kbd aria-hidden="true">esc</kbd>Leave</button>
    </header>
    {unsent}
    {!waiting || (stale && !q) ? <div class="clear"><p class="mute" role="status">{stale ? "Couldn't read the sessions." : 'Reading the sessions…'}</p></div> : q ? <>
      <div class="deck" ref={deck} key={key}>
        <div class="qa">
          <div class="who"><span class="em" aria-hidden="true">{q.row?.s.emoji}</span><span>{q.name}</span><span class="on sm mute">{q.work}</span><span class="mute sm">{q.row?.s.age}</span></div>
          <section class="ask" data-s={q.mark}><Eyebrow mark={q.mark} />{q.asks.map(a => <>{all.length > 1 && all.includes(a) && <span class="nth sm mute">{all.indexOf(a) + 1} of {all.length}</span>}<h2>{a}</h2></>)}</section>
          {said && <Said message={said} />}
          {q.row && <dl class="ctx"><PrLinks s={q.row.s} but={merges} /></dl>}
        </div>
        <div class="ans" inert={early}>{controls(q)}</div>
      </div>
      <div class="rest">
        <button class="skip" aria-keyshortcuts="s" onClick={skip}><kbd aria-hidden="true">s</kbd>Skip for now</button>
        <Fragment key={key}>{later(q)}</Fragment>
        {chat && <button class="tochat" aria-keyshortcuts="o" onClick={chat}><kbd aria-hidden="true">o</kbd>Open chat</button>}
      </div>
    </> : <div class="clear">
      <h2>{waiting.length ? `You skipped ${waiting.length}` : 'Nothing needs you'}</h2>
      {waiting.length > 0 && <button class="btn pri" onClick={again}>Go through them</button>}
      <button class="btn" onClick={home}>All sessions</button>
    </div>}
    {/* The answer before, while it can be taken back: its question comes back with it. */}
    <div class="undo"><Held nameOf={nameOf} outbox={tapped ? [tapped] : []} undo={o => { outbox.dismiss(o); setHeld(queue?.find(w => threadOf(w) === o.thread)?.id) }} /></div>
  </div>
}
