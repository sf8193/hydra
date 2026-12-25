// The part of the screen a phone's keyboard leaves free. iOS slides the page under the keyboard instead of shrinking it, so
// layout.css takes the session screen's height and top edge from here.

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
  view.addEventListener('resize', set)
  view.addEventListener('scroll', set)
  set()
}
