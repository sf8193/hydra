// The phone's sessions panel: whether it is open, and the swipe that opens and shuts it.

import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks'

/** A swipe that opens it starts this close to the left edge. */
const EDGE_PX = 30
/** How far a finger goes before it counts as a swipe or a scroll. */
const SLOP_PX = 8

/** `phone`: the panel is one only there; a desk has its sidebar. `where`: the screen shown, which shuts it on changing. */
export function useDrawer(phone: boolean, where: string) {
  const [wanted, setOpen] = useState(false)
  const open = wanted && phone
  const nav = useRef<HTMLElement>(null)
  useLayoutEffect(() => setOpen(false), [where])
  const was = useRef(false)
  useEffect(() => {
    if (open) {
      // Also closes a phone's keyboard.
      nav.current!.querySelector('button')!.focus()
    } else if (was.current && (document.activeElement === document.body || nav.current!.contains(document.activeElement))) {
      document.querySelector<HTMLElement>('.menubtn')?.focus()
    }
    was.current = open
    if (!open) return
    const escape = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); setOpen(false) } }
    document.addEventListener('keydown', escape, true)
    return () => document.removeEventListener('keydown', escape, true)
  }, [open])

  const swipe = useRef<{ x: number; y: number; dx: number; taken: boolean } | undefined>(undefined)
  const settle = () => { const s = nav.current!.style; s.transform = s.visibility = s.transition = '' }
  const touch = {
    onTouchStart: (e: TouchEvent) => {
      const t = e.touches[0]!
      swipe.current = phone && e.touches.length === 1 && (open || t.clientX <= EDGE_PX) ? { x: t.clientX, y: t.clientY, dx: 0, taken: false } : undefined
    },
    onTouchMove: (e: TouchEvent) => {
      const s = swipe.current
      if (!s) return
      const dx = e.touches[0]!.clientX - s.x, dy = e.touches[0]!.clientY - s.y
      if (!s.taken) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) < SLOP_PX) return
        // Up or down is a scroll, and stays one.
        if (Math.abs(dy) > Math.abs(dx)) return void (swipe.current = undefined)
        s.taken = true
      }
      s.dx = dx
      const width = nav.current!.offsetWidth
      Object.assign(nav.current!.style, { visibility: 'visible', transition: 'none', transform: `translateX(${Math.max(-width, Math.min(0, (open ? 0 : -width) + dx))}px)` })
    },
    onTouchEnd: () => {
      const s = swipe.current
      swipe.current = undefined
      if (!s?.taken) return
      const far = nav.current!.offsetWidth / 3
      settle()
      setOpen(open ? s.dx > -far : s.dx > far)
    },
    onTouchCancel: () => { swipe.current = undefined; settle() },
  }
  return { open, show: () => setOpen(true), hide: () => setOpen(false), nav, touch }
}
