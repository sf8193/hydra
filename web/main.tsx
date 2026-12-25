// Where the page is, and everything it asks of hydra.

import { render } from 'preact'
import { useEffect, useRef, useState } from 'preact/hooks'
import type { BoardResponse, ChatResponse, PageEvent, PostResponse, SpawnResponse } from '../shared/web-api.js'
import { ChatView } from './chat.js'
import { Sidebar, SessionHeader, Tabs, TABS } from './frame.js'
import { Home } from './home.js'
import { watchKeyboard } from './keyboard.js'
import { apply, finishLoad, startLoad, type Chats, type Outgoing } from './store.js'
import { everyRow, rows, waiting, type Row } from './tree.js'

/** How long before asking again after the event stream is refused (the browser retries a dropped one itself). */
const RECONNECT_MS = 2000

async function call<T>(path: string, body?: object): Promise<T> {
  const res = await fetch(path, body && { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    .catch(() => { throw new Error('hydra is not reachable') })
  const out = await res.json().catch(() => undefined)
  if (!res.ok || out === undefined) throw new Error(out?.error ?? `hydra answered ${res.status}`)
  return out as T
}

/** Not randomUUID: that exists only on https or localhost, and a phone reaches this page by name. */
const newKey = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('')

/** `#/s/<thread>` is a chat; `#/<tab>` a tab. */
const useRoute = () => {
  const [hash, setHash] = useState(location.hash)
  useEffect(() => {
    const on = () => setHash(location.hash)
    addEventListener('hashchange', on)
    return () => removeEventListener('hashchange', on)
  }, [])
  const [, first = '', second] = hash.split('/')
  return first === 's' && second ? { thread: decodeURIComponent(second) } : { tab: TABS.find(t => t[0] === first)?.[0] ?? 'home' }
}
const go = (to: string) => { location.hash = to }

function App() {
  const route = useRoute()
  const thread = 'thread' in route ? route.thread : undefined
  const [data, setData] = useState<BoardResponse>()
  const [chats, setChats] = useState<Chats>({})
  const [unread, setUnread] = useState<string>()
  const [outbox, setOutbox] = useState<Outgoing[]>([])
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [folded, setFolded] = useState<ReadonlySet<string>>(new Set())
  const [slim, setSlim] = useState(false)
  const [lost, setLost] = useState(false)
  const open = useRef(thread)
  open.current = thread
  // Only the newest read of a chat counts: an older one can answer last.
  const reads = useRef<Record<string, number>>({})

  const loadBoard = () => call<BoardResponse>('/api/board').then(setData, () => {})
  const loadChat = (id: string) => {
    setUnread(undefined)
    setChats(all => ({ ...all, [id]: startLoad(all[id]) }))
    const read = reads.current[id] = (reads.current[id] ?? 0) + 1
    call<ChatResponse>(`/api/chats/${encodeURIComponent(id)}`).then(
      res => { if (reads.current[id] === read) setChats(all => ({ ...all, [id]: finishLoad(all[id]!, res) })) },
      () => { if (reads.current[id] === read) setUnread(id) })
  }

  useEffect(() => { if (thread) loadChat(thread) }, [thread])

  useEffect(() => {
    let source: EventSource, retry: ReturnType<typeof setTimeout> | undefined
    const connect = () => {
      source = new EventSource('/api/events')
      // Nothing is kept for a page that was away: on every (re)connect it reads again.
      source.onopen = () => { setLost(false); void loadBoard(); if (open.current) loadChat(open.current) }
      source.onerror = () => {
        setLost(true)
        if (source.readyState === EventSource.CLOSED) retry = setTimeout(connect, RECONNECT_MS)
      }
      source.onmessage = ({ data }) => {
        const event = JSON.parse(data) as PageEvent
        if (event.type === 'board') return void loadBoard()
        // A chat not on screen is read again when it is opened.
        if (event.type === 'reread') return void (event.thread === open.current && loadChat(event.thread))
        // A chat never opened is read whole when it is.
        setChats(all => all[event.thread] ? { ...all, [event.thread]: apply(all[event.thread]!, event) } : all)
      }
    }
    void loadBoard()
    connect()
    return () => { clearTimeout(retry); source.close() }
  }, [])

  const post = (out: Outgoing) => {
    const set = (next: Partial<Outgoing>) => setOutbox(all => all.map(o => o.key === out.key ? { ...o, ...next } : o))
    set({ state: 'sending' })
    call<PostResponse>(`/api/chats/${encodeURIComponent(out.thread)}/messages`, { key: out.key, text: out.text }).then(
      ({ id }) => set({ state: 'sent', id }),
      (err: Error) => set({ state: 'failed', error: err.message }))
  }
  const send = (to: string, text: string) => {
    const out: Outgoing = { key: newKey(), thread: to, text, state: 'sending' }
    setOutbox(all => [...all, out])
    post(out)
  }
  const start = async (topic: string) => {
    try {
      const { threadId } = await call<SpawnResponse>('/api/sessions', { topic })
      void loadBoard()
      go(`/s/${encodeURIComponent(threadId)}`)
    } catch (err) { return (err as Error).message }
  }

  const tree = data ? rows(data.board, folded) : []
  // A folded parent hides rows from the lists, not from the counts or an open chat.
  const all = data ? everyRow(data.board) : []
  const threadOf = (r: Row) => data!.threads[r.s.sessionId]
  const openRow = (r: Row) => { const id = threadOf(r); if (id) go(`/s/${encodeURIComponent(id)}`) }
  const fold = (r: Row) => setFolded(was => { const next = new Set(was); if (!next.delete(r.s.sessionId)) next.add(r.s.sessionId); return next })
  const cur = all.find(r => threadOf(r) === thread)
  const main = data?.mainThread
  const name = cur?.s.name ?? (thread === main ? 'main' : 'session')
  const asks = data ? waiting(data.board).length : 0
  const kin = cur ? [
    ...all.filter(r => r.s.name === cur.s.parent?.name).map(r => ['Parent', r] as const),
    ...all.filter(r => r.s.parent?.name === cur.s.name).map((r, i) => [i ? '' : cur.kids > 1 ? 'Children' : 'Child', r] as const),
  ] : []

  const tab = 'tab' in route ? route.tab : undefined

  return <div class={thread ? 'app insession' : 'app'}>
    <Sidebar rows={tree} slim={slim} toggle={() => setSlim(!slim)} current={thread === undefined ? undefined : thread === main ? 'main' : cur?.s.sessionId}
      main={!!main} openMain={() => go(`/s/${encodeURIComponent(main!)}`)} open={openRow} />
    <main class="main">
      <Tabs current={tab} asks={asks} open={id => go(`/${id}`)} />
      <p class="lost" role="status">{lost ? 'Connection lost. Reconnecting…' : ''}</p>
      {thread ? <div class="sess">
        <SessionHeader name={name} cur={cur} kin={kin} others={asks - (cur?.need ? 1 : 0)} open={openRow} back={() => go('/home')} />
        <div class="cols">
          <ChatView key={thread} name={name} thread={thread} chat={chats[thread]} outbox={outbox} failed={unread === thread} reload={() => loadChat(thread)}
            draft={drafts[thread] ?? ''} setDraft={text => setDrafts(all => ({ ...all, [thread]: text }))} send={text => send(thread, text)} retry={post} />
        </div>
      </div>
      : tab !== 'home' ? <div class="page"><p class="mute">{TABS.find(t => t[0] === tab)![1]} comes in a later step.</p></div>
      : <Home rows={tree} folded={folded} open={openRow} fold={fold} start={start} />}
    </main>
  </div>
}

watchKeyboard()
render(<App />, document.getElementById('root')!)
