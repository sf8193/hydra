// The phone's sessions panel: whether it is open, and the swipe that opens and shuts it.

import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks'

/** Left bezel reserved for iOS WebKit's native Back gesture. */
export const BEZEL_PX = 24
/** How far a finger goes before it counts as a swipe or a scroll. */
export const SLOP_PX = 8
/** How much of the panel's width a swipe crosses to open or shut it. */
const ACROSS = 1 / 3
/** Form controls whose own gestures win over opening the panel. */
export const CONTROLS = 'input, textarea, select, [contenteditable]'

/** The element a touch landed on; iOS WebKit can report a Text node. */
export const touchElement = (target: EventTarget | null): Element | null =>
  target instanceof Element ? target : (target as Node | null)?.parentElement ?? null

/** True when `el` can scroll horizontally. */
export function scrollableX(el: Element): boolean {
  if (el.scrollWidth <= el.clientWidth + 1) return false
  const ox = getComputedStyle(el).overflowX
  return ox === 'auto' || ox === 'scroll'
}

/** True when a finger going right can still scroll an ancestor back toward the left. */
function scrolledLeft(target: Element): boolean {
  for (let el: Element | null = target; el; el = el.parentElement) {
    if (el.scrollLeft > 0 && scrollableX(el)) return true
  }
  return false
}

/** Whether a closed panel may open from a touch that starts at `target` and `clientX`. */
function mayOpen(target: Element | null, clientX: number): boolean {
  if (!target || clientX <= BEZEL_PX || target.closest(CONTROLS)) return false
  if ((visualViewport?.scale ?? 1) > 1.01) return false
  if (getSelection()?.isCollapsed === false) return false
  return !scrolledLeft(target)
}

/** `phone`: the panel is one only there; a desk has its sidebar. `where`: the screen shown, which shuts it on changing. */
export function useDrawer(phone: boolean, where: string) {
  /** The screen it was opened on: on any other it is shut from the first draw, so the chat arrived at is never taken for covered. */
  const [on, setOn] = useState<string>()
  const open = phone && on === where
  const nav = useRef<HTMLElement>(null)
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
  const heard = useRef<AbortController | undefined>(undefined)
  // Another hydra takes the panel off the page before the swipe on it is stopped.
  const settle = () => { const s = nav.current?.style; if (s) s.transform = s.visibility = s.transition = '' }
  const stop = (putBack = false) => {
    heard.current?.abort()
    heard.current = undefined
    if (putBack && swipe.current?.taken) settle()
    swipe.current = undefined
  }
  useEffect(() => () => stop(), [])
  // Shut by a new screen, and by leaving a phone's width: it does not come back by itself. A swipe under way ends with it.
  useLayoutEffect(() => { setOn(undefined); stop(true) }, [where, phone])
  const move = (e: Event) => {
    const s = swipe.current
    if (!s) return
    // A second finger ends a swipe, even one that lands on what keeps its touch from the app.
    const { touches } = e as TouchEvent
    if (touches.length !== 1) return stop(true)
    const t = touches[0]!, dx = t.clientX - s.x, dy = t.clientY - s.y
    if (!s.taken) {
      if (Math.max(Math.abs(dx), Math.abs(dy)) < SLOP_PX) return
      // Anything not clearly sideways is a scroll, and stays one.
      // When closed, only a rightward swipe opens the panel; leftward stays with the page.
      if (Math.abs(dx) < 2 * Math.abs(dy) || (!open && dx <= 0)) return stop()
      s.taken = true
    }
    e.preventDefault()
    s.dx = dx
    const width = nav.current!.offsetWidth
    Object.assign(nav.current!.style, { visibility: 'visible', transition: 'none', transform: `translateX(${Math.max(-width, Math.min(0, (open ? 0 : -width) + dx))}px)` })
  }
  const end = (e: Event) => {
    const s = swipe.current
    stop()
    if (!s?.taken) return
    const far = nav.current!.offsetWidth * ACROSS
    settle()
    // A finger still down means there were two, and this one did not move after the other landed.
    if (e.type === 'touchend' && !(e as TouchEvent).touches.length) setOn((open ? s.dx > -far : s.dx > far) ? where : undefined)
  }
  const onTouchStart = (e: TouchEvent) => {
    const t = e.touches[0]!
    // A second finger ends a swipe, and the panel goes back where it was.
    stop(true)
    const target = touchElement(e.target)
    swipe.current = phone && e.touches.length === 1 && (open || mayOpen(target, t.clientX)) ? { x: t.clientX, y: t.clientY, dx: 0, taken: false } : undefined
    if (!swipe.current) return
    // Heard on what was touched: taken out of the page mid-swipe, it still gets the rest, and the screen around it would not.
    const at = e.target!, ac = heard.current = new AbortController()
    at.addEventListener('touchmove', move, { passive: false, signal: ac.signal })
    at.addEventListener('touchend', end, { signal: ac.signal })
    at.addEventListener('touchcancel', end, { signal: ac.signal })
  }
  return { open, show: () => setOn(where), hide: () => setOn(undefined), nav, onTouchStart }
}
