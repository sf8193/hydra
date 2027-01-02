// One session's screen: its header, its chat with the open question over the box, and the panel beside it or, on a phone, over it.

import type { ComponentChildren } from 'preact'
import { useEffect, useLayoutEffect, useRef, useState, useMemo } from 'preact/hooks'
import type { QuietRequest } from '../shared/web-api.js'
import type { Fix } from './act.js'
import { answerIds, type Board } from './board.js'
import type { Deck } from './cards.js'
import { ChatView } from './chat.js'
import { chatRefs } from './chatrefs.js'
import { Cited, useCited } from './cited.js'
import { Divider } from './divider.js'
import { MAIN_EMOJI, SessionHeader, type Move } from './frame.js'
import { useGlide } from './glide.js'
import { Held } from './held.js'
import { Interrupt } from './interrupt.js'
import type { ReaderHandle } from './reader.js'
import { chatScreen, useHydra } from './hydra.js'
import type { useLive } from './live.js'
import type { useOutbox } from './outbox.js'
import { Panel, type View } from './panel.js'
import { Preview, usePreview } from './preview.js'
import { needVerb, Question, Reminder } from './question.js'
import { picking } from './quiet.js'
import type { Outgoing } from './store.js'
import { deviceKey, useStored } from './stored.js'
import { OpenPreview } from './to-preview.js'
import type { AskLine } from '../shared/waiting.js'
import type { Row, Waiting } from './tree.js'

/** What of the panel is the same for every chat and hydra: its view, whether it was closed where it starts open, and the width it was dragged to. */
export function usePanelChoice() {
  const [choice, setChoice] = useStored<{ view: View; shut: boolean }>(deviceKey('panel'), { view: 'sum', shut: false })
  const [width, setWidth] = useStored<number | null>(deviceKey('panel.width'), null, undefined, () => localStorage)
  const [previewWidth, setPreviewWidth] = useStored<number | null>(deviceKey('preview.width'), null, undefined, () => localStorage)
  return { choice, setChoice, width, setWidth, previewWidth, setPreviewWidth }
}

/** What a wide Preview leaves the chat, as preview.css has it. */
const CHAT_BESIDE_PREVIEW_PX = 560

/** layout.css says whether a session opens with its panel. Where it does not, the panel lies over the chat. */
const startsShut = () => getComputedStyle(document.documentElement).getPropertyValue('--_panel').trim() === 'shut'

/** The panel of the chat on screen. `covers`: this is a phone, where it lies over the chat. */
export function usePanel(thread: string | undefined, { choice, setChoice, width, setWidth, previewWidth, setPreviewWidth }: ReturnType<typeof usePanelChoice>) {
  /** Where it starts shut, the chat it was opened on: it closes on leaving. */
  const [over, setOver] = useState<string>()
  const [covers, setCovers] = useState(startsShut)
  useEffect(() => {
    const on = () => setCovers(startsShut())
    addEventListener('resize', on)
    return () => removeEventListener('resize', on)
  }, [])
  const open = !!thread && (covers ? over === thread : !choice.shut)
  const uncover = () => setOver(undefined)
  /** Over the chat, the chat whose panel is in the page though shut: under a finger, or sliding away. */
  const [lingers, setLingers] = useState<string>()
  const [dragged, setDragged] = useState(false)
  const box = useRef<HTMLElement>(null)
  useLayoutEffect(() => {
    if (!covers) return setLingers(undefined)
    if (open) return setLingers(thread)
    if (dragged) return
    let back = false
    // None where motion is reduced: it goes at once.
    void Promise.allSettled(box.current?.getAnimations().map(a => a.finished) ?? []).then(() => { if (!back) setLingers(undefined) })
    return () => { back = true }
  }, [covers, open, dragged, thread])
  // Before the next click can land, or it would be undone by this.
  useLayoutEffect(uncover, [thread])
  /** What the session screen leaves as its panel shuts: its Preview. */
  const leaving = useRef<() => void>(undefined)
  const close = () => {
    leaving.current?.()
    if (!open) return
    if (covers) uncover(); else setChoice(p => ({ ...p, shut: true }))
  }
  // Listening as soon as it shows: a key pressed right after opening it counts.
  useLayoutEffect(() => {
    if (!covers || !over) return
    // A dialog's Escape is its own.
    const escape = (e: KeyboardEvent) => { if (e.key === 'Escape' && !document.querySelector('dialog[open]')) close() }
    document.addEventListener('keydown', escape)
    return () => document.removeEventListener('keydown', escape)
  }, [covers, over])
  return {
    covers, open, box, dragged, drawn: covers && !!thread && lingers === thread, close,
    /** One at a time: `leave` runs at every close until the returned function is called. */
    onClose: (leave: () => void) => { leaving.current = leave; return () => { leaving.current = undefined } },
    drag: (on: boolean) => { setDragged(on); if (on) setLingers(thread) },
    width, setWidth, ofPreview: { width: previewWidth, setWidth: setPreviewWidth }, view: choice.view,
    setView: (view: View) => setChoice(p => ({ ...p, view })),
    toggle: () => covers ? setOver(open ? undefined : thread) : setChoice(p => ({ ...p, shut: open })),
    show: () => covers ? setOver(thread) : setChoice(p => ({ ...p, shut: false })),
    /** Shuts it where it lies over the chat; beside one it stays. */
    uncover,
  }
}

/** What can be asked of a chat's session: its menu and ⌘K both take it from here. */
export function sessionActions(thread: string, live: ReturnType<typeof useLive>, panel: ReturnType<typeof usePanel>, send: (text: string, about: Pick<Outgoing, 'command'>) => void, hush: (change: QuietRequest) => void) {
  const { data, board, lost } = live, chat = live.chats[thread], owner = board?.ownerOf(thread)
  // Where the panel lies over the chat, it closes to show what became of the command.
  // Not while the page may be behind: a command to an ended session would bring it back.
  const command = owner && !lost && live.fresh && !board?.crashed(owner) && thread !== data?.mainThread && chat?.loaded && !chat.ended ? (text: string) => { if (panel.covers && panel.open) panel.close(); send(text, { command: true }) } : undefined
  return { command, mute: { until: board?.mutedIn(thread), set: (until: number | null | undefined) => hush(until === undefined ? { kind: 'unmute', thread } : { kind: 'mute', thread, until }) } }
}

/**
 * The key of what belongs to a chat's session, so that it starts afresh with another one. Whose the chat is, the board says: the first time
 * it does is no change, or what was drawn while it was out would vanish and come again.
 */
function useSessionKey(thread: string, board: Board | undefined): string {
  const early = useRef<{ thread: string; owner?: { id: string | undefined } } | undefined>(undefined)
  const owner = board?.ownerOf(thread)
  if (!board) early.current = { thread }
  else if (early.current?.thread === thread) early.current.owner ??= { id: owner }
  const drawn = early.current?.thread === thread ? early.current : undefined
  return drawn && (!drawn.owner || drawn.owner.id === owner) ? thread : `${thread} ${owner}`
}

export function Session({ place, thread, reader, live, outbox, send, panel, sessions, known, restart, star, hush, laterOf, done, deck, under, cards, open, questions, move }: {
  /** Whose session, where the page shows another hydra. */
  place: string
  thread: string
  live: ReturnType<typeof useLive>
  outbox: ReturnType<typeof useOutbox>
  send: (text: string, about: Pick<Outgoing, 'asks' | 'about' | 'card' | 'command' | 'files'>) => void
  panel: ReturnType<typeof usePanel>
  /** The phone's list of sessions, which covers the chat. */
  sessions: { open: boolean; show: () => void }
  /** Who an ended session was, when it was opened from a search: no board row says so. */
  known: { name: string; description: string } | undefined
  restart: (w: Waiting) => Fix | undefined
  star: { on: boolean; toggle: () => void }
  hush: (change: QuietRequest) => void
  /** One reminder's Later. */
  laterOf: (askId: string, about: string) => ComponentChildren
  /** Clears these reminders; absent where it would leave one. */
  done: (lines: readonly AskLine[]) => (() => void) | undefined
  /** Its open decision cards. */
  deck: Deck | undefined
  /** What words typed under its card are for. */
  under: Pick<Outgoing, 'asks' | 'about' | 'card'> | undefined
  /** The buttons under the questions. */
  cards: ComponentChildren
  reader: ReaderHandle
  open: (row: Row) => void
  /** Goes to the question screen. */
  questions: () => void
  move: Move | undefined
}) {
  const hydra = useHydra()
  const { data, board, lost } = live, chat = live.chats[thread]
  const main = thread === data?.mainThread
  const owner = board?.ownerOf(thread), row = board?.rowOf(thread), ofSession = useSessionKey(thread, board)
  // Every need Home opens this chat for: the session's own, and any guest's.
  const needs = board?.needsIn(thread) ?? []
  // A session with no row (crashed, ended, or off the board) is still called by its name.
  const offBoard = needs.find(w => !w.row && w.id === owner)
  const gone = offBoard ? { name: offBoard.name, description: offBoard.work } : known
  const name = board?.nameOf(thread) ?? gone?.name ?? 'session'
  // A guest's under its name: an answer typed here goes to the session.
  // A card's is left to the card, also once it is tapped and the board still lists it.
  const items = needs.flatMap(w => board!.besideCards(w).map(a => ({ a, text: w.id === owner ? a.text : `${w.name}: ${a.text}` })))
  const asks = items.map(n => n.text)
  const { command, mute } = sessionActions(thread, live, panel, send, hush)
  const call = !!board?.callIn(thread), stuck = needs.some(w => w.mark === 'stuck'), later = !!board?.quietIn(thread)
  const fix = needs.filter(w => w.id === 'main').map(restart)[0]
  // The framed card is for something to press: a choice, a merge, a restart.
  const merging = !!board?.mergesIn(thread).length
  const onlyReminders = asks.length > 0 && !deck && !merging && !stuck
  const framed = !!deck || merging || (stuck && asks.length > 0)
  /** The chat whose framed card is one line. Never worked out from the scroll, which minimizing itself moves. */
  const [minIn, setMinIn] = useState<string>()
  const min = minIn === thread, setMin = (on: boolean) => setMinIn(on ? thread : undefined)
  /** What is seen whole before it can be one line: the card on screen, each card and merge not put off, each thing stuck. */
  const whole = [...(deck ? [`on ${deck.card.id}`] : []), ...(deck?.open ?? []).filter(c => !board?.cardOff(thread, c.id)).map(c => c.id),
    ...(board?.mergesDue(thread) ?? []), ...needs.filter(w => w.mark === 'stuck').map(w => w.id)]
  const seen = useRef(whole)
  // Only what was added opens it: one that goes leaves it as the reader had it. With no card there is none to keep down.
  useLayoutEffect(() => { if (!framed || whole.some(w => !seen.current.includes(w))) setMin(false); seen.current = whole })
  /** Every session's name and the address of its chat, for the names a message puts in code. */
  const chats = new Map(board?.every.flatMap(r => { const to = board.threadOf(r.s.sessionId); return to ? [[r.s.name, hydra.hash(chatScreen(to))]] : [] }))
  const cols = useRef<HTMLDivElement>(null)
  const preview = usePreview(thread, chat?.entries ?? [], cols, panel.covers ? { open: panel.open, show: panel.show, hide: panel.uncover } : undefined)
  const named = useCited(thread, chat?.entries ?? [])
  const show = useRef(preview.showNamed)
  show.current = preview.showNamed
  // One function for as long as the session is drawn: a message's words keep what they were given.
  const cites = useMemo(() => ({ open: named, show: (message: string, n: number) => show.current(message, n) }), [named])
  const hasPreview = preview.files.length > 0 || !!preview.cited
  // Beside the chat, Preview opens the panel over the choice to keep it shut, which stands for every other chat.
  const beside = panel.open || preview.open, sizes = preview.open ? panel.ofPreview : panel
  useLayoutEffect(() => panel.onClose(preview.leave))
  const tab = hasPreview ? { on: preview.there, fresh: preview.fresh, pick: preview.show, body: <Preview key={thread} thread={thread} preview={preview} /> } : undefined
  // Sliding away it keeps what it showed: shutting has already left the Preview, and nothing else is to be read for a panel going.
  const showed = useRef(tab)
  if (beside || panel.dragged) showed.current = tab
  useGlide(cols, thread, beside ? preview.open ? 'preview' : panel.view : '')
  return <Cited.Provider value={cites}><OpenPreview.Provider value={preview.showFile}><div class={beside ? 'sess paneled' : 'sess'}>
    <SessionHeader key={ofSession} place={place} name={name} emoji={main ? MAIN_EMOJI : row?.s.emoji} title={row?.s.description ?? gone?.description ?? name} cur={row} kin={row ? kinOf(board!, row) : []}
      star={row && star} others={board?.waiting.filter(w => board.threadOf(w.id) !== thread).length ?? 0} open={open} show={sessions.show} questions={questions} panel={{ open: beside, covers: panel.covers, toggle: beside ? panel.close : panel.toggle }}
      preview={hasPreview ? { open: preview.open, fresh: preview.fresh, toggle: preview.open ? preview.leave : preview.show } : undefined}
      mute={mute} command={command} move={move} />
    <div ref={cols} class={sizes.width ? 'cols sized' : 'cols'} style={{ '--_work': `${sizes.width}px` }}>
      <ChatView key={thread} reader={reader} refs={chatRefs(row?.s, chats)} covered={sessions.open || (panel.open && panel.covers)} name={name} names={board?.every.map(r => r.s.name) ?? []} thread={thread} chat={chat} outbox={outbox.all} failed={live.failedChat === thread && !lost} reload={() => live.loadChat(thread)} loadEarlier={beforePrepend => live.loadEarlier(thread, beforePrepend)} loadingEarlier={live.loadingEarlier.has(thread)}
        live={!lost && live.fresh} interrupt={!lost && live.fresh && chat?.working && <Interrupt key={chat.working} thread={thread} session={chat.working} name={name} reread={() => live.reread(thread)} />}
        onScrollUp={() => { if (!picking(cols.current!)) setMin(true) }}
        question={<>
          <div class="tapped"><Held thread={thread} outbox={outbox.all} undo={outbox.dismiss} chat /></div>
          {onlyReminders ? <Reminder key={items.map(n => n.a.id).join('\n')} later={later} items={items.map(({ a, text }) => ({ text, line: a.need, verb: needVerb(a.need, board!.askOf(a)), put: laterOf(a.id, text), off: !!board?.putOff(a), done: done([a]) }))} />
            : framed && <Question deck={deck} asks={asks} call={call} stuck={stuck} later={later} fix={fix} min={min} setMin={setMin}>{cards}</Question>}
        </>}
        send={(text, files) => send(text, { ...under, asks: under?.asks ?? (needs.some(w => w.asks.length) ? needs.flatMap(answerIds) : undefined), files })} retry={outbox.retry} dismiss={outbox.dismiss} />
      {beside && !panel.covers && <Divider width={sizes.width} setWidth={sizes.setWidth} chatMin={preview.open ? CHAT_BESIDE_PREVIEW_PX : undefined} close={panel.close} />}
      {(beside || panel.drawn) && <Panel key={ofSession} box={panel.box} inert={!beside} phone={panel.covers} thread={thread} name={name} mark={row?.mark}
        view={panel.view}
        // Asks for the panel, as its own button does, so it stays open in the next chat too.
        setView={view => { preview.leave(); panel.setView(view); panel.show() }}
        preview={showed.current}
        board={data} kids={row ? board!.kidsOf(row) : []} open={open} handOff={command && (() => command('handoff'))} />}
    </div>
  </div></OpenPreview.Provider></Cited.Provider>
}

/** Its parent and its children, each with the word before it. */
const kinOf = (board: Board, row: Row) => [
  ...board.every.filter(r => r.s === row.parent).map(r => ['Parent', r] as const),
  ...board.kidsOf(row).map((r, i) => [i ? '' : row.kids > 1 ? 'Children' : 'Child', r] as const),
]
