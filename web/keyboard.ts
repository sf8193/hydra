// The part of the screen a phone's keyboard leaves free. iOS slides the page under the keyboard instead of shrinking it, so
// layout.css takes the session screen's height and top edge from here.

/** A finger is what types: on a phone or a tablet. */
export const touch = () => matchMedia('(pointer: coarse)').matches

/** An iPhone or iPad, whatever the browser. */
export const ios = () => !!globalThis.CSS?.supports('-webkit-touch-callout', 'none')

/** How much height must go for it to be a keyboard and not the browser's own bars. */
const KEYBOARD_PX = 120

export function watchKeyboard(): void {
  const view = window.visualViewport
  if (!view) return
  const root = document.documentElement, tallest: Record<number, number> = {}
  const set = () => {
    // Pinch zoom is not a keyboard.
    if (view.scale > 1.01) return
    const width = Math.round(view.width)
    tallest[width] = Math.max(tallest[width] ?? 0, view.height)
    root.style.setProperty('--_view', `${view.height}px`)
    root.style.setProperty('--_top', `${view.offsetTop}px`)
    root.toggleAttribute('data-keyboard', tallest[width]! - view.height > KEYBOARD_PX)
  }
  // Once the keyboard is gone iOS can leave the page scrolled behind a session's screen, which is fixed: it looks right, but taps are judged
  // by the scroll and miss the buttons until the app is restarted. Nothing scrolls the page there, so it goes back to the top.
  const unshift = () => {
    const typing = document.activeElement instanceof HTMLInputElement || document.activeElement instanceof HTMLTextAreaElement
    if (!typing && view.scale <= 1.01 && (view.offsetTop || scrollY) && document.querySelector('.app.insession')) scrollTo(0, 0)
  }
  // iOS tells of an opening keyboard many times over, and each change lays the screen out again: once a frame is enough.
  let due = false
  const changed = () => {
    if (due) return
    due = true
    requestAnimationFrame(() => { due = false; set(); unshift() })
  }
  view.addEventListener('resize', changed)
  view.addEventListener('scroll', changed)
  addEventListener('scroll', unshift)
  // iOS says nothing more after the field is left, and settles a little later.
  addEventListener('focusout', () => { setTimeout(changed, 50); setTimeout(changed, 400) })
  set()
}
