// The connection to one hydra: its board and its chats as last read, read again whenever hydra says so, and what is known of the
// connection itself. It keeps both for a page opened with no signal, and tells hydra that the app is on screen.

import { useEffect, useMemo, useRef, useState } from 'preact/hooks'
import { nowMs } from '../shared/clock.js'
import { HERE_MS } from '../shared/constants.js'
import { CHAT_PAGE_LIMIT, type BoardResponse, type ChatDelta, type ChatPageResponse, type ChatResponse, type PageEvent, type QuietRequest } from '../shared/web-api.js'
import { boardOf } from './board.js'
import { Refused, requestIfChanged, Unreachable } from './call.js'
import { chatPath, HYDRAS, type Hydra } from './hydra.js'
import { loadNewer } from './newer.js'
import { withOptimistic } from './optimistic.js'
import { forget, saveBoard, saveChats, savedBoard, savedChats } from './offline.js'
import type { Heard } from './outbox.js'
import { atWork, isAtWork, apply, finishLoad, finishUnchanged, prependChat, startLoad, wholeChat, type Chats } from './store.js'

/** How long before asking again after the event stream is refused (the browser retries a dropped one itself). */
const RECONNECT_MS = 2000
/** How long hydra is waited on, when told the page is there, before it is taken to be gone. */
const HERE_LATE_MS = 10_000
/** How long a kept board shows unmarked: a mark that comes and goes on every open moves the chat under the reader. */
const MARK_MS = 1000
/** How often the chat of a working session is read again: a running stretch of work comes with no event. */
const REREAD_MS = 15_000

/** How often a time that has come is looked for. */
const RECHECK_MS = 15_000
/** A read unanswered this long is given up: hydra's word that there is more waits behind it (rereadChat, pushedBoard). */
const READ_LATE_MS = 60_000
/** Chats are written to storage once they have been still this long: each write serializes all that is kept. */
const SAVE_CHATS_MS = 400
/** A chat read this lately, with nothing heard of it since, is not read ahead again. */
const PREFETCH_FRESH_MS = 15_000
/** Chats read ahead once a hydra is on screen, and the time between them: the first paint is not competed with. */
const WARM_CHATS = 3
const WARM_STAGGER_MS = 150
/** How long the page says that a change was not taken. */
export const REFUSAL_MS = 6000

/** `shown`: this hydra is the one on screen. `routed`: the chat the page is at. `warm`: chats may be read ahead unasked. `heard`: told all that hydra says. `sentIn`: see useOutbox. */
export function useLive(hydra: Hydra, shown: boolean, routed: string | undefined, warm: boolean, heard: (what: Heard) => void, sentIn: (thread: string) => ReadonlySet<string>, reader: { sync: () => void; read: () => void }) {
  const { call } = hydra
  const [looked, look] = useState<string>()
  /** The chat on screen: read as it comes, and again whenever it may be behind. */
  const thread = routed ?? looked
  /** The board kept from last time, until hydra answers. `at`: when what is shown was read. */
  const [saved] = useState(() => savedBoard(hydra))
  const [data, setData] = useState<BoardResponse | undefined>(saved?.data)
  /** Changes hydra may not yet show in a board. `taken`: it took this one, so the next board read has it. */
  const [ops, setOps] = useState<readonly { op: QuietRequest; taken?: true }[]>([])
  const board = useMemo(() => data && boardOf(ops.length ? withOptimistic(data, ops.map(o => o.op), nowMs()) : data), [data, ops])
  // What was put off or muted comes back by the clock, which changes no board.
  useEffect(() => {
    if (!board?.wake) return
    // Asked until the board says so: a read can fail, and a device clock can run ahead of hydra's.
    const back = setInterval(() => { if (nowMs() > board.wake!) loadBoard() }, RECHECK_MS)
    return () => clearInterval(back)
  }, [board])
  const [readAt, setReadAt] = useState(saved?.at)
  const [fresh, setFresh] = useState(false)
  const [late, setLate] = useState(false)
  useEffect(() => { const mark = setTimeout(() => setLate(true), MARK_MS); return () => clearTimeout(mark) }, [])
  const [chats, setChats] = useState<Chats>(() => savedChats(hydra))
  const latest = useRef(chats)
  latest.current = chats
  const unsaved = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  /** Chats only read ahead: not kept, where they would push out ones the operator has read. */
  const unopened = useRef(new Set<string>())
  /** What was kept is to stay cleared: nothing more is written. */
  const revoked = useRef(false)
  const dropSave = () => { clearTimeout(unsaved.current); unsaved.current = undefined }
  const flushChats = () => {
    if (unsaved.current === undefined) return
    dropSave()
    saveChats(hydra, Object.fromEntries(Object.entries(latest.current).filter(([id]) => !unopened.current.has(id))))
  }
  /** The chats as last looked at for a write: those the page was opened with are kept already, and one only read ahead is not written. */
  const seen = useRef(chats)
  useEffect(() => {
    const was = seen.current
    seen.current = chats
    if (revoked.current || Object.keys(chats).every(id => chats[id] === was[id] || unopened.current.has(id))) return
    dropSave()
    unsaved.current = setTimeout(flushChats, SAVE_CHATS_MS)
  }, [chats])
  // A page put away may never run its timers again. An unmount writes nothing: it may be what could not be drawn (main.tsx).
  useEffect(() => {
    const hidden = () => { if (document.hidden) flushChats() }
    document.addEventListener('visibilitychange', hidden)
    addEventListener('pagehide', flushChats)
    return () => { document.removeEventListener('visibilitychange', hidden); removeEventListener('pagehide', flushChats); dropSave() }
  }, [])
  const [failedChat, setFailedChat] = useState<string>()
  const [lost, setLost] = useState(false)
  const [failed, setFailed] = useState(false)
  const [refused, setRefused] = useState(false)
  const open = useRef(thread)
  open.current = thread
  const front = useRef(shown)
  front.current = shown

  /** Hydra will not have this device: another one leaves the page, and the page's own answers a reload with one that clears what was kept.
   * True where that is what `err` says. */
  const noteOff = (err: unknown): boolean => {
    if (!(err instanceof Refused && err.off)) return false
    revoked.current = true
    dropSave()
    if (hydra.home) location.reload()
    else { forget(hydra); setRefused(true) }
    return true
  }
  /** The path, marked while this hydra is not on screen. */
  const markBehind = (path: string) => front.current && !document.hidden ? path : `${path}?behind`

  // Only the newest read counts, of the board and of each chat: an older one can answer last.
  const boardReads = useRef(0), chatReads = useRef<Record<string, number>>({})
  /** When the read each chat was last filled from began, ms. Gone once it may be behind: the read failed, the stream opened, an event came
   * for it, or it was left before it could be read again. */
  const fetchedAt = useRef<Record<string, number>>({})
  /** Each chat as hydra last answered it: the next read asks for what changed since. `stamp`: `changes` as that read began. */
  const answered = useRef<Record<string, { chat: ChatResponse; stamp: string }>>({})
  /** Counts what can leave a chat as shown apart from its last answer: a live event, by chat, and a stream opened anew ('', all chats). A
   * 304 would let that stand, so after one the answer's `rev` is not asked with. */
  const changes = useRef<Record<string, number>>({})
  const changed = (id: string) => { changes.current[id] = (changes.current[id] ?? 0) + 1 }
  /** Chats whose newest read is still unanswered, and the chats hydra said to read again meanwhile. */
  const reading = useRef(new Set<string>()), again = useRef(new Set<string>())
  /** Chats with an older-page (`?before=`) fetch in flight: single-flight per thread. */
  const earlierInFlight = useRef(new Set<string>())
  /** Per-thread paging state kept separate from `answered` so live polls stay strictly scoped to the tail cursor. */
  const older = useRef<Record<string, { before?: string; more?: number; tailFrom: string; tailAt: number }>>({})
  const anchorOf = (id: string) => older.current[id] ? older.current[id]!.before : answered.current[id]?.chat.cursor?.from
  const [loadingEarlier, setLoadingEarlier] = useState<ReadonlySet<string>>(() => new Set())
  const setEarlierBusy = (id: string, busy: boolean) => {
    if (busy) earlierInFlight.current.add(id); else earlierInFlight.current.delete(id)
    setLoadingEarlier(new Set(earlierInFlight.current))
  }
  const applyBoard = (res: BoardResponse) => {
    setData(res)
    setFresh(true)
    const at = nowMs()
    setReadAt(at)
    if (!revoked.current) saveBoard(hydra, res, at)
    setFailed(false)
    heard({ board: boardOf(res) })
  }
  /** Whether the newest board read is unanswered, and whether hydra pushed a board meanwhile. An older read, hung, holds nothing back. */
  const boardAsked = useRef(false), boardAgain = useRef(false)
  const loadBoard = () => {
    const read = ++boardReads.current
    boardAsked.current = true
    boardAgain.current = false
    // Given up in the end: a read that never answers would hold back every pushed board.
    void call<BoardResponse>(markBehind('/api/board'), undefined, AbortSignal.timeout(READ_LATE_MS)).then(
      res => {
        if (boardReads.current !== read) return
        if (hydra.home) void loadNewer(res.page)
        setOps(all => all.some(o => o.taken) ? all.filter(o => !o.taken) : all)
        applyBoard(res)
      },
      err => {
        if (boardReads.current !== read) return
        noteOff(err)
        setFailed(true)
      })
      .finally(() => {
        if (boardReads.current !== read) return
        boardAsked.current = false
        if (boardAgain.current && !revoked.current) loadBoard()
      })
  }
  /** A pushed board may be older than what a read under way will answer, so that read is waited for and one more follows. It settles
   * no optimistic change: only the read asked after hydra took one does. */
  const pushedBoard = (res: BoardResponse | undefined) => {
    if (!res) loadBoard()
    else if (boardAsked.current) boardAgain.current = true
    else applyBoard(res)
  }
  /** Why hydra refused the last change as out of date, for a while. */
  const [refusal, setRefusal] = useState<string>(), refusalGone = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => () => clearTimeout(refusalGone.current), [])
  /** One change at a time, so hydra takes them in the order they were pressed. */
  const sending = useRef<Promise<unknown>>(Promise.resolve())
  /** Later, Mute and Done: the board shows the change at once, and takes it back if hydra does not. */
  const hush = (op: QuietRequest) => {
    const sent = { op }
    setOps(all => [...all, sent])
    const posted = sending.current.then(() => call('/api/quiet', op, AbortSignal.timeout(HERE_LATE_MS)))
    sending.current = posted.catch(() => {})
    void posted.then(
      // The read starts here, so it outranks every read that may have been answered before hydra took the change.
      () => {
        setOps(all => all.map(o => o === sent ? { op, taken: true as const } : o))
        clearTimeout(refusalGone.current)
        setRefusal(undefined)
        loadBoard()
      },
      (err: Error) => {
        setOps(all => all.filter(o => o !== sent))
        if (noteOff(err)) return
        if (!(err instanceof Refused && err.status === 409)) return alert(`Not saved: ${err.message}`)
        // Hydra has it otherwise than the page showed: what it has is shown, with nothing to press first.
        setRefusal(`Not saved: ${err.message}`)
        clearTimeout(refusalGone.current)
        refusalGone.current = setTimeout(() => setRefusal(undefined), REFUSAL_MS)
        loadBoard()
      })
  }
  /** `background`: nobody asked to see it. It leaves the chat and the screen's failure as they are unless it succeeds. */
  const loadChat = (id: string, { background = false } = {}) => {
    if (!background) {
      setFailedChat(undefined)
      unopened.current.delete(id)
      setChats(all => ({ ...all, [id]: startLoad(all[id]) }))
    }
    const began = fetchedAt.current[id] = nowMs()
    const read = chatReads.current[id] = (chatReads.current[id] ?? 0) + 1
    const sent = sentIn(id)
    reading.current.add(id)
    again.current.delete(id)
    const held = answered.current[id], cursor = held?.chat.cursor, stamp = `${changes.current['']} ${changes.current[id]}`
    // Parameters, not request headers, which would cost a preflight on another computer's hydra; one on an older build ignores them.
    const query = cursor
      ? `?${new URLSearchParams({ ...cursor, ...(cursor.from && { limit: String(CHAT_PAGE_LIMIT) }), ...(held.stamp !== stamp && { rev: '' }) })}`
      : `?limit=${CHAT_PAGE_LIMIT}`
    requestIfChanged<ChatResponse | ChatDelta>(hydra.url(chatPath(id, query)), AbortSignal.timeout(READ_LATE_MS)).then(
      got => {
        if (chatReads.current[id] !== read) return
        // Nothing holds what came while a read ahead was out, so one the chat has moved past is dropped.
        if (background && fetchedAt.current[id] !== began) return
        if (background && !latest.current[id]) unopened.current.add(id)
        if (!got) return setChats(all => ({ ...all, [id]: finishUnchanged(all[id]!) }))
        const res = wholeChat(held?.chat, got)
        answered.current[id] = { chat: res, stamp }
        const prevOlder = older.current[id]
        const keepOlder = prevOlder && prevOlder.tailFrom === res.cursor?.from ? { beforeAt: prevOlder.tailAt, more: prevOlder.more } : undefined
        if (!keepOlder) delete older.current[id]
        // A read ahead began no record of events: what is pending is left over from a read that failed, and is not put back.
        setChats(all => {
          const was = all[id] ?? startLoad(undefined)
          return { ...all, [id]: finishLoad(background ? { ...was, pending: null } : was, res, keepOlder) }
        })
        heard({ messages: res.messages, sent, windowed: !!res.more })
      },
      () => {
        if (chatReads.current[id] !== read) return
        delete fetchedAt.current[id]
        if (!background) setFailedChat(id)
      })
      .finally(() => {
        if (chatReads.current[id] !== read) return
        reading.current.delete(id)
        if (!again.current.delete(id)) return
        if (open.current === id) return loadChat(id)
        // Left before it could be read again: what is held is behind.
        delete fetchedAt.current[id]
      })
  }
  /** Fetches one older page strictly before the chat's current anchor without touching the live-tail cursor or read state. */
  const loadEarlier = (id: string, beforePrepend?: () => void) => {
    const before = anchorOf(id), tail = answered.current[id]?.chat, tailFrom = tail?.cursor?.from
    if (!before || !tailFrom || earlierInFlight.current.has(id)) return
    setEarlierBusy(id, true)
    const query = `?${new URLSearchParams({ before, limit: String(CHAT_PAGE_LIMIT) })}`
    void call<ChatPageResponse>(chatPath(id, query), undefined, AbortSignal.timeout(READ_LATE_MS)).then(
      page => {
        if (anchorOf(id) !== before || answered.current[id]?.chat.cursor?.from !== tailFrom) return
        const nextBefore = page.more && page.messages.length ? page.messages[0]!.id : undefined
        const tailAt = older.current[id]?.tailAt ?? (tail.messages[0] ? Date.parse(tail.messages[0].at) : 0)
        older.current[id] = { before: nextBefore, more: page.more || undefined, tailFrom, tailAt }
        if (page.messages.length || page.notices.length || page.activity.length) beforePrepend?.()
        setChats(all => all[id] ? { ...all, [id]: prependChat(all[id]!, page) } : all)
      },
      err => {
        if (anchorOf(id) !== before) return
        // Anchor was deleted or compacted: drop the stale window and re-sync from the server's tail.
        if (err instanceof Refused && err.status === 410) {
          delete older.current[id]
          delete answered.current[id]
          setChats(all => all[id]?.more ? { ...all, [id]: { ...all[id]!, more: undefined } } : all)
          if (open.current === id) loadChat(id)
          return
        }
        console.warn('web: failed to load earlier chat page:', err)
      })
      .finally(() => setEarlierBusy(id, false))
  }
  /** Hydra's word that a chat has more. A busy one says so every few seconds, so a slow read is waited for: a newer one would throw its
   * answer away, and on a weak signal every answer. */
  const rereadChat = (id: string) => { if (reading.current.has(id)) again.current.add(id); else loadChat(id) }
  /** Reads a chat that may be opened next, so it is drawn at once. Opening it still reads it. */
  const prefetch = (id: string) => {
    if (document.hidden || id === open.current || reading.current.has(id) || nowMs() - (fetchedAt.current[id] ?? 0) < PREFETCH_FRESH_MS) return
    loadChat(id, { background: true })
  }

  // What is likeliest to be opened: what waits on the operator, then what is at work. Only while `warm`.
  const warmed = useRef(false), warming = useRef<ReturnType<typeof setTimeout>[]>([])
  useEffect(() => {
    if (warmed.current || !fresh || !warm || document.hidden || !board) return
    warmed.current = true
    const next = [...board.waiting.map(w => w.id), ...board.every.filter(r => r.mark === 'working').map(r => r.s.sessionId)]
      .map(board.threadOf).filter((id): id is string => !!id && id !== open.current)
    warming.current = [...new Set(next)].slice(0, WARM_CHATS).map((id, i) => setTimeout(() => prefetch(id), i * WARM_STAGGER_MS))
  }, [fresh, warm, board])
  // Apart from the above, which runs again with every board: only `warm` changing stops it.
  useEffect(() => () => warming.current.forEach(clearTimeout), [warm])

  useEffect(() => { if (thread) loadChat(thread) }, [thread])
  // Main has no row to say whether it is working, so its chat is read either way.
  const working = !!thread && (thread === data?.mainThread || board?.rowOf(thread)?.mark === 'working' || board?.rowOf(thread)?.s.status.state === 'working' || !!chats[thread]?.working
    // A turn that dies at once never shows as working on the board, and the chat must still be read until it says it stopped.
    || (!!board?.runningIn(thread).length && isAtWork(atWork(chats[thread], []))))
  useEffect(() => {
    if (!working) return
    const again = setInterval(() => { if (!document.hidden) loadChat(thread) }, REREAD_MS)
    return () => clearInterval(again)
  }, [thread, working])

  /** Says the app is on screen, and whether with this hydra: one that shows another still wants alerts from this. */
  const sayHere = useRef(() => {})
  useEffect(() => {
    let source: EventSource | undefined, retry: ReturnType<typeof setTimeout> | undefined
    // A phone that drops off the network leaves its stream looking open, and would be taken to be showing the app.
    sayHere.current = () => {
      if (document.hidden) return
      const asked = source
      void call(markBehind('/api/here'), undefined, AbortSignal.timeout(HERE_LATE_MS)).catch(err => {
        noteOff(err)
        // So does the stream of a computer that went to sleep, from here: it stays open and says nothing.
        if (err instanceof Unreachable && source === asked && !document.hidden) { setLost(true); disconnect(); connect() }
      })
    }
    // A hidden tab has no stream, and its title is all that is read of it.
    const ping = setInterval(() => { if (document.hidden) loadBoard(); else sayHere.current() }, HERE_MS)
    const connect = () => {
      const stream = source = new EventSource(hydra.url(markBehind('/api/events')))
      // Nothing is kept for a page that was away: on every (re)connect it reads again.
      source.onopen = () => {
        setLost(false); heard({ up: true }); reader.sync()
        // What was said without a stream was never heard, so no chat read before now counts as current.
        fetchedAt.current = {}
        changed('')
        loadBoard()
        if (open.current) loadChat(open.current)
      }
      source.onerror = () => {
        setLost(true)
        if (stream.readyState === EventSource.CLOSED) retry = setTimeout(connect, RECONNECT_MS)
      }
      source.onmessage = ({ data }) => {
        const event = JSON.parse(data) as PageEvent
        if ('thread' in event) delete fetchedAt.current[event.thread]
        if (event.type === 'board') return pushedBoard(event.data)
        if (event.type === 'reader') return reader.read()
        // A chat not on screen is read again when it is opened.
        if (event.type === 'reread') return void (event.thread === open.current && rereadChat(event.thread))
        heard({ event })
        // A live notice is kept through every read.
        if (event.type !== 'notice') changed(event.thread)
        // A chat never opened is read whole when it is.
        setChats(all => all[event.thread] ? { ...all, [event.thread]: apply(all[event.thread]!, event) } : all)
      }
    }
    const disconnect = () => { clearTimeout(retry); source?.close() }
    // A browser holds only a few connections to one address, so a hidden tab gives its stream up; showing it again reads anew.
    const turned = () => {
      disconnect()
      if (document.hidden) return
      // Read without waiting for the stream to open, which is a round trip of its own. It reads again once open: hydra may answer these
      // before it takes the stream, and what is said between is pushed to nobody.
      loadBoard()
      if (open.current) loadChat(open.current)
      connect()
    }
    document.addEventListener('visibilitychange', turned)
    addEventListener('online', turned)
    loadBoard()
    if (!document.hidden) connect()
    return () => { document.removeEventListener('visibilitychange', turned); removeEventListener('online', turned); clearInterval(ping); disconnect() }
  }, [])
  useEffect(() => { if (HYDRAS.length > 1) sayHere.current() }, [shown])

  return {
    /** The board as hydra answered, and put together (board.ts). Undefined until one was read, now or before. */
    data, board,
    chats,
    /** The chat whose last read failed. */
    failedChat,
    /** The board on screen was read since the page loaded. */
    fresh,
    /** The connection is gone, and is being made again. */
    lost,
    /** The last read of the board failed. */
    failed,
    /** It will not have this device. */
    refused,
    /** When the board on screen was read, ms, once that is worth saying: it may be behind. */
    asOf: lost || (!fresh && late) ? readAt : undefined,
    loadBoard,
    /** A read someone asked to see: only `prefetch` reads in the background. */
    loadChat: (id: string) => loadChat(id),
    /** The chat a screen with no chat of its own shows words of; undefined as it leaves. */
    look,
    loadEarlier,
    loadingEarlier,
    prefetch,
    hush, refusal,
    /** Reads the board again, and this chat if it is on screen. */
    reread: (id?: string) => { loadBoard(); if (id !== undefined && open.current === id) loadChat(id) },
  }
}
