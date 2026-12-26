// Switching sessions from the keyboard: ⌘K (Ctrl+K elsewhere) finds one, ⌘J or a Mac's Control+J goes through what needs the operator (turn.tsx).

import { useEffect, useRef, useState } from 'preact/hooks'
import { useSearch, type Ended, type SearchEnded } from './search.js'
import type { Row, Waiting } from './tree.js'

const APPLE = /Mac|iPhone|iPad/
/** The key the page names for the questions. Safari keeps ⌘J for itself (Jump to Selection), so a Mac is told Control+J. */
const J = APPLE.test(navigator.platform) ? '⌃J' : '⌘J'
export const KEYS_HINT = `⌘K finds a session, ${J} goes through what needs you (Ctrl elsewhere)`

/** The letter pressed with ⌘ (Ctrl elsewhere), and nothing else held. On a Mac, Control+J counts too. */
export const commandOf = (e: KeyboardEvent): string | undefined => {
  // While a word is being composed, Control+J is the input method's (Japanese turns it into Hiragana).
  if (e.isComposing) return undefined
  const apple = APPLE.test(navigator.platform)
  // Control leaves a Russian or Greek layout's own letter in `key`; `code` is where J sits.
  const key = apple && e.ctrlKey && e.code === 'KeyJ' && !/^[a-z]$/i.test(e.key) ? 'j' : e.key.toLowerCase()
  const held = apple ? (e.metaKey && !e.ctrlKey) || (key === 'j' && e.ctrlKey && !e.metaKey) : e.ctrlKey && !e.metaKey
  return held && !e.altKey && !e.shiftKey ? key : undefined
}

/** `thread`: the chat it leads to; an ended one has its own way there. */
type Item = { key: string; thread?: string; action?: true; emoji: string; name: string; what: string; need: boolean; go: () => void }

export function Finder({ every, rowless, search, questions, threadOf, openThread, openEnded, actions }: {
  every: Row[]; rowless: Waiting[]; search: SearchEnded
  /** ⌘J: opens the question screen. Absent on that screen, where the key is its own. */
  questions: (() => void) | undefined
  threadOf: (sessionId: string) => string | undefined
  openThread: (thread: string) => void; openEnded: (ended: Ended) => void
  /** What else can be chosen, by name, once something is typed. */
  actions: { name: string; go: () => void }[]
}) {
  const [typed, setTyped] = useState('')
  const [open, setOpen] = useState(false)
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
  // Those that need the operator first, each group in Home's order.
  const live = [...rows(found.rows), ...lost].sort((a, b) => Number(b.need) - Number(a.need))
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
    if (key !== 'k' && !(key === 'j' && questions)) return
    e.preventDefault()
    e.stopPropagation()
    if (key === 'j') { if (open) shut(); questions!() }
    else if (open) shut()
    else { setTyped(''); setChosen(undefined); setOpen(true); box.current!.showModal() }
  }
  useEffect(() => {
    const on = (e: KeyboardEvent) => keys.current(e)
    addEventListener('keydown', on, true)
    return () => removeEventListener('keydown', on, true)
  }, [])
  useEffect(() => { box.current!.querySelector('[aria-selected=true]')?.scrollIntoView({ block: 'nearest' }) }, [picked])

  // The browser's own dialog: Escape shuts it, and the focus goes back where it was.
  // Its Escape is its own: the panel behind hears none of it.
  return <dialog class="finder" ref={box} aria-label="Find a session" onClose={() => setOpen(false)} onKeyDown={e => { if (e.key === 'Escape') e.stopPropagation() }} onClick={e => { if (e.target === box.current) shut() }}>
    {/* The dialog itself has no padding, so a click on it is a click outside. */}
    <div>
      <input class="box" aria-label="Find a session" placeholder={`Find a session · ${J}: what needs you`} value={typed} autofocus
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
