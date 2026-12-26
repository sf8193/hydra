// A question swiped sideways on a phone: left goes on, right goes back. It never answers.

import { useRef } from 'preact/hooks'
import type { RefObject } from 'preact'
import { EDGE_PX, SLOP_PX } from './drawer.js'

/** How much of its width a swipe crosses to count. */
const ACROSS = 1 / 4
/** How much of the finger's way it follows where there is nothing that way. */
const STIFF = 1 / 5

/** The touch handler for what is around `box`, which moves under the finger. An absent way gives a little and comes back. */
export function useSwipe(box: RefObject<HTMLElement | null>, ways: { left?: () => void; right?: () => void }) {
  const go = useRef(ways)
  go.current = ways
  /** Puts back what a swipe under way has moved: a second finger ends it. */
  const stop = useRef(() => {})
  return (e: TouchEvent) => {
    stop.current()
    const el = box.current, t = e.touches[0]!, target = e.target as Element
    // From the edge it is the sessions list's (drawer.ts). A box being typed in, and code scrolled sideways, keep the finger.
    if (!el || e.touches.length !== 1 || t.clientX <= EDGE_PX || target.closest('input, textarea')) return
    for (let at: Element | null = target; at && at !== el; at = at.parentElement) if (at.scrollWidth > at.clientWidth + 1 && getComputedStyle(at).overflowX !== 'visible' && getComputedStyle(at).overflowX !== 'hidden') return
    const around = el.parentElement!, x = t.clientX, y = t.clientY, heard = new AbortController()
    let dx = 0, taken = false
    const way = () => dx < 0 ? go.current.left : go.current.right
    const settle = () => { heard.abort(); el.style.transform = ''; delete around.dataset.swiped }
    const move = (e: TouchEvent) => {
      const t = e.touches[0]!, dy = t.clientY - y
      dx = t.clientX - x
      if (!taken) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) < SLOP_PX) return
        // Anything not clearly sideways is a scroll, and stays one.
        if (Math.abs(dx) < 2 * Math.abs(dy)) return settle()
        taken = true
      }
      e.preventDefault()
      el.style.transform = `translateX(${way() ? dx : dx * STIFF}px)`
      if (way()) around.dataset.swiped = dx < 0 ? 'left' : 'right'; else delete around.dataset.swiped
    }
    stop.current = settle
    const end = () => { const then = taken && Math.abs(dx) > el.offsetWidth * ACROSS ? way() : undefined; settle(); then?.() }
    // Heard on what was touched: taken out of the page mid-swipe, it still gets the rest.
    target.addEventListener('touchmove', move as EventListener, { passive: false, signal: heard.signal })
    target.addEventListener('touchend', end, { signal: heard.signal })
    target.addEventListener('touchcancel', settle, { signal: heard.signal })
  }
}
