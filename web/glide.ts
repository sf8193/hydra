// The chat keeps the middle of the row, and stands left of it only as far as an open panel needs (chat.css). This makes that move a glide.

import type { RefObject } from 'preact'
import { useLayoutEffect, useRef } from 'preact/hooks'

const GLIDE_MS = 150

/** Glides the chat in `row` as `beside`, what is open next to it, changes. Not as a window or the panel is dragged, nor from chat to chat. */
export function useGlide(row: RefObject<HTMLElement | null>, thread: string, beside: string) {
  const last = useRef<{ thread: string; left: number } | undefined>(undefined)
  useLayoutEffect(() => {
    const words = row.current!.querySelector('.msgs')!, stand = () => { last.current = { thread, left: parseFloat(getComputedStyle(words).paddingLeft) } }
    const was = last.current
    stand()
    const by = was?.thread === thread ? was.left - last.current!.left : 0
    if (by && !matchMedia('(prefers-reduced-motion: reduce)').matches)
      for (const part of [words, words.parentElement!.querySelector('.dock')!]) part.animate([{ transform: `translateX(${by}px)` }, { transform: 'none' }], { duration: GLIDE_MS, easing: 'ease-out' })
    // A resize moves it too: the next glide starts from there. The padding alone can take all of it, so the box with it is watched.
    const sized = new ResizeObserver(stand)
    sized.observe(words, { box: 'border-box' })
    return () => sized.disconnect()
  }, [thread, beside])
}
