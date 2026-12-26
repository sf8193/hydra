// The terminal's background and text as the theme in use paints them, read again when the device's settings or the chosen look change either.

import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import type { Paper, Rgb } from './shade.js'

export function usePaper() {
  const box = useRef<HTMLDivElement>(null)
  const [paper, setPaper] = useState<Paper>()
  useLayoutEffect(() => {
    // A canvas reads any colour a theme can hold, mixed ones too.
    const pen = document.createElement('canvas').getContext('2d')!
    // Over black it is the glass's own colour; over white, the lightest it can turn, whatever passes behind.
    const rgb = (colour: string, over = 'black'): Rgb => {
      for (const paint of [over, colour]) { pen.fillStyle = paint; pen.fillRect(0, 0, 1, 1) }
      const [r, g, b] = pen.getImageData(0, 0, 1, 1).data
      return [r!, g!, b!]
    }
    const read = () => {
      const { backgroundColor, color } = getComputedStyle(box.current!)
      setPaper({ back: rgb(backgroundColor), text: rgb(color), lightest: rgb(backgroundColor, 'white') })
    }
    read()
    const settings = ['(prefers-color-scheme: dark)', '(prefers-reduced-transparency: reduce)', '(prefers-contrast: more)'].map(q => matchMedia(q))
    for (const s of settings) s.addEventListener('change', read)
    const forced = new MutationObserver(read)
    forced.observe(document.documentElement, { attributeFilter: ['data-theme'] })
    return () => { forced.disconnect(); for (const s of settings) s.removeEventListener('change', read) }
  }, [])
  return [box, paper] as const
}
