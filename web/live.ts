// The connection to one hydra: its board and its chats as last read, read again whenever hydra says so, and what is known of the
// connection itself. It keeps both for a page opened with no signal, and tells hydra that the app is on screen.

import { useEffect, useMemo, useRef, useState } from 'preact/hooks'
import { nowMs } from '../shared/clock.js'
import { HERE_MS } from '../shared/constants.js'
import type { BoardResponse, ChatResponse, PageEvent, QuietRequest } from '../shared/web-api.js'
import { boardOf } from './board.js'
import { Refused, Unreachable } from './call.js'
import { chatPath, HYDRAS, type Hydra } from './hydra.js'
import { loadNewer } from './newer.js'
import { withOptimistic } from './optimistic.js'
import { forget, saveBoard, saveChats, savedBoard, savedChats } from './offline.js'
import type { Heard } from './outbox.js'
import { atWork, isAtWork, apply, finishLoad, startLoad, type Chats } from './store.js'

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
/** A chat read unanswered this long is given up: hydra's word that the chat has more waits behind it (rereadChat). */
const CHAT_LATE_MS = 60_000
/** Chats are written to storage once they have been still this long: each write serializes all that is kept. */
const SAVE_CHATS_MS = 400
/** How long after a wake a stream that opens may rely on the reads the wake started. */
const WAKE_DEDUP_MS = 2000

/** A read started beside the stream, and whether it had answered by the time the stream opened. */
type Early = { done: boolean; ok: Promise<boolean> }
const early = (ok: Promise<boolean>): Early => {
  const read = { done: false, ok }
  void ok.then(() => { read.done = true })
  return read
}
/** What a stream that opens reads. One still unanswered covers it, unless it fails or another read takes its place.
 * ponytail: hydra may answer that read before it takes the stream, however long the answer then travels; a change between the two waits
 * for the next event or reread. A sequence number on both would close it. */
const onOpen = (stream: EventSource, before: Early | undefined, read: () => unknown) => {
  if (!before || before.done) read()
  // A stream given up meanwhile reads nothing: the next one does its own.
  else void before.ok.then(ok => { if (!ok && stream.readyState !== EventSource.CLOSED) read() })
}

/** `shown`: this hydra is the one on screen. `thread`: the chat on screen. `heard`: told all that hydra says. `sentIn`: see useOutbox. */
export function useLive(hydra: Hydra, shown: boolean, thread: string | undefined, heard: (what: Heard) => void, sentIn: (thread: string) => ReadonlySet<string>, reader: { sync: () => void; read: () => void }) {
  const { call } = hydra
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
    const back = setInterval(() => { if (nowMs() > board.wake!) void loadBoard() }, RECHECK_MS)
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
  /** What was kept is to stay cleared: nothing more is written. */
  const revoked = useRef(false)
  const dropSave = () => { clearTimeout(unsaved.current); unsaved.current = undefined }
  const flushChats = () => {
    if (unsaved.current === undefined) return
    dropSave()
    saveChats(hydra, latest.current)
  }
  const asLoaded = useRef(chats)
  useEffect(() => {
    if (chats === asLoaded.current || revoked.current) return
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

  /** Hydra will not have this device: another one leaves the page, and the page's own answers a reload with one that clears what was kept. */
  const noteOff = (err: unknown) => {
    if (!(err instanceof Refused && err.off)) return
    revoked.current = true
    dropSave()
    if (hydra.home) location.reload()
    else { forget(hydra); setRefused(true) }
  }
  /** The path, marked while this hydra is not on screen. */
  const markBehind = (path: string) => front.current && !document.hidden ? path : `${path}?behind`

  // Only the newest read counts, of the board and of each chat: an older one can answer last.
  const boardReads = useRef(0), chatReads = useRef<Record<string, number>>({})
  /** Reads of each chat still unanswered, and the chats hydra said to read again meanwhile. */
  const reading = useRef<Record<string, number>>({}), again = useRef(new Set<string>())
  const loadBoard = () => {
    const read = ++boardReads.current
    return call<BoardResponse>(markBehind('/api/board')).then(
      res => {
        if (boardReads.current !== read) return false
        if (hydra.home) void loadNewer(res.page)
        setData(res)
        setOps(all => all.some(o => o.taken) ? all.filter(o => !o.taken) : all)
        setFresh(true)
        const at = nowMs()
        setReadAt(at)
        if (!revoked.current) saveBoard(hydra, res, at)
        setFailed(false)
        heard({ board: boardOf(res) })
        return true
      },
      err => {
        if (boardReads.current !== read) return false
        noteOff(err)
        setFailed(true)
        return false
      })
  }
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
        void loadBoard()
      },
      (err: Error) => {
        setOps(all => all.filter(o => o !== sent))
        noteOff(err)
        if (!(err instanceof Refused && err.off)) alert(`Not saved: ${err.message}`)
      })
  }
  const loadChat = (id: string) => {
    setFailedChat(undefined)
    setChats(all => ({ ...all, [id]: startLoad(all[id]) }))
    const read = chatReads.current[id] = (chatReads.current[id] ?? 0) + 1
    const sent = sentIn(id)
    reading.current[id] = (reading.current[id] ?? 0) + 1
    again.current.delete(id)
    return call<ChatResponse>(chatPath(id), undefined, AbortSignal.timeout(CHAT_LATE_MS)).then(
      res => {
        if (chatReads.current[id] !== read) return false
        setChats(all => ({ ...all, [id]: finishLoad(all[id]!, res) }))
        heard({ messages: res.messages, sent })
        return true
      },
      () => { if (chatReads.current[id] === read) setFailedChat(id); return false })
      .finally(() => { if (!--reading.current[id]! && again.current.has(id) && open.current === id) loadChat(id) })
  }
  /** Hydra's word that a chat has more. A busy one says so every few seconds, so a slow read is waited for: a newer one would throw its
   * answer away, and on a weak signal every answer. */
  const rereadChat = (id: string) => { if (reading.current[id]) again.current.add(id); else loadChat(id) }

  /** The last chat opened, and its read: at mount, the one the stream's opening may rely on. */
  const opened = useRef<{ id: string; read: Early } | undefined>(undefined)
  useEffect(() => { if (thread) opened.current = { id: thread, read: early(loadChat(thread)) } }, [thread])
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
    /** The reads started beside the stream now opening. None after a drop: what it missed is read once it is back. */
    let woke: { at: number; board: Early; chat?: { id: string; read: Early } } | undefined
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
    const ping = setInterval(() => { if (document.hidden) void loadBoard(); else sayHere.current() }, HERE_MS)
    const connect = () => {
      const stream = source = new EventSource(hydra.url(markBehind('/api/events')))
      // Nothing is kept for a page that was away: on every (re)connect it reads again.
      source.onopen = () => {
        setLost(false); heard({ up: true }); reader.sync()
        const beside = woke && nowMs() - woke.at < WAKE_DEDUP_MS ? woke : undefined
        woke = undefined
        onOpen(stream, beside?.board, loadBoard)
        const id = open.current
        if (id) onOpen(stream, beside?.chat?.id === id ? beside.chat.read : undefined, () => { if (open.current === id) void loadChat(id) })
      }
      source.onerror = () => {
        woke = undefined
        setLost(true)
        if (stream.readyState === EventSource.CLOSED) retry = setTimeout(connect, RECONNECT_MS)
      }
      source.onmessage = ({ data }) => {
        const event = JSON.parse(data) as PageEvent
        if (event.type === 'board') return void loadBoard()
        if (event.type === 'reader') return reader.read()
        // A chat not on screen is read again when it is opened.
        if (event.type === 'reread') return void (event.thread === open.current && rereadChat(event.thread))
        heard({ event })
        // A chat never opened is read whole when it is.
        setChats(all => all[event.thread] ? { ...all, [event.thread]: apply(all[event.thread]!, event) } : all)
      }
    }
    const disconnect = () => { woke = undefined; clearTimeout(retry); source?.close() }
    // A browser holds only a few connections to one address, so a hidden tab gives its stream up; showing it again reads anew.
    const turned = () => {
      disconnect()
      if (document.hidden) return
      // Read without waiting for the stream to open, which is a round trip of its own.
      const id = open.current
      woke = { at: nowMs(), board: early(loadBoard()), ...(id && { chat: { id, read: early(loadChat(id)) } }) }
      connect()
    }
    document.addEventListener('visibilitychange', turned)
    addEventListener('online', turned)
    woke = { at: nowMs(), board: early(loadBoard()), chat: opened.current }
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
    loadBoard: () => void loadBoard(),
    loadChat,
    hush,
    /** Reads the board again, and this chat if it is on screen. */
    reread: (id?: string) => { void loadBoard(); if (id !== undefined && open.current === id) loadChat(id) },
  }
}
