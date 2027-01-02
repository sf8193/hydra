// The question screen: one session that needs the operator at a time, the longest wait first, with what it said when it asked. The next
// comes by itself after an answer. The same at a desk and on a phone; its keys are here, its swipe is in swipe.ts.

import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks'
import { Fragment, type ComponentChildren } from 'preact'
import type { ChatMessage } from '../shared/chat-entry.js'
import { Asked, Others, SETTLE_MS, type Deck } from './cards.js'
import { Text } from './markdown.js'
import { Files } from './files.js'
import { asksQuestions, commandOf } from './finder.js'
import { Held } from './held.js'
import { elsewhere } from './letters.js'
import { ContextLinks } from './links.js'
import type { useLive } from './live.js'
import type { useOutbox } from './outbox.js'
import { Over } from './preview.js'
import { Eyebrow, needUrl, needVerb } from './question.js'
import { useHasDraft, type ReaderHandle } from './reader.js'
import { answeredCards, askedBy, latestFromSession, unanswered, type Outgoing } from './store.js'
import { useSwipe } from './swipe.js'
import { OpenPreview } from './to-preview.js'
import type { AskLine } from '../shared/waiting.js'
import { answerIds } from './board.js'
import type { Waiting } from './tree.js'

/** A session with the questions it has now: a new one makes it another, so a skipped session comes back with it. One asked in other words is the same. */
const questionsKey = (w: Waiting) => `${w.id} ${w.asks.map(a => a.id).join(' ')}`

/** The words a question came with (`label` says whose they are, and when), cut to a few lines until asked for, and its files. */
function Said({ thread, message, label }: { thread: string; message: ChatMessage; label: string }) {
  const [full, setFull] = useState(false), [long, setLong] = useState(false)
  const words = useRef<HTMLDivElement>(null)
  /** The file open in Preview, by its place in the message. */
  const [over, setOver] = useState<number>()
  useLayoutEffect(() => {
    if (full) return
    const seen = new ResizeObserver(() => setLong(words.current!.scrollHeight > words.current!.clientHeight + 1))
    seen.observe(words.current!)
    return () => seen.disconnect()
  }, [full])
  return <section class="reason" aria-label={label}>
    <span class="sm mute">{label}</span>
    <div ref={words} class={full ? 'words' : long ? 'words few cut' : 'words few'}><Text text={message.text} /></div>
    {(long || full) && <button aria-expanded={full} onClick={() => setFull(!full)}>{full ? 'Show less' : 'Show all of it'}</button>}
    <OpenPreview.Provider value={(_, i) => setOver(i)}><Files thread={thread} message={message} /></OpenPreview.Provider>
    {over !== undefined && <Over thread={thread} message={message} index={over} close={() => setOver(undefined)} />}
  </section>
}

export function Turn({ place, queue, stale, unsent, home, leave, open, live, outbox, nameOf, reader, controls, deckOf, later, done }: {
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
  /** Opens its chat, when hydra still has one. */
  open: (w: Waiting) => (() => void) | undefined
  live: ReturnType<typeof useLive>
  outbox: ReturnType<typeof useOutbox>
  nameOf: (thread: string) => string
  /** Holds drafts so a closed question advances as soon as its box clears, even offline. */
  reader: ReaderHandle
  /** The answers, the box and the restart button for it. `deck`: its cards, as its heading has them. `early`: a press on one was meant for what was there before. `closed`: its chat, once nothing waits there: only the box. */
  controls: (w: Waiting, deck: Deck | undefined, early: boolean, closed: string | undefined) => ComponentChildren
  /** Its open decision cards. */
  deckOf: (w: Waiting) => Deck | undefined
  /** The button that puts it off. */
  later: (w: Waiting, deck: Deck | undefined) => ComponentChildren
  /** Clears its plain reminders; absent where it would clear nothing. */
  done: (w: Waiting) => (() => void) | undefined
}) {
  const [skipped, setSkipped] = useState<ReadonlySet<string>>(new Set())
  // The session on screen stays until it is skipped or needs nothing: one that has waited longer must not replace it under the typing.
  const [held, setHeld] = useState<string>()
  const threadOf = (w: Waiting) => live.board?.threadOf(w.id)
  // An answer on its way has answered: its question goes now, not when the board next says so.
  const answering = answeredCards(outbox.all)
  const waiting = queue?.flatMap(w => { const asks = unanswered(outbox.all, threadOf(w), live.board!.withoutTapped(w, answering)); return asks.length ? [{ ...w, asks }] : [] })
  const left = waiting?.filter(w => !skipped.has(questionsKey(w)))
  // Nor may one take its place because its question closed elsewhere: words half typed would go on as keys.
  const box = useRef<HTMLDivElement>(null), deck = useRef<HTMLDivElement>(null), shown = useRef<{ w: Waiting; thread: string | undefined } | undefined>(undefined)
  const [, redraw] = useState(0)
  const writing = !!document.activeElement?.matches('.turn input.reply')
  const was = shown.current
  const heldThread = writing && was?.thread && waiting?.every(w => w.id !== was.w.id) ? was.thread : undefined
  const closed = useHasDraft(reader, heldThread) ? heldThread : undefined
  const q = closed ? was!.w : left?.find(w => w.id === held) ?? left?.[0]
  /** Its chat; as it was, for one that closed: the board may no longer say. */
  const chatOf = closed ?? (q && threadOf(q))
  shown.current = q && { w: q, thread: chatOf }
  const after = left?.find(w => w !== q)
  const key = q && questionsKey(q)
  useLayoutEffect(() => setHeld(q?.id), [q?.id])

  // The questions each has had since it last needed nothing, so that one back with its second says so.
  const had = useRef(new Map<string, string[]>())
  if (waiting) had.current = new Map(waiting.map(w => [w.id, [...new Set([...had.current.get(w.id) ?? [], ...answerIds(w)])]]))
  const all = (q && had.current.get(q.id)) ?? []

  const stack = q && !closed ? deckOf(q) : undefined
  const exact = q && askedBy(live.board!.askedWith(q, stack?.card.id), live.chats[chatOf!])
  // Not for a guest: the chat's last words are its host's.
  const said = exact ?? (q && live.board!.owns(q.id) ? latestFromSession(live.chats[chatOf!], q.id) : undefined)

  // A second press of a letter or a tap must not answer the question that has just come.
  const cards = stack?.open.map(c => c.id).join()
  const [early, setEarly] = useState(false), [moved, setMoved] = useState(0), opened = useRef(false)
  useLayoutEffect(() => {
    if (!opened.current) return void (opened.current = true)
    setEarly(true)
    const wait = setTimeout(() => setEarly(false), SETTLE_MS)
    return () => clearTimeout(wait)
  }, [key, cards, said?.id, moved])
  // Nor one that lands where a button was: a merge's facts and the reason come later than their question, and move the buttons.
  useEffect(() => {
    if (!deck.current) return
    let first = true
    const sized = new ResizeObserver(() => { if (!first) setMoved(n => n + 1); first = false })
    for (const part of deck.current.children) sized.observe(part)
    return () => sized.disconnect()
  }, [key])

  // The chat on screen is kept read, as an open one is, and the next one's is read ahead of it; no other.
  const chatToRead = (w: Waiting | undefined) => w && live.board!.owns(w.id) ? threadOf(w) : undefined
  const now = chatToRead(q), next = chatToRead(after)
  useEffect(() => { live.look(now); return () => live.look(undefined) }, [now])
  useEffect(() => { if (next) live.prefetch(next) }, [key, next, after && questionsKey(after)])

  const nth = (ask: string | undefined) => all.length > 1 && ask !== undefined && all.includes(ask) && <span class="nth sm mute">{all.indexOf(ask) + 1} of {all.length}</span>
  /** The board's words for the card on screen, where it is counted among `all`. */
  const cardAsk = stack && live.board!.askedByCard(chatOf!, stack.card.id).find(a => all.includes(a))
  const eyebrow = q && <Eyebrow mark={q.mark} call={!!live.board?.callIn(chatOf!)} />
  const chat = q && open(q), clear = !closed && q && done(q)
  const again = () => setSkipped(new Set())
  /** Out of the reply box, where it has the focus. */
  const leaveBox = () => { if (document.activeElement?.matches('.turn input.reply')) (document.activeElement as HTMLElement).blur() }
  // Out of the box first, which an iPhone leaves its focus: one that closed is held only by it.
  const skip = () => { leaveBox(); if (closed) redraw(n => n + 1); else if (q) setSkipped(was => new Set(was).add(questionsKey(q))) }
  /** The one skipped last that still waits. */
  const last = [...skipped].reverse().flatMap(k => waiting?.find(w => questionsKey(w) === k) ?? [])[0]
  const back = last && (() => {
    setHeld(last.id)
    setSkipped(was => { const less = new Set(was); less.delete(questionsKey(last)); return less })
  })
  const onTouchStart = useSwipe(deck, { left: q && skip, right: back })

  const press = useRef((_: KeyboardEvent) => {})
  press.current = e => {
    // Heard while typing too: the draft stays with its chat.
    if (asksQuestions(commandOf(e)) && !document.querySelector('dialog[open]')) {
      e.preventDefault()
      // A key held down skips one question, not every one.
      if (!e.repeat) void (q ? skip() : again())
      return
    }
    // Still typing what was meant for the one before.
    if (early) setMoved(n => n + 1)
    const typing = elsewhere(e.target) || !!box.current!.closest('[inert]')
    const plain = !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && !e.repeat && !e.isComposing && !e.defaultPrevented
    if (e.key === 'Escape' && plain) {
      // From the reply box, first out of the box.
      if ((e.target as Element).matches?.('.turn input.reply')) leaveBox()
      else if (!typing) leave()
      return
    }
    if (typing || !plain) return
    if (e.key === 'Enter') {
      if ((e.target as Element).closest?.('button, a')) return
      e.preventDefault()
      return box.current!.querySelector<HTMLElement>('input.reply')?.focus()
    }
    if (/^[slod]$/i.test(e.key)) box.current!.querySelector<HTMLElement>(`.rest [aria-keyshortcuts=${e.key.toLowerCase()}]`)?.click()
  }
  // Off with the screen itself: a key right after it left finds nothing here.
  useLayoutEffect(() => {
    const on = (e: KeyboardEvent) => press.current(e)
    addEventListener('keydown', on)
    return () => removeEventListener('keydown', on)
  }, [])

  /** The last answer tapped, while it is on its way; before it a merge, which nothing takes back later. */
  const going = outbox.all.filter(o => o.act && (o.state === 'held' || o.state === 'sending'))
  const tapped = going.findLast(o => o.act!.kind === 'merge') ?? going.at(-1)
  /** Takes it back, and returns to the session it was for. */
  const undo = (o: Outgoing) => {
    outbox.dismiss(o)
    // A kept tap is drawn before the board is read.
    const asks = o.act?.kind === 'answer' ? live.board?.askedByCard(o.thread, o.act.id) : o.asks
    const there = queue?.filter(w => threadOf(w) === o.thread) ?? []
    setHeld((there.find(w => w.asks.some(a => asks?.includes(a.id))) ?? there[0])?.id)
  }
  // Not a guest's: no merge is drawn under it, so its links stay.
  const merges = q && live.board!.owns(q.id) ? live.board!.mergesIn(chatOf!).map(a => a.prUrl) : undefined
  /** What is asked apart from the card on screen. */
  const beside = !q ? [] : stack ? live.board!.besideCards(q) : q.asks
  const worded = (a: AskLine) => { const verb = needVerb(a.need, live.board!.askOf(a)); return <>{verb && <><span class="act">{verb}</span> </>}{a.text}</> }
  // Not where another card's is done.
  const urls = [...stack ? live.board!.linesOf(q!, stack.card.id) : [], ...beside].flatMap(a => a.state ? [] : needUrl(a.need) ?? [])
  return <div class="turn" ref={box} onTouchStart={e => { e.stopPropagation(); onTouchStart(e) }}>
    <header class="bar">
      <button class="back" aria-label="All sessions" onClick={home}><svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true"><path d="M11 3.5L5.5 9l5.5 5.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" /></svg></button>
      <div class="ttl"><h1>{place}{waiting?.length ? `${waiting.length} need${waiting.length === 1 ? 's' : ''} you` : 'All sessions'}</h1></div>
      <button class="leave sm mute" onClick={leave}><kbd aria-hidden="true">esc</kbd>Leave</button>
    </header>
    {unsent}
    {!waiting || (stale && !q) ? <div class="clear"><p class="mute" role="status">{stale ? "Couldn't read the sessions." : 'Reading the sessions…'}</p></div> : q ? <>
      <div class="deck" ref={deck} key={q.id}>
        {/* Nor the second tap of one that closed a viewer. */}
        <div class="qa" key={key} onCloseCapture={() => setMoved(n => n + 1)}>
          <div class="who"><span class="em" aria-hidden="true">{q.row?.s.emoji}</span><span>{q.name}</span><span class="on sm mute">{q.work}</span><span class="mute sm">{q.row?.s.age}</span></div>
          <section class="ask" data-s={q.mark}>{stack ? <><Asked deck={stack}>{eyebrow}{stack.open.length === 1 && nth(cardAsk)}</Asked><Others asks={beside.map(worded)} open={q.mark === 'stuck'} /></>
            : <>{eyebrow}{beside.map(a => <>{nth(a.id)}<h2>{worded(a)}</h2></>)}</>}</section>
          {/* By the message: a viewer left open, or scripts let run, must not pass to another's file. */}
          {said && <Said key={said.id} thread={chatOf!} message={said} label={exact ? 'What it said when it asked' : `Latest from ${q.name}`} />}
          <ContextLinks s={q.row?.s} urls={urls} merges={merges} />
        </div>
        {/* Not by its questions: a new one must not take the box from under the typing. */}
        <div class="ans" onFocusOut={() => redraw(n => n + 1)}
          // An answer tapped is no typing on, though an iPhone leaves the box its focus.
          onClickCapture={e => { if ((e.target as Element).closest('.picks button')) leaveBox() }}>
          {closed && <p class="sm mute" role="status">This no longer waits. What you send still goes to {q.name}.</p>}
          {controls(q, stack, early, closed)}
        </div>
      </div>
      <div class="rest" key={`rest ${q.id}`}>
        <button aria-keyshortcuts="s" onClick={skip}><kbd aria-hidden="true">s</kbd>Skip for now</button>
        {/* Not while early: the second of a double press must not clear the next one's. */}
        {clear && <button aria-keyshortcuts="d" onClick={() => { if (early) return; leaveBox(); clear() }}><kbd aria-hidden="true">d</kbd>Done</button>}
        <Fragment key={key}>{later(q, stack)}</Fragment>
        {chat && <button class="tochat" aria-keyshortcuts="o" onClick={chat}><kbd aria-hidden="true">o</kbd>Open chat</button>}
      </div>
    </> : <div class="clear">
      <h2>{waiting.length ? `You skipped ${waiting.length}` : 'Nothing needs you'}</h2>
      {waiting.length > 0 && <button class="btn pri" onClick={again}>Go through them</button>}
      <button class="btn" onClick={home}>All sessions</button>
    </div>}
    {/* The answer before, while it can be taken back: its question comes back with it. */}
    <div class="undo"><Held nameOf={nameOf} outbox={tapped ? [tapped] : []} undo={undo} /></div>
  </div>
}
