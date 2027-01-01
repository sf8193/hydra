// a, b, c (d): the open card's answer from a desk's keyboard. Never while the operator types anywhere.

import type { RefObject } from 'preact'
import { useLayoutEffect } from 'preact/hooks'

export type Pressed = { key: string; ctrlKey: boolean; metaKey: boolean; altKey: boolean; shiftKey: boolean; repeat: boolean; isComposing: boolean; defaultPrevented: boolean }

/** The option a key press picks, by its letter; undefined when it is not for a card. `typing`: the press is for something else on the page. */
export function letterOf(e: Pressed, typing: boolean): string | undefined {
  if (typing || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey || e.repeat || e.isComposing || e.defaultPrevented) return undefined
  const key = e.key.toLowerCase()
  return /^[a-d]$/.test(key) ? key : undefined
}

/** Where a letter is for something else: a field, the terminal, an open session menu (Safari leaves focus behind) or dialog (⌘K is one). */
export const elsewhere = (target: EventTarget | null): boolean =>
  !!(target as Element | null)?.closest?.('input, textarea, select, [contenteditable], .term') || !!document.querySelector('dialog[open], .more > div')

/** Calls `pick` with the letter pressed while `box` is on screen; `on` false takes no key. */
export function useLetters(box: RefObject<HTMLElement | null>, on: boolean, pick: (letter: string) => void) {
  // With the card itself: a frame late, a key would answer the card that was just left.
  useLayoutEffect(() => {
    if (!on) return
    const press = (e: KeyboardEvent) => {
      // A card behind the open panel is not one the operator is looking at.
      const letter = letterOf(e, elsewhere(e.target) || !!box.current?.closest('[inert]') || !box.current?.checkVisibility({ visibilityProperty: true }))
      if (letter) pick(letter)
    }
    addEventListener('keydown', press)
    return () => removeEventListener('keydown', press)
  })
}
