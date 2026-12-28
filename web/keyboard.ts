// The part of the screen a phone's keyboard leaves free. iOS slides the page under the keyboard instead of shrinking it, so
// layout.css takes the session screen's height and top edge from here.

import { SLOP_PX } from './drawer.js'

/** A finger is what types: on a phone or a tablet. */
export const touch = () => matchMedia('(pointer: coarse)').matches

/** An iPhone or iPad, whatever the browser. */
export const ios = () => !!globalThis.CSS?.supports('-webkit-touch-callout', 'none')

/** How much height must go for it to be a keyboard and not the browser's own bars. */
const KEYBOARD_PX = 120
const ZOOM_SCALE = 1.01
/** How long the screen holds still before the keyboard counts as settled. */
const SETTLE_MS = 250
/** The longest a left field's screen is held shut, should iOS never say the keyboard has gone. */
const DISMISS_MS = 1000
const SCROLL_Y = new Set(['auto', 'scroll', 'overlay'])
const isField = (el: EventTarget | null): el is HTMLInputElement | HTMLTextAreaElement =>
  el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement

/** Whether any vertical scroll container between `target` and `stop` can scroll in the drag direction (`dy > 0` drags down = scrolls up). */
function canScrollY(target: EventTarget | null, dy: number, stop: Element): boolean {
  for (let el = target instanceof Element ? target : target instanceof Node ? target.parentElement : null; el && el !== stop; el = el.parentElement) {
    if (el.scrollHeight <= el.clientHeight + 1) continue
    if (!SCROLL_Y.has(getComputedStyle(el).overflowY)) continue
    if (dy > 0 ? el.scrollTop > 0 : el.scrollTop + el.clientHeight < el.scrollHeight - 1) return true
  }
  return false
}

export function watchKeyboard(): void {
  const view = window.visualViewport
  if (!view) return
  const root = document.documentElement, tallest: Record<number, number> = {}
  const active = new Map<number, { ctrl: AbortController; x: number; y: number; lastY: number; lastDir?: 1 | -1; axis?: 'x' | 'y' }>()
  let holdTimer: ReturnType<typeof setTimeout> | undefined
  let caretTimer: ReturnType<typeof setTimeout> | undefined
  let following = false
  // An iPhone's field was left with the keyboard up: iOS says late that it has gone, and stale things on the way, so its word waits.
  // 'left' until no finger is down, then 'shut', which a new touch does not undo.
  let dismissing: false | 'left' | 'shut' = false
  let shutTimer: ReturnType<typeof setTimeout> | undefined
  const listen = () => { clearTimeout(shutTimer); dismissing = false }
  const isTyping = () => isField(document.activeElement)
  const sessionEl = () => document.querySelector('.app.insession')
  const inSession = () => !!sessionEl()
  const needsUnshift = () => view.scale <= ZOOM_SCALE && (view.offsetTop || scrollY) && inSession()
  const clearHold = () => {
    if (holdTimer !== undefined) { clearTimeout(holdTimer); holdTimer = undefined }
  }
  const clearPending = () => {
    for (const t of active.values()) t.ctrl.abort()
    active.clear()
    clearHold()
    clearTimeout(caretTimer)
    listen()
  }
  const resetActive = (touches: TouchList) => {
    for (const t of touches) {
      const st = active.get(t.identifier)
      if (st) { st.x = t.clientX; st.y = st.lastY = t.clientY; st.axis = undefined; st.lastDir = undefined }
    }
  }
  // iOS can leave its caret where the field was before the keyboard moved it. Moving the field a pixel, painted once and taken back, has
  // the caret drawn again without touching the words or the selection, and without changing what fit() measures.
  const onIos = ios()
  let laid = ''
  const repaintCaret = () => {
    const el = document.activeElement
    // A file picker is a field too, placed over its button: moving it would take it out of place.
    if (!isField(el) || el.type === 'file') return
    el.style.position = 'relative'
    el.style.top = '1px'
    // Two frames: the first one's callbacks run before anything is painted.
    requestAnimationFrame(() => requestAnimationFrame(() => { el.style.position = el.style.top = '' }))
  }
  const set = () => {
    // Pinch zoom is not a keyboard. Record tallest height before !inSession() returns so the first keyboard open in a session knows the full screen height.
    const zoomed = view.scale > ZOOM_SCALE
    if (!zoomed) {
      const width = Math.round(view.width)
      tallest[width] = Math.max(tallest[width] ?? 0, view.height)
    }
    if (!inSession()) {
      following = false
      clearPending()
      root.style.setProperty('--_top', '0px')
      root.removeAttribute('data-keyboard')
      return
    }
    if (zoomed) return
    const full = tallest[Math.round(view.width)]!
    const keyboard = full - view.height > KEYBOARD_PX
    if (dismissing && !keyboard && !view.offsetTop && !scrollY) listen()
    // Shut once no finger is down, and kept shut under later ones.
    if (dismissing === 'shut' || (dismissing && !active.size)) {
      // Only the hold of the tap that left the field: a later touch keeps its own.
      if (dismissing === 'left') {
        clearHold()
        shutTimer = setTimeout(() => { dismissing = false; changed() }, DISMISS_MS)
      }
      dismissing = 'shut'
      following = false
      root.style.setProperty('--_top', '0px')
      root.style.setProperty('--_view', `${full}px`)
      root.removeAttribute('data-keyboard')
      laid = `${full} 0`
      return
    }
    root.style.setProperty('--_view', `${view.height}px`)
    // Only follow visualViewport.offsetTop inside a session while the keyboard is open, an input has focus, or a shifted view awaits unshift.
    if (!view.offsetTop) following = false
    else if (keyboard || isTyping()) following = true
    const top = following ? view.offsetTop : 0
    root.style.setProperty('--_top', `${top}px`)
    root.toggleAttribute('data-keyboard', keyboard)
    const now = `${view.height} ${top}`
    if (onIos && now !== laid) {
      // Again from the start at each step of the keyboard's way.
      clearTimeout(caretTimer)
      caretTimer = setTimeout(repaintCaret, SETTLE_MS)
    }
    laid = now
  }
  // Once the keyboard is gone iOS can leave the page scrolled behind a session's screen, which is fixed: it looks right, but taps are judged
  // by the scroll and miss the buttons until the app is restarted. Nothing scrolls the page there, so it goes back to the top.
  const unshift = () => {
    if (!active.size && holdTimer === undefined && !isTyping() && needsUnshift()) scrollTo(0, 0)
  }
  // iOS tells of an opening keyboard many times over, and each change lays the screen out again: once a frame is enough.
  let due = false
  const changed = () => {
    if (due) return
    due = true
    requestAnimationFrame(() => { due = false; set(); unshift() })
  }
  // Heard in capture on window (catches stopPropagation() subtrees); end events attach on t.target (survives detached nodes).
  const onTouchStart = (e: TouchEvent) => {
    if (!inSession()) return
    const live = new Set<number>()
    for (const t of e.touches) live.add(t.identifier)
    for (const [id, st] of active) if (!live.has(id)) { st.ctrl.abort(); active.delete(id) }
    if (e.touches.length !== 1) resetActive(e.touches)
    clearHold()
    for (const t of e.changedTouches) {
      if (active.has(t.identifier)) continue
      const ctrl = new AbortController()
      active.set(t.identifier, { ctrl, x: t.clientX, y: t.clientY, lastY: t.clientY })
      const end = (ev: Event) => {
        if (![...(ev as TouchEvent).changedTouches].some(c => c.identifier === t.identifier)) return
        ctrl.abort()
        active.delete(t.identifier)
        if (!active.size && dismissing === 'left') changed()
        else if (!active.size && needsUnshift()) {
          holdTimer = setTimeout(() => { holdTimer = undefined; changed() }, 400)
        }
      }
      t.target.addEventListener('touchend', end, { signal: ctrl.signal })
      t.target.addEventListener('touchcancel', end, { signal: ctrl.signal })
    }
  }
  // iOS WebKit ignores overscroll-behavior on non-scrollable containers and chains vertical drags straight to visualViewport.offsetTop,
  // even with the keyboard open. Lock gesture axis after SLOP_PX, then cancel vertical touchmove when nothing can scroll that way.
  const onTouchMove = (e: TouchEvent) => {
    if (e.touches.length !== 1) { resetActive(e.touches); return }
    if (!e.cancelable || view.scale > ZOOM_SCALE) return
    const session = sessionEl()
    if (!session) return
    const t = e.touches[0]!, st = active.get(t.identifier)
    if (!st) return
    const stepY = t.clientY - st.lastY
    st.lastY = t.clientY
    if (stepY) st.lastDir = stepY > 0 ? 1 : -1
    if (!st.axis) {
      const dx = t.clientX - st.x, dy = t.clientY - st.y
      if (Math.max(Math.abs(dx), Math.abs(dy)) < SLOP_PX) return
      st.axis = Math.abs(dx) >= Math.abs(dy) ? 'x' : 'y'
    }
    if (st.axis !== 'y' || !getSelection()?.isCollapsed) return
    if (isField(e.target) && e.target.selectionStart !== e.target.selectionEnd) return
    // Reuse lastDir on pure-X jitter so a mid-drag reversal never flips back to the initial sign.
    if (st.lastDir && !canScrollY(e.target, st.lastDir, session)) e.preventDefault()
  }
  view.addEventListener('resize', changed)
  view.addEventListener('scroll', changed)
  addEventListener('scroll', changed)
  addEventListener('focusin', e => { if (isField(e.target)) listen(); changed() })
  addEventListener('hashchange', changed)
  addEventListener('touchstart', onTouchStart, { passive: true, capture: true })
  if (onIos) addEventListener('touchmove', onTouchMove, { passive: false, capture: true })
  addEventListener('pagehide', clearPending)
  addEventListener('pageshow', changed)
  document.addEventListener('visibilitychange', () => { if (document.hidden) clearPending(); else changed() })
  // iOS says nothing more after the field is left, and settles a little later.
  addEventListener('focusout', e => {
    if (isField(e.target)) {
      clearTimeout(caretTimer)
      // Looked at a frame on, when a tap's click has landed and focus going to another field has arrived.
      if (onIos && root.hasAttribute('data-keyboard')) { dismissing = 'left'; changed() }
    }
    setTimeout(changed, 50)
    setTimeout(changed, 400)
  })
  set()
}
