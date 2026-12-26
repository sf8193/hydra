// The line between the chat and its panel: dragged, or moved with the arrow keys, to set the panel's width.

import type { Dispatch, StateUpdater } from 'preact/hooks'
import { useLayoutEffect, useRef } from 'preact/hooks'

/** The narrowest each side gets; page.css holds a saved width to the same two. */
const PANEL_MIN = 300
const CHAT_MIN = 320
/** A drag let go narrower than this closes the panel. */
const CLOSE_UNDER = PANEL_MIN - 100
const STEP = 24

/** `width`: the panel's, or null for the design's. It goes between the chat and the panel. */
export function Divider({ width, setWidth, close }: { width: number | null; setWidth: Dispatch<StateUpdater<number | null>>; close: () => void }) {
  const line = useRef<HTMLDivElement>(null)
  const drag = useRef<{ from: number | null; to?: number } | undefined>(undefined)
  const panel = () => line.current!.nextElementSibling!.getBoundingClientRect()
  const max = () => line.current!.parentElement!.clientWidth - CHAT_MIN
  const held = (to: number) => Math.round(Math.max(PANEL_MIN, Math.min(to, max())))
  // From the width as it now stands, held: two keys can come before the page draws, and a saved width can be wider than shown.
  const step = (by: number) => setWidth(w => held(held(w ?? panel().width) + by))
  useLayoutEffect(() => {
    // What a screen reader says the line stands at, which the window changes as much as a drag does.
    // Watched afresh each draw: the panel beside the line is made again when its session changes.
    const el = line.current!, beside = el.nextElementSibling!
    const sized = new ResizeObserver(() => {
      if (!el.isConnected) return
      el.setAttribute('aria-valuenow', String(Math.round(beside.getBoundingClientRect().width)))
      el.setAttribute('aria-valuemax', String(el.parentElement!.clientWidth - CHAT_MIN))
    })
    sized.observe(beside)
    return () => sized.disconnect()
  })
  return <div class="divide" ref={line} role="separator" tabIndex={0} aria-orientation="vertical" aria-label="Panel width" aria-valuemin={PANEL_MIN}
    onPointerDown={e => {
      if (e.button) return
      e.preventDefault()   // or the drag selects the chat's words
      e.currentTarget.setPointerCapture(e.pointerId)
      drag.current = { from: width }
    }}
    onPointerMove={e => {
      if (!drag.current) return
      drag.current.to = panel().right - e.clientX
      setWidth(held(drag.current.to))
    }}
    // Comes however the drag ends, a release outside the window included.
    onLostPointerCapture={() => {
      const { from, to } = drag.current ?? {}
      drag.current = undefined
      if (to === undefined || to >= CLOSE_UNDER) return
      setWidth(from!)
      close()
    }}
    onDblClick={() => setWidth(null)}
    onKeyDown={e => {
      if (e.key === 'ArrowLeft') step(STEP)
      else if (e.key === 'ArrowRight') step(-STEP)
      else if (e.key === 'Enter') setWidth(null)
      else return
      e.preventDefault()
    }} />
}
