// Which hydra and which of its screens is shown, and what its screens share.

import { render, type ComponentChildren } from 'preact'
import { flushSync } from 'preact/compat'
import { useEffect, useErrorBoundary, useRef, useState } from 'preact/hooks'
import { nowMs } from '../shared/clock.js'
import type { Act, Card, EndedResponse, QuietRequest } from '../shared/web-api.js'
import { Reply, Restart, Unsent } from './act.js'
import { useAlerts, useAlertsFrom, useClearResolvedAlerts } from './alerts.js'
import { useAway } from './away.js'
import { itemsShown } from './board.js'
import { Asked, CardAnswers, Others, useDecks, type Deck } from './cards.js'
import { Later, morning } from './quiet.js'
import { Merges } from './merge.js'
import { Held } from './held.js'
import { Decisions } from './decisions.js'
import { OPENED_AFTER_MS } from '../shared/web-reader.js'
import { useReader } from './reader.js'
import { recall, useStored } from './stored.js'
import { useDrawer } from './drawer.js'
import type { Ended } from './search.js'
import { Finder } from './finder.js'
import { MenuButton, Sidebar, TABS, type Move } from './frame.js'
import { chatPath, chatScreen, HOME, HYDRAS, HydraProvider, placeOf, type Hydra } from './hydra.js'
import { useLive } from './live.js'
import { VoiceProvider, type VoiceTarget } from './mic.js'
import { Home } from './home.js'
import { watchKeyboard } from './keyboard.js'
import { forget, keepThePage } from './offline.js'
import { useOutbox, useStart } from './outbox.js'
import { Session, sessionActions, usePanel, usePanelChoice } from './session.js'
import { Fleet } from './fleet.js'
import { tabIcon } from './tab-icon.js'
import { NAME } from './name.js'
import { useRestarts } from './restarts.js'
import { routeOf, useHash, type Route } from './route.js'
import { Settings } from './settings.js'
import { answeredCards, nextLapse, stands, tappedCards, unanswered, type Outgoing } from './store.js'
import { Switch, type Facts } from './switch.js'
import { Turn } from './turn.js'
import type { BoardNeed } from '../shared/home-board.js'
import { moveChoices, type Row, type Waiting } from './tree.js'

/** Every hydra at once, one of them drawn: the rest go on listening and sending, so their counts are true and what waited goes. */
function Page() {
  const [hash, show] = useHash()
  const [facts, setFacts] = useState<Record<string, Facts>>({})
  const [voices, setVoices] = useState<Record<string, boolean>>({})
  const panel = usePanelChoice(), slim = useState(false)
  const hydras = HYDRAS.filter(h => !facts[h.name]?.refused)
  const { hydra: current, path } = placeOf(hash, hydras)
  const total = hydras.reduce((n, h) => n + (facts[h.name]?.asks ?? 0), 0)
  const elsewhere = (h: Hydra) => total - (facts[h.name]?.asks ?? 0)
  const alerts = useAlerts(elsewhere(HOME))
  // The icon's count, as each alert set it, made true again whenever a board is read here, and the browser's tab with it.
  // Not from kept boards alone: their counts are older than the one the last alert set.
  useEffect(() => {
    if (!Object.values(facts).some(f => f.fresh)) return
    document.title = total ? `(${total}) ${NAME}` : NAME
    tabIcon(total > 0)
    void (navigator as { setAppBadge?: (n: number) => Promise<void> }).setAppBadge?.(total)?.catch(() => {})
  }, [facts])
  const choice = <Switch hydras={hydras.filter(h => h.home || h === current || facts[h.name]?.known)} facts={facts} current={current} />
  const voiceOf = (h: Hydra): VoiceTarget | undefined =>
    voices[h.name] ? { hydra: h, behind: false }
    : voices[h.name] === false && voices[HOME.name] ? { hydra: HOME, behind: true }
    : undefined
  // Sole consumer: web/__tests__/browser-mic.test.ts waits on committed voice state without spying on fetches.
  useEffect(() => {
    if (Object.keys(voices).length) document.documentElement.dataset.voices = JSON.stringify(voices)
    else delete document.documentElement.dataset.voices
  }, [voices])
  return <>{hydras.map(h => <HydraProvider key={h.name} value={h}><VoiceProvider value={voiceOf(h)}><Alone name={h.name} shown={h === current} choice={choice}
    // What it could not draw was kept first, and would break it again once hydra is fixed.
    broke={() => { forget(h); setFacts(all => ({ ...all, [h.name]: { asks: 0, lost: false, known: true } })); setVoices(all => { const { [h.name]: _, ...rest } = all; return rest }) }}>
    <App hydra={h} shown={h === current} route={routeOf(h === current ? path : '')} show={show} panelChoice={panel} slimmed={slim} choice={choice} alerts={alerts} elsewhere={elsewhere(h)}
      report={f => setFacts(all => ({ ...all, [h.name]: f }))}
      reportVoice={v => setVoices(all => all[h.name] === v ? all : { ...all, [h.name]: v })} />
  </Alone></VoiceProvider></HydraProvider>)}</>
}

/** One hydra's answers that this page cannot draw (another version's) take only its own screens down. */
function Alone({ name, shown, broke, choice, children }: { name: string; shown: boolean; broke: () => void; choice: ComponentChildren; children: ComponentChildren }) {
  const [err] = useErrorBoundary(err => { console.error(name, err); broke() })
  if (!err) return <>{children}</>
  return shown ? <div><p class="lost" role="alert">{name} can't be shown here. <button class="btn" onClick={() => location.reload()}>Try again</button></p>{choice}</div> : null
}

function App({ hydra, shown, route, show, panelChoice, slimmed: [slim, setSlim], choice, alerts, elsewhere, report, reportVoice }: {
  hydra: Hydra
  /** It is the one on screen. */
  shown: boolean
  route: Route; show: (hash: string) => void
  panelChoice: ReturnType<typeof usePanelChoice>
  /** Whether the sidebar is collapsed, the same for every hydra. */
  slimmed: readonly [boolean, (slim: boolean) => void]
  /** The switch between hydras. */
  choice: ComponentChildren
  alerts: ReturnType<typeof useAlerts>
  /** How many sessions need the operator on the other hydras. */
  elsewhere: number
  report: (facts: Facts) => void
  reportVoice: (voice: boolean) => void
}) {
  const { call, go } = hydra
  const place = hydra.home ? '' : `${hydra.name} · `
  const thread = 'thread' in route ? route.thread : undefined
  const { deckOf, choose } = useDecks()
  const sends = useOutbox(hydra, id => live.reread(id))
  const outbox = { ...sends, dismiss: (o: Outgoing) => {
    // An answer taken back brings its card back to the screen. One refused had its card back already.
    if (o.act?.kind === 'answer' && stands(o)) choose(o.thread, data?.cards?.[o.thread] ?? [], o.act.id)
    sends.dismiss(o)
  } }
  const reader = useReader(hydra)
  // The question screen reads its own chats.
  const live = useLive(hydra, shown, thread, shown && !('turn' in route), outbox.heard, outbox.sentIn, reader)
  const { data, board, fresh, lost, asOf, loadBoard } = live
  const send = (to: string, text: string, about: Omit<Parameters<typeof outbox.send>[2], 'session'>) => outbox.send(to, text, { ...about, session: board?.writtenTo(to) })
  const restart = useRestarts(hydra, board)
  // Counted once it has stayed on a screen, one in front of the operator.
  useEffect(() => {
    if (!shown || !thread) return
    let wait: ReturnType<typeof setTimeout>
    const start = () => { clearTimeout(wait); if (!document.hidden) wait = setTimeout(() => reader.opened(thread), OPENED_AFTER_MS) }
    start()
    document.addEventListener('visibilitychange', start)
    return () => { clearTimeout(wait); document.removeEventListener('visibilitychange', start) }
  }, [thread, shown])
  const [folded, setFolded] = useState<ReadonlySet<string>>(new Set())
  /** The starred chats, by thread, kept on this device. */
  const [stars, setStars] = useStored<string[]>(hydra.key('stars'), [], undefined, () => localStorage)
  /** The groups folded on Home and in the sidebar, by id. Each hydra has its own. */
  const [foldedGroups, setFoldedGroups] = useStored<string[]>(hydra.key('foldedGroups'), [], undefined, () => localStorage)
  // Over what is stored now, so what was set in another tab stays.
  const flip = (name: string, shown: string[], set: (next: string[]) => void, id: string) => {
    const was = recall<string[]>(hydra.key(name), () => localStorage) ?? []
    set(shown.includes(id) ? was.filter(t => t !== id) : [...was, id])
  }
  const star = (id: string) => ({ on: stars.includes(id), toggle: () => flip('stars', stars, setStars, id) })
  const toggleGroup = (id: string) => flip('foldedGroups', foldedGroups, setFoldedGroups, id)
  /** The ended sessions opened from a search, by thread: no board row says who they were. */
  const found = useRef<Record<string, { name: string; description: string }>>({})
  const panel = usePanel(thread, panelChoice)
  /** Settings' Restart was pressed, or chosen in ⌘K: it asks once more. */
  const [restartAsked, setRestartAsked] = useState(false)

  const startNow = useStart(hydra)
  const start = async (topic: string, files?: string[]) => {
    const got = await startNow(topic, files)
    if ('error' in got) return got.error
    loadBoard()
    go(chatScreen(got.thread))
  }

  // A folded parent hides rows from the lists, not from the counts or an open chat.
  const tree = board?.rows(folded) ?? [], all = board?.every ?? []
  const threadOf = (id: string) => board?.threadOf(id)
  /** A pick can lead to the chat already open (a guest's row): the screen does not change, so the phone's panel is shut here. */
  const openThread = (id: string) => { if (id === thread) drawer.hide(); go(chatScreen(id)) }
  const openRow = (r: Row) => { const id = threadOf(r.s.sessionId); if (id) openThread(id) }
  const ahead = (r: Row) => { const id = threadOf(r.s.sessionId); if (id) live.prefetch(id) }
  const fold = (r: Row) => setFolded(was => { const next = new Set(was); if (!next.delete(r.s.sessionId)) next.add(r.s.sessionId); return next })
  const main = data?.mainThread
  /** A guest's row shares its chat with the owner, whose row carries the star. */
  const rowStar = (r: Row) => { const id = board?.threadOf(r.s.sessionId); return id && board!.ownerOf(id) === r.s.sessionId ? star(id) : undefined }
  const drawer = useDrawer(shown && panel.covers, ('tab' in route ? route.tab : thread) ?? '', thread ? panel : undefined)
  const inTurn = 'turn' in route
  const toTurn = () => go('/turn')
  /** Where the question screen was opened from. */
  const before = useRef('/home')
  if (!inTurn) before.current = thread ? chatScreen(thread) : `/${'tab' in route ? route.tab : 'home'}`
  // Drawn and focused within the tap: an iPhone opens its keyboard only then.
  const newTask = () => {
    flushSync(() => { drawer.hide(); show(hydra.hash('/home')) })
    document.querySelector<HTMLInputElement>('.box')?.focus()
    go('/home')
  }
  const owed = board?.waiting ?? []
  const asks = owed.length
  const otherKey = useAlertsFrom(hydra, alerts.subscribed, alerts.key, elsewhere, fresh && !lost)
  useClearResolvedAlerts(hydra, data, fresh && !lost && !live.failed)
  const away = useAway(reader, shown)
  // The clock alone brings back a card or a question whose answer has stood long enough.
  const [, redraw] = useState(0), lapse = nextLapse(outbox.all)
  useEffect(() => {
    if (lapse === undefined) return
    const wait = setTimeout(() => redraw(n => n + 1), lapse - nowMs() + 50)
    return () => clearTimeout(wait)
  }, [lapse])
  const hasVoice = data && fresh ? !!data.voice : undefined
  useEffect(() => { if (hasVoice !== undefined) reportVoice(hasVoice) }, [hasVoice])
  useEffect(() => report({ asks, lost, known: !!data || live.failed || lost, fresh, ...(live.refused && { refused: true }) }), [data, asks, lost, live.failed, live.refused])
  const searchEnded = (q: string) => call<EndedResponse>(`/api/ended?q=${encodeURIComponent(q)}`)
  const openEnded = (e: Ended) => { found.current[e.thread] = e; openThread(e.thread) }
  const chatFor = (w: Waiting) => { const id = threadOf(w.id); return id ? () => openThread(id) : undefined }

  const moveGroup = (to: string, group: string | null) => void hydra.call(chatPath(to, '/group'), { group }).then(loadBoard, (err: Error) => alert(`Not saved: ${err.message}`))
  /** Over a card, only its line, with every card filed under it; all the chat's for a lone card hydra lists no line for. */
  const later = (to: string, deck: Deck | undefined) => {
    const asks = deck && board?.askedByCard(to, deck.card.id)
    return board && <Later board={board} thread={to} asks={asks?.length || (data?.cards?.[to]?.length ?? 0) > 1 ? asks : undefined} set={live.hush} letter={inTurn ? 'l' : undefined} />
  }
  const laterOf = (to: string, ask: string, about: string) => board && <Later board={board} thread={to} asks={[ask]} about={about} set={live.hush} />
  const tapIn = (to: string) => (label: string, act: Act) => outbox.tap(to, label, act, board?.answeredBy(to, act) ?? [])
  /** Its question was answered in words, which closes no card. */
  const answered = (to: string, c: Card) => { const asks = board?.askedByCard(to, c.id) ?? []; return asks.length > 0 && !unanswered(outbox.all, to, asks).length }
  /** A chat's open decision cards. */
  const deckIn = (to: string) => {
    // One tap a card: it is gone while its answer stands.
    const cards = data?.cards?.[to] ?? [], tapped = (inTurn ? answeredCards : tappedCards)(outbox.all)
    // The question screen leaves out what was put off, its card too: a letter must answer what is shown.
    const left = cards.filter(c => !tapped.has(c.id) && !(inTurn && answered(to, c)))
    const now = left.filter(c => !board?.askedByCard(to, c.id).some(a => board.putOff(to, a)))
    // Elsewhere they show once nothing else is left, to be brought back.
    const open = inTurn || now.length ? now : left
    // No letter while a tap is on its way: a second press must not answer the next question.
    const lettered = (inTurn || to === thread) && !outbox.all.some(o => o.act && o.thread === to && (o.state === 'held' || o.state === 'sending' || o.state === 'waiting'))
    return deckOf(to, open, lettered, tapIn(to))
  }
  /** The cards under what waits, but not under a guest's. */
  const deckFor = (w: Waiting) => { const to = threadOf(w.id); return to && board!.owns(w.id) ? deckIn(to) : undefined }
  /** What words typed under a card are for: that card alone, named where the chat has anything else open, put off or not. */
  const typedUnder = (to: string, deck: Deck): Pick<Outgoing, 'asks' | 'about' | 'card'> => {
    const { id, question } = deck.card, asks = board?.askedByCard(to, id) ?? []
    const more = (data?.cards?.[to]?.length ?? 0) > 1 || board?.mergesIn(to) || board?.needsIn(to).some(w => w.answers.some(a => !asks.includes(a)))
    return { asks, card: id, ...(more && { about: question }) }
  }
  /** The buttons under a chat's question: its decision cards, and the PRs it asks to merge. */
  const cardsOf = (to: string, deck: Deck | undefined) => data && <>
    {deck && <CardAnswers deck={deck} />}
    <Merges thread={to} board={data} outbox={outbox.all} tap={tapIn(to)} />
    {!inTurn && later(to, deck)}
  </>
  /** Done for a chat's plain reminders: absent where it would clear nothing, and while the page may be behind. */
  const doneIn = (thread: string) => !lost && live.fresh && board?.canDoneIn(thread) ? () => live.hush({ kind: 'done', thread, ...itemsShown(board.needsIn(thread)) }) : undefined
  /** The same under what waits, but not under a guest's. */
  const doneFor = (w: Waiting) => { const to = threadOf(w.id); return to && board!.owns(w.id) ? doneIn(to) : undefined }
  /** Done for one reminder: the chat's own where it is the last, or just that one. Absent where it would clear nothing, and while the page may be behind. */
  const doneAsk = (w: Waiting, ask: string, line: BoardNeed | undefined) => {
    const to = threadOf(w.id)
    const how = to && board?.doneOf(to, w, ask, line)
    if (!to || !how || lost || !live.fresh) return undefined
    const change: QuietRequest = how === 'chat' ? { kind: 'done', thread: to, ...itemsShown([w]) }
      : how === 'last' ? { kind: 'clear', thread: to, session: w.id, last: true, asks: [ask, ...w.asks.filter(a => a !== ask)], ...itemsShown([w]) }
      : how === 'ask' ? { kind: 'clear', thread: to, session: w.id, asks: [ask] }
      : { kind: 'clear-item', thread: to, session: w.id, key: how.key, ask }
    return () => live.hush(change)
  }
  /** `early`: too soon after they came for a press to be meant for them. The box takes words at any time. `closed`: its chat, once nothing waits there. */
  const controls = (w: Waiting, deck: Deck | undefined, early = false, closed?: string) => {
    const to = closed ?? threadOf(w.id), fix = closed ? undefined : restart(w), ours = !!closed || board!.owns(w.id)
    // The question screen has its own, and the chat's is in its reminder.
    const done = inTurn ? undefined : doneFor(w)
    const under = to && deck ? typedUnder(to, deck) : undefined, asks = under?.asks ?? w.answers
    return <>
      <div class="picks" inert={early}>
        {fix && <Restart fix={fix} />}
        {to && ours && !closed && cardsOf(to, deck)}
        {done && <button class="btn done" onClick={done}>Done</button>}
      </div>
      {to && ours && <>
        {!inTurn && <Held thread={to} outbox={outbox.all} undo={outbox.dismiss} />}
        <Reply key={to} reader={reader} thread={to} name={w.name}
          send={text => send(to, text, { ...under, asks })} last={outbox.lastFor(to, asks, under?.card)} />
      </>}
    </>
  }

  /** Home's open row: what waits, then `links`, then its controls. */
  const details = (w: Waiting, links?: ComponentChildren) => {
    // No card is drawn under a guest's, so its questions stay.
    const deck = deckFor(w), beside = board!.owns(w.id) ? board!.besideCards(w).map(b => b.ask) : w.asks
    return <>
      {deck ? <><Asked deck={deck} /><Others asks={beside} open={w.mark === 'stuck'} /></> : beside.map(a => <p>{a}</p>)}
      {links}
      {controls(w, deck)}
    </>
  }

  const tab = 'tab' in route ? route.tab : undefined
  const nameOf = (id: string) => board?.nameOf(id) ?? found.current[id]?.name ?? 'a session'
  const unsent = <Unsent outbox={outbox.all} retry={outbox.retry} dismiss={outbox.dismiss} nameOf={nameOf} />

  const openTab = (id: string) => { if (id === tab) drawer.hide(); go(`/${id}`) }
  if (!shown) return null
  const here = thread ? sessionActions(thread, live, panel, (text, about) => send(thread, text, about), live.hush) : undefined
  const chatDeck = thread ? deckIn(thread) : undefined
  const who = thread ? nameOf(thread) : ''
  const command = here?.command
  const groups = data?.board.groups, row = thread ? board?.rowOf(thread) : undefined
  // A command is offered only for a live session that is read now and is not main; a child follows its parent's group.
  const move: Move | undefined = thread && command && groups?.length && row?.depth === 0
    ? { to: moveChoices(groups, row.group), set: group => moveGroup(thread, group) }
    : undefined
  const [starred, rest] = board?.starredSplit(stars, folded) ?? [[], []]
  const actions = [
    ...(command ? [{ name: `Hand off ${who}`, go: () => command('handoff') }] : []),
    ...(command && here.mute.until === undefined ? [{ name: `Mute ${who} until tomorrow`, go: () => here.mute.set(morning()) }, { name: `Mute ${who}`, go: () => here.mute.set(null) }] : []),
    // Wherever the header offers Turn on: an ended chat can still be muted.
    ...(here && here.mute.until !== undefined ? [{ name: `Unmute ${who}`, go: () => here.mute.set(undefined) }] : []),
    ...(move?.to.filter(g => !g.current).map(g => ({ name: `Move ${who} to ${g.label}`, go: () => move.set(g.id) })) ?? []),
    ...(asks ? [{ name: 'Go through what needs you', go: toTurn }] : []),
    { name: 'Fleet', go: () => openTab('fleet') },
    { name: 'Decisions', go: () => openTab('decisions') },
    { name: 'Settings', go: () => openTab('settings') },
    { name: 'Restart hydra', go: () => { setRestartAsked(true); openTab('settings') } },
    { name: 'New session', go: newTask },
  ]
  return <div class={[thread || inTurn ? 'app insession' : 'app', drawer.open ? 'sessions-open' : ''].join(' ').trim()} onTouchStart={drawer.onTouchStart}>
    {/* Picking the hydra already shown changes no screen, which is what shuts the panel. Opening the list of them picks none. */}
    <Sidebar hydras={<div onClick={e => { if ((e.target as Element).closest('[aria-pressed]')) drawer.hide() }}>{choice}</div>} starred={starred} rest={rest} every={groups?.length ? board!.starredSplit(stars, new Set())[1] : []} groups={groups} shut={foldedGroups} toggleGroup={toggleGroup} star={rowStar} folded={folded} fold={fold} slim={slim && !panel.covers} toggle={() => setSlim(!slim)} current={thread === undefined ? undefined : thread === main ? 'main' : board?.rowOf(thread)?.s.sessionId}
      main={!!main} openMain={() => openThread(main!)} open={openRow} ahead={ahead} aheadMain={() => live.prefetch(main!)}
      views={{ current: tab, asks, open: openTab, questions: toTurn }} newTask={newTask} nav={drawer.nav} />
    {drawer.open && <button class="scrim" aria-label="Close sessions" onClick={drawer.hide} />}
    <main class="main" inert={drawer.open}>
      {tab && <header class="top"><MenuButton show={drawer.show} asks={asks} questions={toTurn} /><span>{place}{TABS.find(t => t[0] === tab)?.[1] ?? 'Settings'}</span></header>}
      <p class="lost" role="status">{asOf ? `${lost ? 'Offline, as' : 'As'} of ${new Date(asOf).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}` : lost ? 'Connection lost. Reconnecting…' : ''}</p>
      {live.failed && !lost && <p class="lost" role="alert">Couldn't read the sessions, so this may be out of date. <button class="btn" onClick={loadBoard}>Try again</button></p>}
      {inTurn ? <Turn place={place} queue={data && owed} stale={live.failed} unsent={unsent} home={() => go('/home')} leave={() => go(before.current)} open={chatFor}
        live={live} outbox={outbox} nameOf={nameOf} reader={reader} controls={controls} deckOf={deckFor} later={(w, deck) => { const to = threadOf(w.id); return to && board!.owns(w.id) ? later(to, deck) : null }} done={doneFor} />
      : thread ? <Session place={place} thread={thread} reader={reader} live={live} outbox={outbox} send={(text, about) => send(thread, text, about)} panel={panel} sessions={drawer} known={found.current[thread]}
        restart={restart} hush={live.hush} laterOf={(ask, about) => laterOf(thread, ask, about)} done={doneAsk} star={star(thread)} deck={chatDeck} under={chatDeck && typedUnder(thread, chatDeck)} cards={cardsOf(thread, chatDeck)} open={openRow} questions={toTurn} move={move} />
      : tab === 'settings' ? <Settings alerts={alerts.phone} on={!!alerts.subscribed} working={all.filter(r => r.mark === 'working').length} asked={restartAsked} setAsked={setRestartAsked} />
      : tab === 'fleet' ? <Fleet />
      : tab === 'decisions' ? <Decisions changed={owed.flatMap(w => w.asks).join('\n')} open={c => { found.current[c.thread] ??= { name: c.session, description: c.session }; openThread(c.thread) }} />
      : <Home away={away} alerts={{ ...alerts, line: <>{alerts.line}{otherKey}</> }} unsent={unsent} rows={tree} every={all} groups={groups} shut={foldedGroups} toggleGroup={toggleGroup} rowless={board?.rowless ?? []} waiting={owed} unread={data?.board} folded={folded} open={openRow} ahead={ahead} fold={fold} start={start}
        openThread={chatFor} details={details} search={searchEnded} openEnded={openEnded} />}
    </main>
    <Finder openings={reader.openings} current={thread} main={main} every={all} rowless={board?.rowless ?? []} search={searchEnded} questions={inTurn ? undefined : toTurn} threadOf={threadOf} openThread={openThread} openEnded={openEnded} actions={actions} />
  </div>
}

// Marks who is getting about by keyboard, so a pointer user is not shown the ring on a chat that was focused for them.
document.addEventListener('keydown', e => { if (e.key === 'Tab') document.documentElement.toggleAttribute('data-keys', true) }, true)
document.addEventListener('pointerdown', () => document.documentElement.toggleAttribute('data-keys', false), true)
watchKeyboard()
keepThePage()
render(<Page />, document.getElementById('root')!)
