// A terminal's text with its colour codes, as runs of text and the look of each. Text stays text: nothing here makes HTML.

import { shade, type Paper, type Rgb } from './shade.js'

export type Look = { color?: string; background?: string; fontWeight?: 'bold'; opacity?: number }
export type Run = { text: string; look: Look }

// The terminal is dark in both themes (--terminal), so one set of sixteen serves.
const SIXTEEN: Rgb[] = [[59, 64, 72], [224, 108, 117], [152, 195, 121], [229, 192, 123], [97, 175, 239], [198, 120, 221], [86, 182, 194], [200, 204, 212],
  [107, 114, 128], [255, 138, 147], [181, 232, 144], [255, 214, 138], [140, 200, 255], [226, 155, 245], [127, 217, 228], [255, 255, 255]]
const STEPS = [0, 95, 135, 175, 215, 255]

const rgb = (r: number, g: number, b: number): Rgb => [r, g, b]
/** A colour of the 256: the sixteen, a 6x6x6 cube, then greys. */
const indexed = (n: number) => {
  if (n < 16) return SIXTEEN[n]
  if (n >= 232) return rgb(8 + 10 * (n - 232), 8 + 10 * (n - 232), 8 + 10 * (n - 232))
  const c = n - 16
  return rgb(STEPS[Math.floor(c / 36)]!, STEPS[Math.floor(c / 6) % 6]!, STEPS[c % 6]!)
}

export type State = { fg?: Rgb; bg?: Rgb; bold?: boolean; dim?: boolean; inverse?: boolean }

/** One "set graphics" code list, applied to the state. A code not listed is ignored. */
function apply(s: State, params: string): State {
  // With colons, the parts belong to the first: only a colour takes them, and its true-colour form may hold an empty one.
  const codes = params.split(';').flatMap(group => {
    const parts = group.split(':')
    if (!/^(38|48|58)$/.test(parts[0]!)) return [parts[0]!]
    return parts[1] === '2' && parts.length > 5 ? parts.toSpliced(2, 1) : parts
  }).map(Number)
  let next = { ...s }
  for (let i = 0; i < codes.length; i++) {
    const c = codes[i]!
    if (c === 0) next = {}
    else if (c === 1) next.bold = true
    else if (c === 2) next.dim = true
    else if (c === 7) next.inverse = true
    else if (c === 22) next.bold = next.dim = false
    else if (c === 27) next.inverse = false
    else if (c === 39) next.fg = undefined
    else if (c === 49) next.bg = undefined
    else if (c >= 30 && c <= 37) next.fg = SIXTEEN[c - 30]
    else if (c >= 90 && c <= 97) next.fg = SIXTEEN[c - 82]
    else if (c >= 40 && c <= 47) next.bg = SIXTEEN[c - 40]
    else if (c >= 100 && c <= 107) next.bg = SIXTEEN[c - 92]
    // 38 and 48 take their colour from the codes after them; 58 (underline colour) too, and is dropped with them.
    else if (c === 38 || c === 48 || c === 58) {
      const kind = codes[++i]
      const colour = kind === 5 ? indexed(codes[++i]!) : kind === 2 ? rgb(codes[++i]!, codes[++i]!, codes[++i]!) : undefined
      if (c === 38) next.fg = colour
      else if (c === 48) next.bg = colour
    }
  }
  return next
}

/** Escape sequences: a colour or cursor code, a title or link (to its end mark), or any other two-character one. */
const ESCAPE = /\x1b(?:\[([0-?]*)[ -/]*([@-~])|\][^\x07\x1b]*(?:\x07|\x1b\\)?|[ -/]*[0-~])?/g

export function ansiRuns(text: string, paper: Paper): Run[] {
  const runs: Run[] = []
  let state: State = {}, from = 0
  const take = (to: number) => { if (to > from) runs.push({ text: text.slice(from, to), look: shade(state, paper) }) }
  for (const m of text.matchAll(ESCAPE)) {
    take(m.index)
    from = m.index + m[0].length
    // A private form ("?...m") is not a colour.
    if (m[2] === 'm' && /^[\d;:]*$/.test(m[1]!)) state = apply(state, m[1]!)
  }
  take(text.length)
  return runs
}
