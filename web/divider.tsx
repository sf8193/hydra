// The line between the chat and what is beside it, the panel or Preview: dragged, or moved with the arrow keys, to set that one's width.

import type { Dispatch, StateUpdater } from 'preact/hooks'
import { useLayoutEffect, useRef } from 'preact/hooks'

/** The narrowest each side gets; layout.css holds a saved width to the same two. */
const PANEL_MIN = 300
const CHAT_MIN = 320
/** What Preview leaves it, which has the room (preview.css). */
const CHAT_BESIDE_PREVIEW = 560
/** A drag let go narrower than this closes the panel. */
const CLOSE_UNDER = PANEL_MIN - 100
const STEP = 24

/** `width`: of what is beside the chat, or null for the design's. `side`: which side of the chat that is on; the line goes between the two. */
export function Divider({ width, setWidth, close, side = 'right', label = 'Panel width' }: { side?: 'left' | 'right'; label?: string; width: number | null; setWidth: Dispatch<StateUpdater<number | null>>; close: () => void }) {
  const line = useRef<HTMLDivElement>(null)
  const drag = useRef<{ from: number | null; grab: number; to?: number } | undefined>(undefined)
  const beside = () => (side === 'right' ? line.current!.nextElementSibling : line.current!.previousElementSibling)!
  const panel = () => beside().getBoundingClientRect()
  // Left of the chat, the panel on its right keeps its own.
  const max = () => Math.max(PANEL_MIN, line.current!.parentElement!.clientWidth - (side === 'left' ? CHAT_BESIDE_PREVIEW + (line.current!.parentElement!.querySelector('.work')?.clientWidth ?? 0) : CHAT_MIN))
  const held = (to: number) => Math.round(Math.max(PANEL_MIN, Math.min(to, max())))
  // From the width as it now stands, held: two keys can come before the page draws. A move that changes nothing on screen keeps a
  // saved width that is wider than a small window shows.
  const move = (next: (now: number) => number) => setWidth(w => {
    const now = held(w ?? panel().width), to = held(next(now))
    return to === now ? w : to
  })
  useLayoutEffect(() => {
    // What a screen reader says the line stands at, which the window changes as much as a drag does.
    // Watched afresh each draw: the panel beside the line is made again when its session changes.
    const el = line.current!
    const sized = new ResizeObserver(() => {
      el.setAttribute('aria-valuenow', String(Math.round(panel().width)))
      el.setAttribute('aria-valuemax', String(max()))
    })
    // Both: a wider window moves the most there is without resizing a dragged panel.
    sized.observe(beside())
    sized.observe(el.parentElement!)
    return () => sized.disconnect()
  })
  return <div class="divide" ref={line} role="separator" tabIndex={0} aria-orientation="vertical" aria-label={label} aria-valuemin={PANEL_MIN}
    onPointerDown={e => {
      if (e.button) return
      e.preventDefault()   // or a browser that does not stop at the capture below selects the chat's words
      e.currentTarget.setPointerCapture(e.pointerId)
      drag.current = { from: width, grab: e.clientX - (side === 'right' ? panel().left : panel().right) }   // held where it was taken, so taking it moves nothing
    }}
    onPointerMove={e => {
      if (!drag.current) return
      const to = drag.current.to = side === 'right' ? panel().right - e.clientX + drag.current.grab : e.clientX - drag.current.grab - panel().left
      move(() => to)
    }}
    // A cancelled touch or pen is no release: it closes nothing.
    onPointerCancel={() => { if (drag.current) drag.current.to = undefined }}
    // Comes however the drag ends, a release outside the window included.
    onLostPointerCapture={() => {
      if (!drag.current) return   // a second button or pointer: its press started no drag
      const { from, to } = drag.current
      drag.current = undefined
      if (to === undefined || to >= CLOSE_UNDER) return
      setWidth(from)
      close()
    }}
    onDblClick={() => setWidth(null)}
    onKeyDown={e => {
      if (e.metaKey || e.ctrlKey || e.altKey) return   // the browser's own, Back among them
      const wider = side === 'right' ? 'ArrowLeft' : 'ArrowRight'
      if (e.key === wider) move(now => now + STEP)
      else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') move(now => now - STEP)
      else if (e.key === 'Enter') setWidth(null)
      else return
      e.preventDefault()
    }} />
}
