// The phone's sessions panel: whether it is open. And the one swipe that moves it, or a chat's panel.

import type { RefObject } from 'preact'
import { flushSync } from 'preact/compat'
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks'

/** Left bezel reserved for iOS WebKit's native Back gesture. */
export const BEZEL_PX = 24
/** How far a finger goes before it counts as a swipe or a scroll. */
export const SLOP_PX = 8
/** How much of the panel's width a swipe crosses to open or shut it. */
const ACROSS = 1 / 3
/** Above this scale the page is pinch-zoomed. */
export const ZOOM_SCALE = 1.01
/** Form controls whose own gestures win over opening the panel. */
export const CONTROLS = 'input, textarea, select, [contenteditable]'

/** The element a touch landed on; iOS WebKit can report a Text node. */
export const touchElement = (target: EventTarget | null): Element | null =>
  target instanceof Element ? target : (target as Node | null)?.parentElement ?? null

const SCROLLS = new Set(['auto', 'scroll', 'overlay'])
/** True when `el` can scroll along `axis`. */
export function scrollable(el: Element, axis: 'x' | 'y'): boolean {
  if (axis === 'x' ? el.scrollWidth <= el.clientWidth + 1 : el.scrollHeight <= el.clientHeight + 1) return false
  return SCROLLS.has(getComputedStyle(el)[axis === 'x' ? 'overflowX' : 'overflowY'])
}

/** True when `target` or an ancestor scrolls sideways and `left` says the finger's way has room. */
function scrolls(target: Element, left: (el: Element) => boolean): boolean {
  for (let el: Element | null = target; el; el = el.parentElement) {
    if (left(el) && scrollable(el, 'x')) return true
  }
  return false
}

/** Whether a sideways swipe from `target` is free to move a panel: not typing, zoomed or selecting. */
const free = (target: Element | null): target is Element =>
  !!target && !target.closest(CONTROLS) && (visualViewport?.scale ?? 1) <= ZOOM_SCALE && getSelection()?.isCollapsed !== false

/** A chat's panel, as it lies over the chat on a phone. */
type Over = {
  open: boolean; show: () => void
  /** As its own button shuts it. */
  close: () => void
  /** Puts a shut one in the page for a finger to bring, or lets it go. */
  drag: (on: boolean) => void
  box: RefObject<HTMLElement | null>
}

/**
 * `phone`: the panels lie over the screen only there. `where`: the screen shown, which shuts the sessions on changing. `over`: that screen's
 * chat panel, absent where it has none. A rightward swipe shuts it while it is open, and opens the sessions otherwise.
 */
export function useDrawer(phone: boolean, where: string, over: Over | undefined) {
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

  /** `el`: what it moves, once the finger has shown its way. */
  const swipe = useRef<{ x: number; y: number; dx: number; right: boolean; left: boolean; el?: HTMLElement; sessions?: boolean } | undefined>(undefined)
  const heard = useRef<AbortController | undefined>(undefined)
  /** Ends the swipe under way, if any, and puts what it moved back where it was. */
  const stop = () => {
    heard.current?.abort()
    heard.current = undefined
    // Another hydra takes the panel off the page before the swipe on it is stopped.
    const el = swipe.current?.el
    if (el) {
      el.style.transform = el.style.visibility = el.style.transition = ''
      delete el.dataset.dragged
      if (!swipe.current!.sessions) over?.drag(false)
    }
    swipe.current = undefined
  }
  // Shut by a new screen, and by leaving a phone's width: it does not come back by itself.
  useLayoutEffect(() => setOn(undefined), [where, phone])
  // A swipe does not outlive what it began on: however a panel opened or shut, or the screen under it.
  useLayoutEffect(() => stop, [open, over?.open, where, phone])
  const move = (e: Event) => {
    const s = swipe.current
    if (!s) return
    const t = (e as TouchEvent).touches[0]!, dx = t.clientX - s.x, dy = t.clientY - s.y
    if (!s.el) {
      if (Math.max(Math.abs(dx), Math.abs(dy)) < SLOP_PX) return
      // Anything not clearly sideways is a scroll, and stays one; so is a way with nothing to move.
      if (Math.abs(dx) < 2 * Math.abs(dy) || !(dx > 0 ? s.right : s.left)) return stop()
      s.sessions = open || (dx > 0 && !over?.open)
      // A shut one is drawn at once: it has to be there for this very move.
      if (!s.sessions && !over!.open) flushSync(() => over!.drag(true))
      s.el = (s.sessions ? nav : over!.box).current!
      s.el.dataset.dragged = ''
    }
    e.preventDefault()
    s.dx = dx
    const width = s.el.offsetWidth
    // The sessions come from the left, a chat's panel from the right.
    const [from, to] = s.sessions ? [-width, 0] : [0, width]
    const rest = (s.sessions ? open : over!.open) ? 0 : from || to
    Object.assign(s.el.style, { visibility: 'visible', transition: 'none', transform: `translateX(${Math.max(from, Math.min(to, rest + dx))}px)` })
  }
  const end = (e: Event) => {
    const s = swipe.current
    // A chat handed to another session draws its panel anew: what the finger moved is gone, and its swipe with it.
    if (!s?.el?.isConnected || e.type !== 'touchend') return stop()
    const far = s.el.offsetWidth * ACROSS
    stop()
    if (s.sessions) setOn((open ? s.dx > -far : s.dx > far) ? where : undefined)
    else if (over!.open) { if (s.dx > far) over!.close() }
    else if (s.dx < -far) over!.show()
  }
  const onTouchStart = (e: TouchEvent) => {
    const t = e.touches[0]!
    const target = touchElement(e.target)
    swipe.current = undefined
    if (!phone || e.touches.length !== 1) return
    // From the left bezel a rightward swipe is iOS Back.
    const rightward = free(target) && t.clientX > BEZEL_PX && !scrolls(target, el => el.scrollLeft > 0)
    const right = open || rightward
    const left = open || (!!over && !over.open && free(target) && !scrolls(target, el => el.scrollLeft + el.clientWidth < el.scrollWidth - 1))
    if (!right && !left) return
    swipe.current = { x: t.clientX, y: t.clientY, dx: 0, right, left }
    // Heard on what was touched: taken out of the page mid-swipe, it still gets the rest, and the screen around it would not.
    const at = e.target!, ac = heard.current = new AbortController()
    // A second finger ends it, and so does Escape. Heard on the way down: some of what a finger can land on keeps its touch from the app.
    document.addEventListener('touchstart', stop, { capture: true, signal: ac.signal })
    document.addEventListener('keydown', k => { if (k.key === 'Escape') stop() }, { capture: true, signal: ac.signal })
    at.addEventListener('touchmove', move, { passive: false, signal: ac.signal })
    at.addEventListener('touchend', end, { signal: ac.signal })
    at.addEventListener('touchcancel', end, { signal: ac.signal })
  }
  return { open, show: () => setOn(where), hide: () => setOn(undefined), nav, onTouchStart }
}
