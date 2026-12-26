// The phone's sessions panel: whether it is open, and the swipe that opens and shuts it.

import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks'

/** A swipe that opens it starts this close to the left edge. */
export const EDGE_PX = 30
/** How far a finger goes before it counts as a swipe or a scroll. */
export const SLOP_PX = 8
/** How much of the panel's width a swipe crosses to open or shut it. */
const ACROSS = 1 / 3

/** `phone`: the panel is one only there; a desk has its sidebar. `where`: the screen shown, which shuts it on changing. */
export function useDrawer(phone: boolean, where: string) {
  /** The screen it was opened on: on any other it is shut from the first draw, so the chat arrived at is never taken for covered. */
  const [on, setOn] = useState<string>()
  const open = phone && on === where
  const nav = useRef<HTMLElement>(null)
  // Shut by a new screen, and by leaving a phone's width: it does not come back by itself.
  useLayoutEffect(() => setOn(undefined), [where, phone])
  useEffect(() => {
    if (!open) return
    // Also closes a phone's keyboard without scrolling the page behind the drawer.
    // The first one shown: a phone hides the desk's fold button.
    Array.from(nav.current!.querySelectorAll('button')).find(b => b.offsetWidth)!.focus({ preventScroll: true })
    const escape = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); setOn(undefined) } }
    document.addEventListener('keydown', escape, true)
    return () => {
      document.removeEventListener('keydown', escape, true)
      // The page may be scrolled past the button, and stays where it was.
      if (document.activeElement === document.body || nav.current?.contains(document.activeElement)) document.querySelector<HTMLElement>('.menubtn')?.focus({ preventScroll: true })
    }
  }, [open])

  const swipe = useRef<{ x: number; y: number; dx: number; taken: boolean } | undefined>(undefined)
  const settle = () => { const s = nav.current!.style; s.transform = s.visibility = s.transition = '' }
  const move = (e: Event) => {
    const s = swipe.current
    if (!s) return
    const t = (e as TouchEvent).touches[0]!, dx = t.clientX - s.x, dy = t.clientY - s.y
    if (!s.taken) {
      if (Math.max(Math.abs(dx), Math.abs(dy)) < SLOP_PX) return
      // Anything not clearly sideways is a scroll, and stays one.
      if (Math.abs(dx) < 2 * Math.abs(dy)) return void (swipe.current = undefined)
      s.taken = true
    }
    e.preventDefault()
    s.dx = dx
    const width = nav.current!.offsetWidth
    Object.assign(nav.current!.style, { visibility: 'visible', transition: 'none', transform: `translateX(${Math.max(-width, Math.min(0, (open ? 0 : -width) + dx))}px)` })
  }
  const end = (e: Event) => {
    const s = swipe.current
    swipe.current = undefined
    if (!s?.taken) return
    const far = nav.current!.offsetWidth * ACROSS
    settle()
    if (e.type === 'touchend') setOn((open ? s.dx > -far : s.dx > far) ? where : undefined)
  }
  const onTouchStart = (e: TouchEvent) => {
    const t = e.touches[0]!
    // A second finger ends a swipe, and the panel goes back where it was.
    if (swipe.current?.taken) settle()
    // Code or a terminal scrolled sideways takes a finger going right for itself.
    let scrolled = false
    for (let el = e.target as Element | null; el; el = el.parentElement) scrolled ||= el.scrollLeft > 0
    swipe.current = phone && e.touches.length === 1 && (open || (t.clientX <= EDGE_PX && !scrolled)) ? { x: t.clientX, y: t.clientY, dx: 0, taken: false } : undefined
    if (!swipe.current) return
    // Heard on what was touched: taken out of the page mid-swipe, it still gets the rest, and the screen around it would not.
    const at = e.target!, heard = new AbortController()
    const over = (last: Event) => { heard.abort(); end(last) }
    at.addEventListener('touchmove', move, { passive: false, signal: heard.signal })
    at.addEventListener('touchend', over, { signal: heard.signal })
    at.addEventListener('touchcancel', over, { signal: heard.signal })
  }
  return { open, show: () => setOn(where), hide: () => setOn(undefined), nav, onTouchStart }
}
