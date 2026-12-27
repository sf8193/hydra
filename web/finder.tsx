// Switching sessions from the keyboard: ⌘K (Ctrl+K elsewhere) finds one, ⌘B goes through what needs the operator (turn.tsx).

import { useEffect, useRef, useState } from 'preact/hooks'
import { nowMs } from '../shared/clock.js'
import { MAIN_EMOJI } from '../shared/web-fleet.js'
import type { Opened } from '../shared/web-reader.js'
import { ranked } from './frecency.js'
import { useSearch, type Ended, type SearchEnded } from './search.js'
import { MAIN_WORK, type Row, type Waiting } from './tree.js'

export const KEYS_HINT = '⌘K finds a session, ⌘B goes through what needs you (Ctrl elsewhere)'

const APPLE = /Mac|iPhone|iPad/

/** The letter pressed with ⌘ (Ctrl elsewhere), and nothing else held. */
export const commandOf = (e: KeyboardEvent): string | undefined => {
  // While a word is being composed, the key is the input method's.
  if (e.isComposing || e.altKey || e.shiftKey || !(APPLE.test(navigator.platform) ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey)) return undefined
  // A Russian or Greek layout can leave its own letter in `key`; `code` is where the Latin one sits.
  return /^[a-z]$/i.test(e.key) || !e.code.startsWith('Key') ? e.key.toLowerCase() : e.code.slice(3).toLowerCase()
}
/** The key that goes to what needs the operator. ⌘B is the one named; ⌘J also works where a browser hands it over (Safari keeps it). */
export const asksQuestions = (key: string | undefined): boolean => key === 'b' || key === 'j'

/** `thread`: the chat it leads to; an ended one has its own way there. */
type Item = { key: string; thread?: string; action?: true; emoji: string; name: string; what: string; need: boolean; go: () => void }

export function Finder({ openings, current, main, every, rowless, search, questions, threadOf, openThread, openEnded, actions }: {
  every: Row[]; rowless: Waiting[]; search: SearchEnded
  openings: () => Opened
  /** The chat on screen, and main's, which no row stands for. */
  current: string | undefined; main: string | undefined
  /** ⌘B: opens the question screen. Absent on that screen, where the key is its own. */
  questions: (() => void) | undefined
  threadOf: (sessionId: string) => string | undefined
  openThread: (thread: string) => void; openEnded: (ended: Ended) => void
  /** What else can be chosen, by name, once something is typed. */
  actions: { name: string; go: () => void }[]
}) {
  const [typed, setTyped] = useState('')
  const [open, setOpen] = useState(false)
  /** The openings as ⌘K found them: one made meanwhile, here or on another device, moves nothing under the pointer or the arrows. */
  const [taken, setTaken] = useState<{ opened: Opened; current: string | undefined; at: number }>({ opened: {}, current: undefined, at: 0 })
  /** The one arrowed to, by key: a board read re-sorts the list under it. */
  const [chosen, setChosen] = useState<string>()
  const box = useRef<HTMLDialogElement>(null)
  const found = useSearch(open ? typed : '', every, rowless, search)

  // A row or a waiting one with no chat of its own has nowhere to go.
  const item = (id: string, emoji: string, name: string, what: string, need: boolean): (Item & { thread: string })[] => {
    const thread = threadOf(id)
    return thread ? [{ key: id, thread, emoji, name, what, need, go: () => openThread(thread) }] : []
  }
  const rows = (list: Row[]) => list.flatMap(r => item(r.s.sessionId, r.s.emoji, r.s.name, r.s.description, !!r.need && !r.later))
  const lost = found.rowless.flatMap(w => item(w.id, '', w.name, w.work, true))
  const sessions = [...rows(found.rows), ...lost]
  if (main && `main ${MAIN_WORK}`.includes(found.query) && !sessions.some(i => i.key === 'main')) sessions.push({ key: 'main', thread: main, emoji: MAIN_EMOJI, name: 'main', what: MAIN_WORK, need: false, go: () => openThread(main) })
  const live = ranked(sessions, found.query, taken.opened, taken.current, taken.at)
  const ended: Item[] = Array.isArray(found.ended) ? found.ended.map(e => ({ key: e.thread, emoji: e.emoji, name: e.name, what: e.description, need: false, go: () => openEnded(e) })) : []
  const wanted = typed.trim().toLowerCase()
  // Below the sessions, so what is typed still finds a session first.
  const acts: Item[] = wanted ? actions.filter(a => a.name.toLowerCase().includes(wanted)).map(a => ({ ...a, key: `do:${a.name}`, action: true, emoji: '›', what: 'Action', need: false })) : []
  const items = open ? [...live, ...ended, ...acts] : []
  const picked = Math.max(0, items.findIndex(i => i.key === chosen))

  const shut = () => box.current!.close()
  const pick = (i: Item) => { shut(); i.go() }

  // Heard before the page: these keys never reach a terminal or a draft.
  const keys = useRef((_: KeyboardEvent) => {})
  keys.current = e => {
    const key = commandOf(e)
    const ask = asksQuestions(key)
    if (key !== 'k' && !(ask && questions)) return
    e.preventDefault()
    e.stopPropagation()
    if (ask) { shut(); questions!() }
    else if (box.current!.open) shut()
    else { setTyped(''); setChosen(undefined); setTaken({ opened: openings(), current, at: nowMs() }); setOpen(true); box.current!.showModal() }
  }
  useEffect(() => {
    const on = (e: KeyboardEvent) => keys.current(e)
    addEventListener('keydown', on, true)
    return () => removeEventListener('keydown', on, true)
  }, [])
  useEffect(() => { box.current!.querySelector('[aria-selected=true]')?.scrollIntoView({ block: 'nearest' }) }, [picked])

  // The browser's own dialog: Escape shuts it, and the focus goes back where it was.
  // Its Escape is its own: the panel behind hears none of it.
  // The close event is queued: ⌘K may have reopened the dialog by the time it is heard.
  return <dialog class="finder" ref={box} aria-label="Find a session" onClose={e => setOpen(e.currentTarget.open)} onKeyDown={e => { if (e.key === 'Escape') e.stopPropagation() }} onTouchStart={e => e.stopPropagation()} onClick={e => { if (e.target === box.current) shut() }}>
    {/* The dialog itself has no padding, so a click on it is a click outside. */}
    <div>
      <input class="box" aria-label="Find a session" placeholder="Find a session · ⌘B: what needs you" value={typed} autofocus
        role="combobox" aria-expanded={open} aria-controls="found" aria-activedescendant={items[picked] && `found-${picked}`}
        onInput={e => { setTyped(e.currentTarget.value); setChosen(undefined) }}
        onKeyDown={e => {
          if (e.isComposing) return
          const step = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0
          if (step && items.length) { e.preventDefault(); setChosen(items[(picked + step + items.length) % items.length]!.key) }
          const to = items[picked]
          if (e.key !== 'Enter' || !to) return
          e.preventDefault()
          // While ended sessions are still being looked for, one may yet come above an action: only an arrow chooses it.
          if (!to.action || chosen === to.key || found.ended !== undefined) pick(to)
        }} />
      <ul id="found" role="listbox" aria-label="Sessions">
        {items.map((i, n) => <li key={i.key} id={`found-${n}`} class={i.action && 'do'} role="option" aria-selected={n === picked} onClick={() => pick(i)}>
          <span class="em" aria-hidden="true">{i.emoji}</span><b>{i.name}</b><span class="mute what">{i.what}</span>
          {i.need && <span class="dot" data-s="you" role="img" aria-label="Needs you" />}
        </li>)}
      </ul>
      {!!found.query && !items.length && found.ended !== undefined && <p class="mute sm">No session matches.</p>}
      {found.ended && 'error' in found.ended && <p class="failed sm" role="alert">Couldn't search ended sessions: {found.ended.error}</p>}
    </div>
  </dialog>
}
