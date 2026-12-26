// Keeps a terminal's words readable on glass, which turns lighter when something light passes behind it.

import type { Look, State } from './ansi.js'
import { lin, ratio } from './style/contrast.js'

/** Red, green, blue, each 0 to 255. */
export type Rgb = readonly [number, number, number]
/** The terminal's background and its plain text. `lightest`: what glass can turn the background into; the background itself when it is solid. */
export type Paper = { back: Rgb; text: Rgb; lightest: Rgb }

const TEXT_CONTRAST = 4.5
const DIM_CONTRAST = 3
/** How much of a dimmed word shows. */
const DIM = 0.65
const STEPS = 20

export const contrast = (a: Rgb, b: Rgb) => ratio(a.map(v => lin(v / 255)), b.map(v => lin(v / 255)))
export const mix = (a: Rgb, b: Rgb, share: number) => a.map((v, i) => Math.round(v * share + b[i]! * (1 - share))) as unknown as Rgb

/** `front` moved toward white or black, only as far as it must to read on `under` when `share` of it shows. */
function clear(front: Rgb, under: Rgb, least: number, share = 1): Rgb {
  const end: Rgb = contrast([0, 0, 0], under) > contrast([255, 255, 255], under) ? [0, 0, 0] : [255, 255, 255]
  for (let i = 0; i < STEPS; i++) {
    const c = mix(end, front, i / STEPS)
    if (contrast(mix(c, under, share), under) >= least) return c
  }
  return end
}

const css = (c: Rgb) => `rgb(${c.join(',')})`

/** The look of one run on this paper. */
export function shade({ fg, bg, bold, dim, inverse }: State, { back, text, lightest }: Paper): Look {
  const block = inverse ? fg ?? text : bg
  let front = inverse ? bg ?? back : fg
  // Opacity would fade a block with its words and let the glass through it, so there the dimmed colour is written out.
  let fades = dim
  // A program that picks both colours keeps them: its block is solid, and pictures are drawn that way.
  if (contrast(back, lightest) > 1 && !(fg && bg)) {
    front ??= text
    if (!dim) front = clear(front, block ?? lightest, TEXT_CONTRAST)
    else if (!block) front = clear(front, lightest, DIM_CONTRAST, DIM)
    else { front = clear(mix(front, block, DIM), block, DIM_CONTRAST); fades = false }
  }
  return { ...(front && { color: css(front) }), ...(block && { background: css(block) }), ...(bold && { fontWeight: 'bold' }), ...(fades && { opacity: DIM }) }
}
