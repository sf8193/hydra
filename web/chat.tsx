// One chat: the messages, oldest first, and the box to write in.

import { Fragment, type ComponentChildren } from 'preact'
import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks'
import { citedIn } from '../shared/cited.js'
import { nowDate, nowMs } from '../shared/clock.js'
import { formatDuration } from '../shared/duration.js'
import { waitClock } from '../shared/wait-text.js'
import type { ChatResponse } from '../shared/web-api.js'
import { Cited } from './cited.js'
import { cancellable, Go, wordsFor } from './act.js'
import { Quick, useSuggest } from './suggest.js'
import { Attach, Files, HeldFiles, takePasted, useDrop, useHeld } from './files.js'
import { elsewhere, NO_REFS, type ChatRefs } from './chatrefs.js'
import { Copy } from './copy.js'
import { ForkHere } from './fork.js'
import { chatScreen, useHydra } from './hydra.js'
import { touch } from './keyboard.js'
import { Text } from './markdown.js'
import { appendWords, Mic } from './mic.js'
import { OtherDraft, useDraft, type ReaderHandle } from './reader.js'
import { useNewLine } from './seen.js'
import { atWork, DEFAULT_WINDOW, isAtWork, timeline, unshown, whyStopped, WINDOW_STEP, windowItems, type Chat, type Entry, type Outgoing } from './store.js'
import { Work } from './work.js'

/** How far a finger goes down the messages before the keyboard closes. Past AT_END_PX, so a reader on the way up is not sent back to the end. */
const DRAG_PX = 56
/** What a tap on has its own use for, so the keyboard stays. */
const TAPPABLE = 'a, button, summary, img, video, input, label'
/** How far from the end still counts as reading the end. */
export const AT_END_PX = 40
/** How near the top of what is drawn a reader gets before more is drawn. */
const NEAR_TOP_PX = 120
/** How long the log must not scroll, with no finger on it, before more is drawn. */
const SCROLL_SETTLE_MS = 150
/** How lately a message must have been sent to fade in: one read after a time away, or after the connection dropped, is older. */
const FRESH_MS = 10_000
/** Calm refresh step while more than a minute remains; final minute ticks live each second. */
const WAIT_TICK_MS = 15_000, MINUTE_MS = 60_000, SECOND_MS = 1000

/** Milliseconds until the next render: 15s until the 60s mark, whole-second aligned for <= 60s, undefined once due. */
export const nextWaitDelay = (left: number): number | undefined =>
  left <= 0 ? undefined : left <= MINUTE_MS ? (left % SECOND_MS || SECOND_MS) : Math.min(WAIT_TICK_MS, left - MINUTE_MS)

/** One quiet countdown line for a thread's active `wait_for` reminder. Pure. */
export function waitCountdown(wait: NonNullable<ChatResponse['wait']>, now = nowMs()): string {
  const left = wait.at - now
  const tail = wait.why ? ` — ${wait.why}` : ''
  if (left <= 0) return `Checking…${tail}`
  // Switch to seconds at 59s so ceil(left/1000) never flashes "60s" after "1m".
  const rem = left <= MINUTE_MS - SECOND_MS ? `${Math.ceil(left / SECOND_MS)}s` : formatDuration(Math.ceil(left / MINUTE_MS) * MINUTE_MS)
  return `in ${rem} (${waitClock(wait.at, now)})${tail}`
}

/** Decorative clock mark (≈1.1px rendered stroke at 13px; size owned in chat.css). */
const WAIT_CLOCK = <svg viewBox="0 0 18 18" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="9" cy="9" r="6.75" /><path d="M9 5V9h3.5" /></svg>

/** Owns the countdown timer so ticks re-render only this line and notify the parent once when due. */
function WaitNote({ wait, onDue }: { wait: NonNullable<ChatResponse['wait']>; onDue: (at: number) => void }) {
  const [tick, setTick] = useState(0)
  const now = nowMs(), due = wait.at <= now
  useEffect(() => {
    if (due) { onDue(wait.at); return }
    const id = setTimeout(() => setTick(n => n + 1), nextWaitDelay(wait.at - nowMs()) ?? 0)
    return () => clearTimeout(id)
  }, [wait.at, due, tick])
  return <div class="m mute sm wait-note">{WAIT_CLOCK}<span>{waitCountdown(wait, now)}</span></div>
}

/** The first line's plain words, for a folded message. */
const gist = (text: string) => text.trim().split('\n')[0]!.replace(/[*_`#>]/g, '')

/** When a message was sent, with the day where that is not today. */
function When({ at, children }: { at: string; children?: ComponentChildren }) {
  const sent = new Date(at), today = sent.toDateString() === nowDate().toDateString()
  return <span class="when sm mute"><time dateTime={at}>{sent.toLocaleString([], { hour: 'numeric', minute: '2-digit', ...(!today && { month: 'short', day: 'numeric' }) })}</time>{children}</span>
}

/** `toggled`: opening a folded one changes where the end of the chat is. `fresh`: it has just come, so it fades in. */
function Message({ thread, e, toggled, refs, fresh }: { thread: string; e: Entry; toggled: () => void; refs: ChatRefs; fresh: boolean }) {
  /** A phone has no hover: a tap shows when it was sent. */
  const [timed, setTimed] = useState(false)
  const hydra = useHydra()
  const cited = useContext(Cited)
  const box = useRef<HTMLDivElement>(null)
  // The last message's would open below the end of the chat.
  useLayoutEffect(() => { if (timed && touch()) box.current!.querySelector('.when')!.scrollIntoView({ block: 'nearest' }) }, [timed])
  const came = fresh ? ' fresh' : ''
  if ('notice' in e && e.fork) return <div class={`m quiet${came}`}>Forked from <a href={hydra.hash(chatScreen(e.fork.thread))}>{e.fork.name}</a>, after {new Date(e.fork.at).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}</div>
  if ('notice' in e) return <div class={`m quiet${e.card ? ' closed' : ''}${came}`}><Text text={e.text} refs={refs} /></div>
  // The words a session leaves after its reply are a footnote: one line until asked for. One never sent is the answer, and stays open.
  if (e.latest && !e.unsent) return <details class={`m quiet folded${came}`} onToggle={toggled}>
    <summary><span class="mute">Status</span> <span class="gist">{gist(e.text)}</span></summary>
    <Text text={e.text} refs={refs} />
  </details>
  const who = e.from.who
  const names = who === 'session' ? cited?.open[e.id] : undefined
  if (names?.length) {
    const all = citedIn(e.text)
    refs = { ...refs, key: `${refs.key} ${e.id} ${names}`, files: new Map(names.map(s => [s, () => cited!.show(e.id, all.findIndex(c => c.span === s))])) }
  }
  if (who === 'other') refs = elsewhere(refs)
  // What sessions tell each other is theirs to act on: the operator sees that it was said, and opens it to read.
  if (e.from.who === 'other' && e.from.toSession) return <details class={`m peer folded${came}`} onToggle={toggled}>
    <summary><span class="mute">from {e.from.name}</span> <span class="gist">{gist(e.text)}</span></summary>
    {e.text && <Text text={e.text} refs={refs} />}
    <Files thread={thread} message={e} />
    {e.text && <Copy text={e.text} />}
    <When at={e.at} />
  </details>
  return <div ref={box} class={`${who === 'operator' ? 'm mine' : who === 'other' ? 'm peer' : 'm session'}${came}${timed ? ' timed' : ''}`} onClick={() => setTimed(was => !was)}>
    <span class="vh">{who === 'operator' ? 'You: ' : who === 'session' ? 'Session: ' : ''}</span>
    {e.from.who === 'other' && <div class="mute sm">from {e.from.name}</div>}
    {e.text && <Text text={e.text} refs={refs} />}
    <Files thread={thread} message={e} />
    {e.edited && <div class="mute sm">edited</div>}
    {who !== 'operator' && e.text && <Copy text={e.text} />}
    <When at={e.at}>{who === 'session' && e.cut && <ForkHere thread={thread} message={e.id} />}</When>
  </div>
}

/** Isolated so typing only re-renders the input bar, never the chat log or App. */
function Composer({ reader, thread, name, names, box, attached, onSend }: {
  reader: ReaderHandle; thread: string; name: string; names: readonly string[]; box: { current: HTMLTextAreaElement | null }
  attached: ReturnType<typeof useHeld>
  onSend: (text: string, files?: Outgoing['files']) => void
}) {
  const { held, unready, add, drop, clear } = attached
  const [draft, setDraft, getDraft] = useDraft(reader, thread)
  const suggest = useSuggest(draft, setDraft, names)
  // The box grows with what is typed, smoothly where motion is wanted: from the height it had to the height its words need.
  // Skip resetting height and forcing reflow while settled on a single line with no newline (ResizeObserver handles width changes via fit(true)).
  const lineH = useRef(0)
  const fit = (force = false) => {
    const el = box.current!, shape = el.parentElement!
    if (!force && !shape.hasAttribute('data-tall') && lineH.current > 0 && Math.abs(el.clientHeight - lineH.current) <= 1 && !el.value.includes('\n') && el.scrollHeight <= el.clientHeight + 1) return
    const was = el.style.height
    el.style.height = 'auto'
    // Judged beside the buttons each time: judged at the full width it could go back and forth between the two.
    shape.toggleAttribute('data-tall', false)
    const tall = el.scrollHeight > el.clientHeight + 1
    shape.toggleAttribute('data-tall', tall)
    const to = el.scrollHeight
    lineH.current = tall ? 0 : to
    el.style.height = was
    void el.offsetHeight
    el.style.height = `${to + el.offsetHeight - el.clientHeight}px`
  }
  useLayoutEffect(() => fit(), [draft])
  // A new width wraps the same words anew: a phone turned, a panel opened. It can still be told of one as the chat goes, with no box left.
  useEffect(() => {
    let width = 0
    const resized = new ResizeObserver(([e]) => { if (box.current && e!.contentRect.width !== width) { width = e!.contentRect.width; fit(true) } })
    resized.observe(box.current!.parentElement!)
    return () => resized.disconnect()
  }, [])
  const submit = () => {
    const text = getDraft().trim()
    if (unready || (!text && !held.length)) return
    onSend(text, held.length ? held.map(h => ({ id: h.id!, name: h.name })) : undefined)
    setDraft('')
    clear()
  }
  return <>
    <HeldFiles held={held} drop={drop} />
    {suggest.list}
    <div class="send" data-draft={thread}>
      <Attach add={add} />
      <Quick draft={draft} setDraft={setDraft} box={box} />
      <textarea ref={box} rows={1} enterkeyhint="enter" autocapitalize="sentences" onFocus={() => fit(true)} aria-label={`Message ${name}`} placeholder={`Message ${name}`} value={draft}
        onInput={e => setDraft(e.currentTarget.value)}
        onPaste={e => takePasted(e, add)}
        // On a phone Return is a new line and the button sends: iOS holds Shift by itself where a sentence starts, so Return would do either.
        onKeyDown={e => {
          if (suggest.key(e) || e.isComposing) return
          // With nothing to delete, iOS still scrolls the page to show the caret, and the whole screen jumps.
          if (e.key === 'Backspace' && !e.currentTarget.value) e.preventDefault()
          else if (e.key === 'Enter' && !e.shiftKey && !touch()) { e.preventDefault(); submit() }
        }} />
      <Mic onText={text => setDraft(prev => appendWords(prev, text))} hints={[name, ...names]} />
      <Go arrow label="Send" ready={!!draft.trim() || held.length > 0} busy={unready} run={submit} />
    </div>
    <OtherDraft reader={reader} thread={thread} />
  </>
}

export function ChatView({ reader, live, interrupt, refs = NO_REFS, covered, name, names, thread, chat, outbox, failed, reload, loadEarlier, loadingEarlier, question, onScrollUp, send, retry, dismiss }: {
  /** What the page shows is current: hydra is reached, and the board has been read since it was. */
  live: boolean
  /** Ends what the session is doing, while it is doing something. */
  interrupt?: ComponentChildren
  reader: ReaderHandle
  /** What messages can link to. */
  refs?: ChatRefs
  /** The panel lies over it. */
  covered: boolean
  name: string; /** Every session's, for `@` in the box. */ names: readonly string[]; thread: string; chat: Chat | undefined; outbox: Outgoing[]
  /** The read of this chat failed. */
  failed: boolean; reload: () => void
  /** Fetches the next older page of history from the server. */
  loadEarlier: (beforePrepend: () => void) => void; loadingEarlier: boolean
  /** What the session needs of the operator, over the box. */
  question: ComponentChildren
  /** The reader went up the chat by AT_END_PX. An earlier draw's may be called. */
  onScrollUp: () => void
  send: (text: string, files?: Outgoing['files']) => void; retry: (out: Outgoing) => void; dismiss: (out: Outgoing) => void
}) {
  const entries = chat?.entries ?? []
  const line = useNewLine(reader, thread, chat, covered)
  const sending = unshown(outbox, thread, entries)
  const { running, waits } = atWork(chat, sending)
  const why = live ? whyStopped(chat, sending, name) : undefined
  // A page that may be behind says nothing of what runs now.
  // Whoever can be interrupted is at work, by the same read: the row never offers Interrupt alone.
  const working = live && (!!chat?.working || isAtWork({ running, waits }))
  const wait = live && !working ? chat?.wait : undefined
  const [dueAt, setDueAt] = useState<number>()
  const onIt = `${name} is on it`
  const waitDue = !!wait && dueAt === wait.at
  const status = useMemo(() => {
    if (working) return onIt
    if (!wait) return ''
    const now = nowMs()
    return `${wait.at <= now || waitDue ? 'Checking' : `Checks again at ${waitClock(wait.at, now)}`}${wait.why ? `, ${wait.why}` : ''}`
  }, [working, onIt, wait?.at, wait?.why, waitDue])
  const doing = running?.now ? `${name}: ${running.now}` : onIt
  // What arrives just now, after the chat is drawn, fades in: not what it was opened with, nor what was sent while the reader was away.
  // Decided once for each, so a send tried again does not fade again.
  const newestSeen = useRef<string | undefined>(undefined)
  const sentHere = useRef(new Set<string>())
  const fresh = useRef(new Set<string>())
  if (newestSeen.current !== undefined) {
    for (const o of sending) if (!sentHere.current.has(o.key)) fresh.current.add(o.key)
    for (const e of entries) {
      const news = e.at > newestSeen.current && nowMs() - Date.parse(e.at) < FRESH_MS
      // What was sent from this page was on screen already, as its bubble.
      if (news && !outbox.some(o => o.id === e.id)) fresh.current.add(e.id)
    }
  }
  if (chat?.loaded) {
    newestSeen.current = entries.at(-1)?.at ?? ''
    for (const o of sending) sentHere.current.add(o.key)
  }
  const log = useRef<HTMLDivElement>(null)
  const atEnd = useRef(true)
  /** The log's size as last seen, and its messages': a scroll that comes with a new one is the text reflowing, a picture taking its place or the question under it growing, not the reader. */
  const size = useRef('')
  /** Where the log was scrolled to as last seen. */
  const top = useRef(0)
  /** The lowest the reader has been since the log last changed size or they were last told to have gone up. */
  const peak = useRef(0)
  const sizeOf = (el: HTMLElement) => `${el.clientWidth} ${el.clientHeight} ${el.scrollHeight}`
  /** `behind`: something came while the reader was up the chat. `away`: the reader is up it at all. */
  const [behind, setBehind] = useState(false)
  const [away, setAway] = useState(false)
  /** At the end the browser must not shift the log to keep the text on screen in place: that would look like the reader scrolling up. */
  const mark = (el: HTMLElement, end: boolean) => {
    atEnd.current = end
    el.style.overflowAnchor = end ? 'none' : ''
  }
  const toEnd = () => {
    mark(log.current!, true)
    setBehind(false)
    setAway(false)
    log.current!.scrollTop = log.current!.scrollHeight
    size.current = sizeOf(log.current!)
    top.current = peak.current = log.current!.scrollTop
  }
  /** Whether the reader is at the end, as the log stands. */
  const here = (el: HTMLElement) => {
    // iOS stretches past either end: coming back from there is no scroll.
    const at = Math.max(0, Math.min(el.scrollTop, el.scrollHeight - el.clientHeight)), now = sizeOf(el), resized = now !== size.current
    const up = !resized && peak.current - at >= AT_END_PX
    if (up || resized || at > peak.current) peak.current = at
    size.current = now
    top.current = el.scrollTop
    if (up) onScrollUp()
    mark(el, el.scrollHeight - el.scrollTop - el.clientHeight < AT_END_PX)
    setAway(!atEnd.current)
    if (atEnd.current) setBehind(false)
  }
  /**
   * Keeps a reader who was at the end there as the log changes. One who has just scrolled up is still down as at the end, since the scroll is
   * told a frame late, so where the log is now decides. The browser moves it up too: by as much as the log got taller (a phone's keyboard
   * shut), even if the text has grown since, and by any amount at a new width, where the text can get shorter and longer again.
   */
  const follow = () => {
    const el = log.current
    if (!el || !atEnd.current) return
    const [width, , textHeight] = size.current.split(' ').map(Number)
    const lowest = Math.min(top.current, textHeight! - el.clientHeight, el.scrollHeight - el.clientHeight)
    if (width === el.clientWidth && el.scrollTop < lowest - AT_END_PX) here(el)
    else toEnd()
  }
  // Only the newest entries are drawn: a long chat is hundreds of Markdown trees. A chat's view is its own (keyed by thread).
  const [limit, setLimit] = useState(DEFAULT_WINDOW)
  const items = timeline(entries, (chat?.activity ?? []).map(a => a.running && a !== running ? { ...a, running: undefined } : a))
  const last = useRef<ReadonlySet<string>>(undefined)
  // Reaching to the line is for a reader at the end: a line placed late must not add above one who is up the chat.
  const { shown, hidden: localHidden } = windowItems(items, limit, atEnd.current ? line : undefined, atEnd.current ? undefined : last.current)
  const remoteMore = chat?.more ?? 0
  const hidden = localHidden + remoteMore
  const shownCount = useRef(0)
  shownCount.current = shown.length
  last.current = new Set(shown.map(i => i.id))
  /** Where the log was when earlier entries were asked for: what is added above must not move what is read. */
  const expandFrom = useRef<{ height: number; top: number }>(undefined)
  const [anchorTick, setAnchorTick] = useState(0)
  const touching = useRef(false)
  const settle = useRef<ReturnType<typeof setTimeout>>(undefined)
  const showEarlier = () => {
    clearTimeout(settle.current)
    // A last scroll can come after the log is gone. One asked for and not yet drawn is enough.
    if (!log.current || expandFrom.current || (localHidden === 0 && loadingEarlier)) return
    if (localHidden > 0) {
      expandFrom.current = { height: log.current.scrollHeight, top: log.current.scrollTop }
      // From what is drawn, which the unread line may have taken past the limit.
      setLimit(shown.length + WINDOW_STEP)
    }
    if (localHidden < WINDOW_STEP && remoteMore > 0 && !loadingEarlier) {
      loadEarlier(() => {
        if (log.current && !expandFrom.current) {
          expandFrom.current = { height: log.current.scrollHeight, top: log.current.scrollTop }
          setAnchorTick(t => t + 1)
        }
        if (localHidden === 0) setLimit(shownCount.current + WINDOW_STEP)
      })
    }
  }
  useLayoutEffect(() => {
    const el = log.current!, from = expandFrom.current
    if (!from) return
    // Set, not added to: the browser may have moved the log already to keep the text in place. Skip mid-touch so a slow page never fights a finger.
    if (!touching.current) el.scrollTop = from.top + el.scrollHeight - from.height
    expandFrom.current = undefined
    here(el)
  }, [limit, anchorTick])
  const nearTop = () => {
    const el = log.current
    // Below 0 is iOS stretching past the top, still on the move.
    return !!el && hidden > 0 && !(localHidden === 0 && loadingEarlier) && !atEnd.current && !touching.current && el.scrollTop >= 0 && el.scrollTop < NEAR_TOP_PX
  }
  /** The newest draw's: a timer and a finger's listener outlive the draw they were made in. */
  const earlier = useRef({ nearTop, showEarlier })
  earlier.current = { nearTop, showEarlier }
  // Only once still: iOS momentum overrides the place kept, so the log stays near the top and draws batch after batch, blank meanwhile.
  const armEarlier = () => {
    clearTimeout(settle.current)
    if (earlier.current.nearTop()) settle.current = setTimeout(() => { if (earlier.current.nearTop()) earlier.current.showEarlier() }, SCROLL_SETTLE_MS)
  }
  useEffect(() => () => clearTimeout(settle.current), [])
  // Heard on what was touched: what is taken off the page under a finger tells the log nothing of the lift.
  const touched = (e: TouchEvent) => {
    touching.current = true
    const off = new AbortController()
    const lifted = (end: Event) => {
      // Another finger still on the same node: wait for its lift, which is heard here too.
      if ((end as TouchEvent).targetTouches.length) return
      off.abort()
      touching.current = false
      // A finger lifted with no momentum sends no more scrolls.
      armEarlier()
    }
    for (const type of ['touchend', 'touchcancel']) e.target!.addEventListener(type, lifted, { signal: off.signal })
  }
  const seen = useRef(new Set<string>())
  const prevLastAt = useRef('')
  const opened = useRef(new Set<string>())
  // Any change can move the end (an edit can grow the last message); only a new entry at the end is news to someone reading further up.
  useLayoutEffect(() => {
    const ids = [...entries.map(e => e.id), ...sending.map(o => o.key)]
    // The echo of a message sent from here comes under a new id, and is not news; neither is prepended history.
    const news = entries.some(e => !seen.current.has(e.id) && e.at >= prevLastAt.current && !outbox.some(o => o.id === e.id))
      || sending.some(o => !seen.current.has(o.key))
    seen.current = new Set(ids)
    prevLastAt.current = entries.at(-1)?.at ?? ''
    follow()
    if (news && !atEnd.current) setBehind(true)
  }, [chat?.entries, outbox, line, waits, refs.key, failed, shown.length])
  const focus = () => log.current!.focus({ preventScroll: true })
  // Whatever opened the chat (a row, a new session) is gone or behind it: the keyboard starts at the messages.
  useLayoutEffect(focus, [])

  const box = useRef<HTMLTextAreaElement>(null)

  // What floats over the foot of the chat: the log ends above it. A reader at the end stays there as either changes size: the box growing,
  // a phone's keyboard shrinking the log, a scrollbar appearing.
  const dock = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const grown = new ResizeObserver(() => {
      if (!log.current || !dock.current) return
      log.current.style.setProperty('--_dock', `${dock.current.offsetHeight}px`)
      // Short of the log's scrollbar, so its thumb can be dragged to the end.
      const bar = log.current.offsetWidth - log.current.clientWidth
      dock.current.style.right = `${bar}px`
      log.current.parentElement!.style.setProperty('--_sb', `${bar}px`)
      if (atEnd.current) follow()
      // A shorter log or floating box can leave a reader near enough the end, and no scroll says so.
      else here(log.current)
    })
    grown.observe(dock.current!)
    grown.observe(log.current!)
    return () => grown.disconnect()
  }, [])

  // A tap on the messages, or a finger drawn down them, puts a phone's keyboard away. Where the finger landed while the box was being
  // written in; null otherwise, so nothing here happens on a desk.
  const finger = useRef<{ x: number; y: number } | null>(null)
  const selected = () => !getSelection()?.isCollapsed
  const putAway = {
    // A mouse beside a touch screen is not held to where a finger once landed.
    onPointerDown: (e: PointerEvent) => { if (e.pointerType === 'mouse') finger.current = null },
    onTouchStart: (e: TouchEvent) => { finger.current = document.activeElement === box.current ? { x: e.touches[0]!.clientX, y: e.touches[0]!.clientY } : null },
    onTouchMove: (e: TouchEvent) => {
      const from = finger.current, to = e.touches[0]!
      if (from && to.clientY - from.y > DRAG_PX && to.clientY - from.y > Math.abs(to.clientX - from.x) && !selected()) box.current!.blur()
    },
    // Ahead of the browser's own move of the focus, which would close the keyboard on a link too.
    onMouseDown: (e: MouseEvent) => { if (finger.current && (e.target as Element).closest(TAPPABLE)) e.preventDefault() },
    onClickCapture: (e: MouseEvent) => {
      if (!finger.current || (e.target as Element).closest(TAPPABLE) || selected()) return
      finger.current = null
      box.current!.blur()
      // The tap has done its one thing: it does not also open the message's time.
      e.stopPropagation()
    },
  }

  const attached = useHeld(thread)
  const dropped = useDrop(attached.add)

  return <div class={`chat${dropped.over ? ' dropping' : ''}`} {...dropped.on}>
    <div class="msgs" ref={log} role="log" aria-label={`Messages with ${name}`} aria-busy={!chat?.loaded} tabIndex={0} {...putAway}
      onTouchStart={e => { touched(e); putAway.onTouchStart(e) }}
      // A picture's width is known only once it loads, and what stood beside it can then move below.
      onLoadCapture={follow}
      // A fold that opens smoothly has its height only now.
      onTransitionEnd={e => { if (e.propertyName === 'height' && log.current) here(log.current) }}
      onScroll={e => {
        const el = e.currentTarget
        // A last scroll can come after the log is gone, which `follow` leaves alone.
        if (sizeOf(el) !== size.current && atEnd.current) follow()
        else here(el)
        armEarlier()
      }}>
      {failed && <p role="alert" class="failed">Couldn't load this chat. <button class="btn" onClick={reload}>Try again</button></p>}
      {hidden > 0 && <button class="btn earlier" disabled={localHidden === 0 && loadingEarlier} onClick={() => { showEarlier(); focus() }}>{localHidden === 0 && loadingEarlier ? 'Loading earlier…' : `Show earlier (${hidden} more)`}</button>}
      {shown.map(e => 'did' in e ? <Work key={e.id} a={e} opened={opened.current} toggled={() => log.current && here(log.current)} />
        : <Fragment key={e.id}>{e.id === line && <div class="m new">New since you left</div>}<Message thread={thread} refs={refs} fresh={fresh.current.has(e.id)} e={e} toggled={() => log.current && here(log.current)} /></Fragment>)}
      {sending.map(o => <div key={o.key} class={fresh.current.has(o.key) ? 'm mine fresh' : 'm mine'}>
        {o.text && <Text text={o.text} />}
        {o.files?.map(f => <div class="file">{f.name}</div>)}
        {o.state === 'failed' || o.state === 'unsure'
          ? <div class="sm failed" role="alert">
            {wordsFor(o)} <button class="btn" onClick={() => { (o.command ? dismiss : retry)(o); focus() }}>{o.command ? 'Dismiss' : 'Try again'}</button>
          </div>
          : <div class="mute sm">{wordsFor(o)}{cancellable(o) && <> <button class="btn" onClick={() => { dismiss(o); focus() }}>Cancel</button></>}</div>}
      </div>)}
      {why && <div class="m quiet" role="status">{why}</div>}
      {live && !chat?.ended && chat?.otherModel && <div class="m quiet" role="status">{name}: asked for {chat.otherModel.asked}, running {chat.otherModel.running}</div>}
    </div>
    <div class="dock" ref={dock}>
    {(behind || away) && <button class="btn newer" onClick={() => { toEnd(); focus() }}>{behind ? 'New message' : 'Latest'} ↓</button>}
    {chat?.ended && <p class="else sm mute" role="status">This session has ended. Writing here brings it back, which can take a minute.</p>}
    {/* What the session is doing now, and the way to stop it, over the box. */}
    <div class="doing">
      {working && <div class="m mute waits"><i class="live" data-s="working" /><span class="step">{doing}</span></div>}
      {wait && <WaitNote wait={wait} onDue={setDueAt} />}
      {/* A screen reader hears when work begins or a wait changes/comes due — not each tick or midnight flip. */}
      <span class="vh" role="status">{status}</span>
      {interrupt}
    </div>
    {question}
    <Composer reader={reader} thread={thread} name={name} names={names} box={box} attached={attached}
      onSend={(text, files) => { toEnd(); send(text, files) }} />
    </div>
  </div>
}
