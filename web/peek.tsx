// What a session in the sidebar is doing, shown beside it while the pointer rests on its row or the keyboard is on it. From the board alone.

import { useEffect, useRef, useState } from 'preact/hooks'
import { doing, planLabel, type Row } from './tree.js'

const PEEK_AFTER_MS = 500
/** Between the sidebar and the card. */
const GAP_PX = 4

/** The step it is on, then what it waits for or how far its checklist is. None: no card. */
export const peekOf = (r: Row): string[] => {
  // With no step declared, what it is doing is its next step, which may be the very thing it waits for.
  const step = doing(r.s)
  return [r.asks.some(a => a.text === step) ? '' : step, r.need ?? (r.s.plan ? planLabel(r.s.plan) : '')].filter(Boolean)
}

/** A mouse resting this long on a session means to open it. */
const INTENT_MS = 80

/** Adds to what a session's button does: `go` once it looks likely to be opened, by a mouse resting on it or by any press. */
export function useIntent() {
  const wait = useRef<ReturnType<typeof setTimeout>>(undefined)
  const stop = () => clearTimeout(wait.current)
  useEffect(() => stop, [])
  return <T extends { onPointerEnter: (e: PointerEvent) => void; onPointerLeave: () => void }>(go: () => void, also?: T) => ({
    ...also,
    onPointerEnter: (e: PointerEvent) => {
      also?.onPointerEnter(e)
      stop()
      if (e.pointerType === 'mouse') wait.current = setTimeout(go, INTENT_MS)
    },
    onPointerLeave: () => { also?.onPointerLeave(); stop() },
    onPointerDown: (e: PointerEvent) => { stop(); if (e.button === 0) go() },
  })
}

export function usePeek(rows: Row[], slim: boolean) {
  const [at, setAt] = useState<{ id: string; row: HTMLElement; top: number; left: number; named: boolean }>()
  const wait = useRef<ReturnType<typeof setTimeout>>(undefined)
  // A phone has no pointer to rest, and a tap would leave the card up.
  const hovers = matchMedia('(hover: hover) and (pointer: fine)').matches
  const hide = () => { clearTimeout(wait.current); setAt(undefined) }
  const show = (id: string, row: HTMLElement) => {
    hide()
    if (hovers) wait.current = setTimeout(() => {
      // Gone from the board while waited on.
      if (!row.isConnected) return
      const box = row.getBoundingClientRect()
      const name = row.querySelector('.sid')!
      // The card stands in for the tooltip, so it names a session whose row can't: icons only, or cut short.
      setAt({ id, row, top: box.top, left: row.closest('nav')!.getBoundingClientRect().right + GAP_PX, named: slim || name.scrollWidth > name.clientWidth })
    }, PEEK_AFTER_MS)
  }
  useEffect(() => {
    const escape = (e: KeyboardEvent) => { if (e.key === 'Escape') hide() }
    // Only the sidebar's own scroll moves the row from the card: a chat following its replies does not. One still waited for is measured when
    // it comes, and a row the keyboard scrolled into view keeps it.
    const scrolled = (e: Event) => { if ((e.target as Element).closest?.('.side')) setAt(undefined) }
    addEventListener('keydown', escape, true)
    addEventListener('scroll', scrolled, true)
    return () => { clearTimeout(wait.current); removeEventListener('keydown', escape, true); removeEventListener('scroll', scrolled, true) }
  }, [])
  // Rows added above move the one the keyboard is on: the card goes with it.
  useEffect(() => {
    if (!at) return
    // A row that left the board has no place: kept, the card would come back with it at the top of the screen.
    if (!at.row.isConnected) return setAt(undefined)
    const { top } = at.row.getBoundingClientRect()
    if (top !== at.top) setAt({ ...at, top })
  })
  const shown = at && rows.find(r => r.s.sessionId === at.id)
  const lines = shown ? peekOf(shown) : []
  return {
    /** For a row's button. */
    on: (r: Row) => ({
      // The browser's own tooltip would come up over the card.
      title: hovers && peekOf(r).length ? undefined : r.s.name,
      'aria-description': peekOf(r).join('. ') || undefined,
      onPointerEnter: (e: PointerEvent) => show(r.s.sessionId, e.currentTarget as HTMLElement),
      onPointerLeave: hide,
      // A click focuses too: only the keyboard's focus asks.
      onFocus: (e: FocusEvent) => { const row = e.currentTarget as HTMLElement; if (row.matches(':focus-visible')) show(r.s.sessionId, row) },
      onBlur: hide,
    }),
    hide,
    card: lines.length > 0 && <div class="glance" aria-hidden="true" style={{ top: at!.top, left: at!.left }}>
      {at!.named && <b>{shown!.s.name}</b>}
      {lines.map(l => <span key={l}>{l}</span>)}
    </div>,
  }
}
