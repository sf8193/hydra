// a, b, c (d): the open card's answer from a desk's keyboard. Never while the operator types anywhere.

import type { RefObject } from 'preact'
import { useEffect } from 'preact/hooks'

export const LETTER_KEYS = ['a', 'b', 'c', 'd'] as const

export type Pressed = { key: string; ctrlKey: boolean; metaKey: boolean; altKey: boolean; shiftKey: boolean; repeat: boolean; isComposing: boolean; defaultPrevented: boolean }

/** Which option a key press picks, from 0; undefined when it is not for a card. `typing`: the press is for something else on the page. */
export function letterOf(e: Pressed, typing: boolean): number | undefined {
  if (typing || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey || e.repeat || e.isComposing || e.defaultPrevented) return undefined
  const at = LETTER_KEYS.indexOf(e.key.toLowerCase() as typeof LETTER_KEYS[number])
  return at < 0 ? undefined : at
}

/** Where a letter is for something else: a field, the terminal, the session menu, or any dialog that is open (⌘K is one). */
const elsewhere = (target: EventTarget | null): boolean =>
  !!(target as Element | null)?.closest?.('input, textarea, select, [contenteditable], .term, .more') || !!document.querySelector('dialog[open]')

/** Calls `pick` with the option pressed while `box` is on screen; `on` false takes no key. */
export function useLetters(box: RefObject<HTMLElement | null>, on: boolean, pick: (at: number) => void) {
  useEffect(() => {
    if (!on) return
    const press = (e: KeyboardEvent) => {
      // A card behind the open panel is not one the operator is looking at.
      const at = letterOf(e, elsewhere(e.target) || !box.current?.checkVisibility({ visibilityProperty: true }))
      if (at !== undefined) pick(at)
    }
    addEventListener('keydown', press)
    return () => removeEventListener('keydown', press)
  })
}
