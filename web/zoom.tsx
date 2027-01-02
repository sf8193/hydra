// A drawing that zooms and moves: by wheel, by one finger or the mouse, by two fingers, and by its buttons.

import { useRef, useState } from 'preact/hooks'

const MOST = 12, STEP = 1.4
/** How much of a wheel's turn doubles it, px. */
const WHEEL_PX = 400
type View = { scale: number; x: number; y: number }
const FIT: View = { scale: 1, x: 0, y: 0 }

/** Scaled by `by`, with the point at `x`, `y` (from the middle) staying where it is. Never smaller than the whole of it. */
export function zoomed(v: View, by: number, x = 0, y = 0): View {
  const scale = Math.max(1, Math.min(MOST, v.scale * by)), k = scale / v.scale
  return scale === 1 ? FIT : { scale, x: x - (x - v.x) * k, y: y - (y - v.y) * k }
}

/** `themed`: drawn in the page's own colours, so it lies on the page's background, not on light paper. */
export function Zoom({ src, name, themed }: { src: string; name: string; themed?: boolean }) {
  const [view, setView] = useState(FIT)
  const box = useRef<HTMLDivElement>(null)
  /** The fingers down, or the mouse's button. */
  const down = useRef(new Map<number, { x: number; y: number }>())
  const from = (e: { clientX: number; clientY: number }) => { const r = box.current!.getBoundingClientRect(); return { x: e.clientX - r.x - r.width / 2, y: e.clientY - r.y - r.height / 2 } }
  const move = (e: PointerEvent) => {
    const was = down.current.get(e.pointerId)
    if (!was) return
    const now = from(e), other = [...down.current].find(([id]) => id !== e.pointerId)?.[1]
    down.current.set(e.pointerId, now)
    if (!other) return setView(v => v.scale === 1 ? v : { ...v, x: v.x + now.x - was.x, y: v.y + now.y - was.y })
    const apart = (p: typeof now) => Math.hypot(p.x - other.x, p.y - other.y)
    setView(v => zoomed(v, apart(now) / Math.max(1, apart(was)), (now.x + other.x) / 2, (now.y + other.y) / 2))
  }
  const up = (e: PointerEvent) => down.current.delete(e.pointerId)
  return <div class={themed ? 'zoom themed' : 'zoom'} ref={box} onWheel={e => { e.preventDefault(); const p = from(e); setView(v => zoomed(v, 2 ** (-e.deltaY / WHEEL_PX * (e.ctrlKey ? 4 : 1)), p.x, p.y)) }}
    // Not the start of a swipe on what is around it.
    onTouchStart={e => e.stopPropagation()}
    onPointerDown={e => { if (e.button || (e.target as Element).closest('button')) return; box.current!.setPointerCapture(e.pointerId); down.current.set(e.pointerId, from(e)) }}
    onPointerMove={move} onPointerUp={up} onPointerCancel={up} onDblClick={e => { if (!(e.target as Element).closest('button')) setView(FIT) }}>
    <img draggable={false} src={src} crossOrigin="anonymous" alt={name} style={{ transform: `translate(${view.x}px,${view.y}px) scale(${view.scale})` }} />
    <div class="zb"><button aria-label="Zoom out" onClick={() => setView(v => zoomed(v, 1 / STEP))}>−</button><button onClick={() => setView(FIT)}>Fit</button><button aria-label="Zoom in" onClick={() => setView(v => zoomed(v, STEP))}>+</button></div>
  </div>
}
