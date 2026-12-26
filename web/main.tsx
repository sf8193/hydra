// Where the page is, and everything it asks of hydra.

import { render, type ComponentChildren } from 'preact'
import { flushSync } from 'preact/compat'
import { useEffect, useErrorBoundary, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks'
import { nowMs } from '../shared/clock.js'
import { HERE_MS } from '../shared/constants.js'
import type { BoardResponse, ChatResponse, EndedResponse, PageEvent } from '../shared/web-api.js'
import { Reply, Restart, Unsent, type Fix } from './act.js'
import { useAlerts, useAlertsFrom } from './alerts.js'
import { useAway } from './away.js'
import { Refused, Unreachable } from './call.js'
import { boardOf } from './board.js'
import { Cards } from './cards.js'
import { Merges } from './merge.js'
import { ChatView } from './chat.js'
import { Held } from './held.js'
import { Decisions } from './decisions.js'
import { useDrawer } from './drawer.js'
import type { Ended } from './search.js'
import { Finder } from './finder.js'
import { MAIN_EMOJI, MenuButton, Sidebar, SessionHeader, Tabs, TABS } from './frame.js'
import { HOME, HYDRAS, HydraProvider, placeOf, type Hydra } from './hydra.js'
import { loadNewer } from './newer.js'
import { Home } from './home.js'
import { watchKeyboard } from './keyboard.js'
import { forget, keepThePage, saveBoard, saveChats, savedBoard, savedChats } from './offline.js'
import { sameAsks, useOutbox, useStart } from './outbox.js'
import { Panel, type View } from './panel.js'
import { Question } from './question.js'
import { Divider } from './divider.js'
import { Fleet } from './fleet.js'
import { routeOf, useHash, type Route } from './route.js'
import { Settings } from './settings.js'
import { apply, finishLoad, startLoad, type Chats } from './store.js'
import { deviceKey, useStored } from './stored.js'
import { Switch, type Facts } from './switch.js'
import { Turn } from './turn.js'
import type { Row, Waiting } from './tree.js'

/** How long a restart is waited for before it is called unconfirmed. */
const RESTART_MS = 120_000
/** How long before asking again after the event stream is refused (the browser retries a dropped one itself). */
const RECONNECT_MS = 2000
/** How long that is waited on before hydra is taken to be gone. */
const HERE_LATE_MS = 10_000
/** How long a kept board shows unmarked: a mark that comes and goes on every open moves the chat under the reader. */
const MARK_MS = 1000
/** How often the chat of a working session is read again: a running stretch of work comes with no event. */
const REREAD_MS = 15_000

/** layout.css says whether a session opens with its panel. Where it does not, the panel lies over the chat. */
const panelStartsShut = () => getComputedStyle(document.documentElement).getPropertyValue('--_panel').trim() === 'shut'

/** What of the page is the same for every hydra. */
function useDevice() {
  const [slim, setSlim] = useState(false)
  /** The panel's view, and whether it was closed where it starts open: both stay from one chat to the next. */
  const [panel, setPanel] = useStored<{ view: View; shut: boolean }>(deviceKey('panel'), { view: 'sum', shut: false })
  /** The panel's width where it was dragged to; the same for every chat and tab. */
  const [width, setWidth] = useStored<number | null>(deviceKey('panel.width'), null, undefined, () => localStorage)
  return { slim, setSlim, panel, setPanel, width, setWidth }
}

/** Every hydra at once, one of them drawn: the rest go on listening and sending, so their counts are true and what waited goes. */
function Page() {
  const [hash, show] = useHash()
  const [facts, setFacts] = useState<Record<string, Facts>>({})
  const device = useDevice()
  const hydras = HYDRAS.filter(h => !facts[h.name]?.refused)
  const { hydra: current, path } = placeOf(hash, hydras)
  const total = hydras.reduce((n, h) => n + (facts[h.name]?.asks ?? 0), 0)
  const elsewhere = (h: Hydra) => total - (facts[h.name]?.asks ?? 0)
  const alerts = useAlerts(elsewhere(HOME))
  // The icon's count, as each alert set it, made true again whenever a board is read here, and the browser's tab with it.
  // Not from kept boards alone: their counts are older than the one the last alert set.
  useEffect(() => {
    if (!Object.values(facts).some(f => f.fresh)) return
    document.title = total ? `(${total}) hydra` : 'hydra'
    void (navigator as { setAppBadge?: (n: number) => Promise<void> }).setAppBadge?.(total)?.catch(() => {})
  }, [facts])
  const choice = <Switch hydras={hydras.filter(h => h.home || h === current || facts[h.name]?.known)} facts={facts} current={current} />
  return <>{hydras.map(h => <HydraProvider key={h.name} value={h}><Alone name={h.name} shown={h === current} choice={choice}
    // What it could not draw was kept first, and would break it again once hydra is fixed.
    broke={() => { forget(h); setFacts(all => ({ ...all, [h.name]: { asks: 0, lost: false, known: true } })) }}>
    <App hydra={h} shown={h === current} route={routeOf(h === current ? path : '')} show={show} device={device} choice={choice} alerts={alerts} elsewhere={elsewhere(h)}
      report={f => setFacts(all => ({ ...all, [h.name]: f }))} />
  </Alone></HydraProvider>)}</>
}

/** One hydra's answers that this page cannot draw (another version's) take only its own screens down. */
function Alone({ name, shown, broke, choice, children }: { name: string; shown: boolean; broke: () => void; choice: ComponentChildren; children: ComponentChildren }) {
  const [err] = useErrorBoundary(err => { console.error(name, err); broke() })
  if (!err) return <>{children}</>
  return shown ? <div><p class="lost" role="alert">{name} can't be shown here. <button class="btn" onClick={() => location.reload()}>Try again</button></p>{choice}</div> : null
}

function App({ hydra, shown, route, show, device: { slim, setSlim, panel, setPanel, width, setWidth }, choice, alerts, elsewhere, report }: {
  hydra: Hydra
  /** It is the one on screen. */
  shown: boolean
  route: Route; show: (hash: string) => void
  device: ReturnType<typeof useDevice>
  /** The switch between hydras. */
  choice: ComponentChildren
  alerts: ReturnType<typeof useAlerts>
  /** How many sessions need the operator on the other hydras. */
  elsewhere: number
  report: (facts: Facts) => void
}) {
  const { call, go } = hydra
  const place = hydra.home ? '' : `${hydra.name} · `
  const thread = 'thread' in route ? route.thread : undefined
  /** The board kept from last time, until hydra answers. `at`: when what is shown was read. */
  const [saved] = useState(() => savedBoard(hydra))
  const [data, setData] = useState<BoardResponse | undefined>(saved?.data)
  const board = useMemo(() => data && boardOf(data), [data])
  const [readAt, setReadAt] = useState(saved?.at)
  const [fresh, setFresh] = useState(false)
  const [late, setLate] = useState(false)
  useEffect(() => { const mark = setTimeout(() => setLate(true), MARK_MS); return () => clearTimeout(mark) }, [])
  const [chats, setChats] = useState<Chats>(() => savedChats(hydra))
  useEffect(() => saveChats(hydra, chats), [chats])
  const [unread, setUnread] = useState<string>()
  const [drafts, setDrafts] = useStored<Record<string, string>>(hydra.key('drafts'), {})
  const [folded, setFolded] = useState<ReadonlySet<string>>(new Set())
  /** Where it starts shut, the chat it was opened on: it closes on leaving. */
  const [over, setOver] = useState<string>()
  const [lost, setLost] = useState(false)
  const [boardFailed, setBoardFailed] = useState(false)
  const [refused, setRefused] = useState(false)
  /** Each restart asked for, with the status it was asked from: once that changes, what became of it is old news. */
  const [fixes, setFixes] = useState<Record<string, { from: string; state: 'restarting' | { error: string } }>>({})
  /** The ended sessions opened from a search, by thread: no board row says who they were. */
  const found = useRef<Record<string, { name: string; description: string }>>({})
  const open = useRef(thread)
  open.current = thread
  // Only the newest read of a chat counts: an older one can answer last.
  const reads = useRef<Record<string, number>>({})
  const reread = (id?: string) => { void loadBoard(); if (id !== undefined && open.current === id) loadChat(id) }
  const { all: outbox, tap, retry, dismiss, heard, ...out } = useOutbox(hydra, id => reread(id))
  const send = (to: string, text: string, about: Omit<Parameters<typeof out.send>[2], 'session'>) => out.send(to, text, { ...about, session: board?.writtenTo(to) })

  /** Hydra will not have this device: another one leaves the page, and the page's own answers a reload with one that clears what was kept. */
  const noteOff = (err: unknown) => {
    if (!(err instanceof Refused && err.off)) return
    if (hydra.home) location.reload()
    else { forget(hydra); setRefused(true) }
  }
  const front = useRef(shown)
  front.current = shown
  const said = (path: string) => front.current && !document.hidden ? path : `${path}?behind`
  const boardReads = useRef(0)
  const loadBoard = () => {
    const read = ++boardReads.current
    return call<BoardResponse>(said('/api/board')).then(
      res => {
        if (boardReads.current !== read) return
        if (hydra.home) void loadNewer(res.page)
        setData(res)
        setFresh(true)
        const at = nowMs()
        setReadAt(at)
        saveBoard(hydra, res, at)
        setBoardFailed(false)
        const now = boardOf(res)
        heard({ board: now })
        setFixes(was => Object.fromEntries(Object.entries(was).filter(([id, f]) => now.statusOf(id) === f.from)))
      },
      err => {
        if (boardReads.current !== read) return
        noteOff(err)
        setBoardFailed(true)
      })
  }
  const loadChat = (id: string) => {
    setUnread(undefined)
    setChats(all => ({ ...all, [id]: startLoad(all[id]) }))
    const read = reads.current[id] = (reads.current[id] ?? 0) + 1
    call<ChatResponse>(`/api/chats/${encodeURIComponent(id)}`).then(
      res => {
        if (reads.current[id] !== read) return
        setChats(all => ({ ...all, [id]: finishLoad(all[id]!, res) }))
        heard({ messages: res.messages })
      },
      () => { if (reads.current[id] === read) setUnread(id) })
  }

  useEffect(() => { if (thread) loadChat(thread) }, [thread])

  const [covers, setCovers] = useState(panelStartsShut)
  useEffect(() => {
    const on = () => setCovers(panelStartsShut())
    addEventListener('resize', on)
    return () => removeEventListener('resize', on)
  }, [])
  const panelOpen = !!thread && (covers ? over === thread : !panel.shut)
  const togglePanel = () => covers ? setOver(panelOpen ? undefined : thread) : setPanel(p => ({ ...p, shut: panelOpen }))
  // Before the next click can land, or it would be undone by this.
  useLayoutEffect(() => setOver(undefined), [thread])
  // Listening as soon as it shows: a key pressed right after opening it counts.
  useLayoutEffect(() => {
    if (!covers || !over) return
    const escape = (e: KeyboardEvent) => { if (e.key === 'Escape') setOver(undefined) }
    document.addEventListener('keydown', escape)
    return () => document.removeEventListener('keydown', escape)
  }, [covers, over])

  /** Says the app is on screen, and whether with this hydra: one that shows another still wants alerts from this. */
  const sayHere = useRef(() => {})
  useEffect(() => {
    let source: EventSource | undefined, retry: ReturnType<typeof setTimeout> | undefined
    // A phone that drops off the network leaves its stream looking open, and would be taken to be showing the app.
    sayHere.current = () => {
      if (document.hidden) return
      const asked = source
      void call(said('/api/here'), undefined, AbortSignal.timeout(HERE_LATE_MS)).catch(err => {
        noteOff(err)
        // So does the stream of a computer that went to sleep, from here: it stays open and says nothing.
        if (err instanceof Unreachable && source === asked && !document.hidden) { setLost(true); disconnect(); connect() }
      })
    }
    // A hidden tab has no stream, and its title is all that is read of it.
    const ping = setInterval(() => { if (document.hidden) void loadBoard(); else sayHere.current() }, HERE_MS)
    const connect = () => {
      const stream = source = new EventSource(hydra.url(said('/api/events')))
      // Nothing is kept for a page that was away: on every (re)connect it reads again.
      source.onopen = () => { setLost(false); heard({ up: true }); void loadBoard(); if (open.current) loadChat(open.current) }
      source.onerror = () => {
        setLost(true)
        if (stream.readyState === EventSource.CLOSED) retry = setTimeout(connect, RECONNECT_MS)
      }
      source.onmessage = ({ data }) => {
        const event = JSON.parse(data) as PageEvent
        if (event.type === 'board') return void loadBoard()
        // A chat not on screen is read again when it is opened.
        if (event.type === 'reread') return void (event.thread === open.current && loadChat(event.thread))
        heard({ event })
        // A chat never opened is read whole when it is.
        setChats(all => all[event.thread] ? { ...all, [event.thread]: apply(all[event.thread]!, event) } : all)
      }
    }
    const disconnect = () => { clearTimeout(retry); source?.close() }
    // A browser holds only a few connections to one address, so a hidden tab gives its stream up; showing it again reads anew.
    const shown = () => { disconnect(); if (!document.hidden) connect() }
    document.addEventListener('visibilitychange', shown)
    addEventListener('online', shown)
    void loadBoard()
    if (!document.hidden) connect()
    return () => { document.removeEventListener('visibilitychange', shown); removeEventListener('online', shown); clearInterval(ping); disconnect() }
  }, [])

  useEffect(() => { if (HYDRAS.length > 1) sayHere.current() }, [shown])

  const startNow = useStart(hydra)
  const start = async (topic: string) => {
    const got = await startNow(topic)
    if ('error' in got) return got.error
    void loadBoard()
    go(`/s/${encodeURIComponent(got.thread)}`)
  }

  // A folded parent hides rows from the lists, not from the counts or an open chat.
  const tree = board?.rows(folded) ?? [], all = board?.every ?? []
  const threadOf = (id: string) => board?.threadOf(id)
  /** A pick can lead to the chat already open (a guest's row): the screen does not change, so the phone's panel is shut here. */
  const openThread = (id: string) => { if (id === thread) drawer.hide(); go(`/s/${encodeURIComponent(id)}`) }
  const openRow = (r: Row) => { const id = threadOf(r.s.sessionId); if (id) openThread(id) }
  const fold = (r: Row) => setFolded(was => { const next = new Set(was); if (!next.delete(r.s.sessionId)) next.add(r.s.sessionId); return next })
  const owner = thread && board?.ownerOf(thread), cur = thread ? board?.rowOf(thread) : undefined
  const main = data?.mainThread
  const drawer = useDrawer(shown && covers && !('turn' in route), ('tab' in route ? route.tab : thread) ?? '')
  const toTurn = () => go('/turn')
  // Drawn and focused within the tap: an iPhone opens its keyboard only then.
  const newTask = () => {
    flushSync(() => { drawer.hide(); show(hydra.hash('/home')) })
    document.querySelector<HTMLInputElement>('.box')?.focus()
    go('/home')
  }
  // Main has no row to say whether it is working, so its chat is read either way.
  const working = !!thread && (thread === main || cur?.mark === 'working')
  useEffect(() => {
    if (!working) return
    const again = setInterval(() => { if (!document.hidden) loadChat(thread) }, REREAD_MS)
    return () => clearInterval(again)
  }, [thread, working])
  const owed = board?.waiting ?? []
  const asks = owed.length
  const otherKey = useAlertsFrom(hydra, alerts.subscribed, alerts.key, elsewhere, fresh && !lost)
  const away = useAway(hydra, shown)
  useEffect(() => report({ asks, lost, known: !!data || boardFailed || lost, fresh, ...(refused && { refused }) }), [data, lost, boardFailed, refused])
  const searchEnded = (q: string) => call<EndedResponse>(`/api/ended?q=${encodeURIComponent(q)}`)
  const openEnded = (e: Ended) => { found.current[e.thread] = e; openThread(e.thread) }
  const chatFor = (w: Waiting) => { const id = threadOf(w.id); return id ? () => openThread(id) : undefined }

  const restart = (w: Waiting): Fix | undefined => {
    const status = w.row?.s.status
    // With no row, a session hydra still has a chat for is one that crashed.
    const shown = status ? (w.row!.mark === 'stuck' && status.actionable ? status.state : undefined)
      : board?.crashed(w.id) ? 'crashed' : undefined
    if (!shown) return undefined
    const set = (state: 'restarting' | { error: string } | undefined) => setFixes(({ [w.id]: _, ...rest }) => state ? { ...rest, [w.id]: { from: shown, state } } : rest)
    return {
      label: shown === 'crashed' || shown === 'disconnected' ? 'Restart' : 'Unstick',
      state: fixes[w.id]?.state,
      run: () => {
        set('restarting')
        // Answered once the session has started, which can take tens of seconds.
        const late = setTimeout(() => set({ error: "Couldn't confirm it restarted." }), RESTART_MS)
        call(`/api/sessions/${encodeURIComponent(w.id)}/fix`, { shown })
          .then(() => set(undefined), (err: Error) => set({ error: err.message }))
          .finally(() => clearTimeout(late))
      },
    }
  }
  const asked = (w: Waiting) => w.answers
  /** The buttons under a chat's question: its decision cards, and the PRs it asks to merge. */
  const cardsOf = (to: string, asks: string[]) => data && <>
    {data.cards?.[to] && <Cards asks={asks} cards={data.cards[to]} outbox={outbox} tap={(label, act) => tap(to, label, act)} />}
    <Merges thread={to} board={data} outbox={outbox} tap={(label, act) => tap(to, label, act)} />
  </>
  const controls = (w: Waiting) => {
    const to = threadOf(w.id), fix = restart(w)
    return <>
      {fix && <Restart fix={fix} />}
      {to && board!.owns(w.id) && <>
        {cardsOf(to, w.asks)}
        <Held thread={to} outbox={outbox} undo={dismiss} />
        <Reply key={to} name={w.name} draft={drafts[to] ?? ''} setDraft={text => setDrafts(all => ({ ...all, [to]: text }))}
          send={text => send(to, text, { asks: asked(w) })} last={outbox.findLast(o => o.thread === to && sameAsks(o, asked(w)))} />
      </>}
    </>
  }

  // A session with no row (crashed, ended, or off the board) is still called by its name.
  const offBoard = owed.find(w => !w.row && w.id === owner)
  const gone = offBoard ? { name: offBoard.name, description: offBoard.work } : thread ? found.current[thread] : undefined
  const name = (thread && board?.nameOf(thread)) ?? gone?.name ?? 'session'
  // Every need Home opens this chat for: the session's own, and any guest's.
  const here = thread && board?.needsIn(thread) || []
  // A guest's under its name: an answer typed here goes to the session.
  const questions = here.flatMap(w => w.asks.map(a => w.id === owner ? a : `${w.name}: ${a}`))
  const kids = cur ? board!.kidsOf(cur) : []
  const kin = cur ? [
    ...all.filter(r => r.s === cur.parent).map(r => ['Parent', r] as const),
    ...kids.map((r, i) => [i ? '' : cur.kids > 1 ? 'Children' : 'Child', r] as const),
  ] : []

  const tab = 'tab' in route ? route.tab : undefined
  const nameOf = (id: string) => board?.nameOf(id) ?? found.current[id]?.name ?? 'a session'
  const unsent = <Unsent outbox={outbox} retry={retry} dismiss={dismiss} nameOf={nameOf} />

  if (!shown) return null
  return <div class={[thread || 'turn' in route ? 'app insession' : 'app', drawer.open ? 'sessions-open' : ''].join(' ').trim()} onTouchStart={drawer.onTouchStart}>
    {/* Picking the hydra already shown changes no screen, which is what shuts the panel. Opening the list of them picks none. */}
    <Sidebar hydras={<div onClick={e => { if ((e.target as Element).closest('[aria-pressed]')) drawer.hide() }}>{choice}</div>} rows={tree} slim={slim && !covers} toggle={() => setSlim(!slim)} current={thread === undefined ? undefined : thread === main ? 'main' : cur?.s.sessionId}
      main={!!main} openMain={() => openThread(main!)} open={openRow}
      views={{ current: tab, asks, open: id => { if (id === tab) drawer.hide(); go(`/${id}`) } }} newTask={newTask} nav={drawer.nav} />
    {drawer.open && <button class="scrim" aria-label="Close sessions" onClick={drawer.hide} />}
    <main class="main" inert={drawer.open}>
      <Tabs current={tab} asks={asks} open={id => go(`/${id}`)} />
      {tab && <header class="top"><MenuButton show={drawer.show} asks={asks} questions={toTurn} /><span>{place}{TABS.find(t => t[0] === tab)?.[1] ?? 'Settings'}</span></header>}
      <p class="lost" role="status">{readAt && (lost || (!fresh && late)) ? `${lost ? 'Offline, as' : 'As'} of ${new Date(readAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}` : lost ? 'Connection lost. Reconnecting…' : ''}</p>
      {boardFailed && !lost && <p class="lost" role="alert">Couldn't read the sessions, so this may be out of date. <button class="btn" onClick={() => void loadBoard()}>Try again</button></p>}
      {'turn' in route ? <Turn place={place} queue={data && owed} stale={boardFailed} unsent={unsent} home={() => go('/home')} open={chatFor} controls={controls} />
      : thread ? <div class={panelOpen ? 'sess paneled' : 'sess'}>
        <SessionHeader key={`${thread} ${owner}`} place={place} name={name} emoji={thread === main ? MAIN_EMOJI : cur?.s.emoji} title={cur?.s.description ?? gone?.description ?? name} cur={cur} kin={kin} others={owed.length - here.length} open={openRow} show={drawer.show} questions={toTurn}
          panel={{ open: panelOpen, covers, toggle: togglePanel }}
          // Where the panel lies over the chat, it closes to show what became of the command.
          // Not while the page may be behind: a command to an ended session would bring it back.
          command={owner && !lost && fresh && !board?.crashed(owner) && thread !== main && chats[thread]?.loaded && !chats[thread].ended ? text => { setOver(undefined); send(thread, text, { command: true }) } : undefined} />
        <div class={width ? 'cols sized' : 'cols'} style={{ '--_work': `${width}px` }}>
          <ChatView key={thread} solo={!panelOpen} covered={drawer.open || (panelOpen && covers)} name={name} thread={thread} chat={chats[thread]} outbox={outbox} failed={unread === thread && !lost} reload={() => loadChat(thread)}
            question={<>
              <div class="tapped"><Held thread={thread} outbox={outbox} undo={dismiss} chat /></div>
              {(questions.length > 0 || data?.cards?.[thread]) && <Question key={questions.join('\n')} asks={questions} stuck={here.some(w => w.mark === 'stuck')} fix={here.filter(w => w.id === 'main').map(restart)[0]}>
                {cardsOf(thread, questions)}
              </Question>}
            </>}
            draft={drafts[thread] ?? ''} setDraft={text => setDrafts(all => ({ ...all, [thread]: text }))} send={(text, files) => send(thread, text, { asks: questions.length ? here.flatMap(asked) : undefined, files })} retry={retry} dismiss={dismiss} />
          {panelOpen && !covers && <Divider width={width} setWidth={setWidth} close={togglePanel} />}
          {panelOpen && <Panel key={`${thread} ${owner}`} phone={covers} thread={thread} name={name} mark={cur?.mark} view={panel.view} setView={view => setPanel(p => ({ ...p, view }))}
            board={data} kids={kids} open={openRow} />}
        </div>
      </div>
      : tab === 'settings' ? <Settings alerts={alerts.phone} on={!!alerts.subscribed} working={all.filter(r => r.mark === 'working').length} />
      : tab === 'fleet' ? <Fleet />
      : tab === 'decisions' ? <Decisions changed={owed.flatMap(w => w.asks).join('\n')} open={c => { found.current[c.thread] ??= { name: c.session, description: c.session }; openThread(c.thread) }} />
      : <Home away={away} alerts={{ ...alerts, line: <>{alerts.line}{otherKey}</> }} unsent={unsent} rows={tree} every={all} rowless={board?.rowless ?? []} unread={data?.board} folded={folded} open={openRow} fold={fold} start={start}
        openThread={chatFor} controls={controls} search={searchEnded} openEnded={openEnded} />}
    </main>
    <Finder every={all} rowless={board?.rowless ?? []} search={searchEnded} current={thread} threadOf={threadOf} openThread={openThread} openEnded={openEnded} />
  </div>
}

// Marks who is getting about by keyboard, so a pointer user is not shown the ring on a chat that was focused for them.
document.addEventListener('keydown', e => { if (e.key === 'Tab') document.documentElement.toggleAttribute('data-keys', true) }, true)
document.addEventListener('pointerdown', () => document.documentElement.toggleAttribute('data-keys', false), true)
watchKeyboard()
keepThePage()
render(<Page />, document.getElementById('root')!)
