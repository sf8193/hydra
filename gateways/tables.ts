// Markdown tables in outbound text, and the two ways a gateway can show one where the chat renders none: a picture
// (an SVG laid out here, rasterized by macOS's sips) or an aligned monospace block. Platform-free: a gateway decides.
// Only a header row followed by a delimiter row of the same width is a table, as GitHub reads one.
import { execFile } from 'child_process'
import { writeFileSync } from 'fs'
import { promisify } from 'util'

/** Which lines are code: a fence marker, or inside a fence. A fence closes on its own character, at least as long. */
export function codeLines(lines: readonly string[]): boolean[] {
  let fence = ''
  return lines.map(l => {
    const m = /^\s*(`{3,}|~{3,})/.exec(l)?.[1]
    if (!m) return fence !== ''
    if (!fence) fence = m
    else if (m[0] === fence[0] && m.length >= fence.length) fence = ''
    return true
  })
}

export type Align = 'left' | 'center' | 'right'
/** A table spans lines [start, end) of the text it was found in. Cells are as written, inline markdown and all. */
export type Table = { start: number; end: number; header: string[]; align: Align[]; rows: string[][] }

const DELIMITER = /^\s*:?-+:?\s*$/

/** A row's cells: outer pipes optional, `\|` a literal pipe. */
function cells(line: string): string[] {
  const t = line.trim().replace(/^\|/, '').replace(/(?<!\\)\|$/, '')
  return t.split(/(?<!\\)\|/).map(c => c.trim().replaceAll('\\|', '|'))
}

export function findTables(lines: readonly string[]): Table[] {
  const code = codeLines(lines)
  const row = (i: number) => i < lines.length && !code[i] && lines[i].includes('|')
  const tables: Table[] = []
  for (let i = 0; i + 1 < lines.length; i++) {
    if (!row(i) || !row(i + 1)) continue
    const header = cells(lines[i])
    const delimiter = cells(lines[i + 1])
    if (delimiter.length !== header.length || !delimiter.every(d => DELIMITER.test(d))) continue
    const align = delimiter.map((d): Align => d.endsWith(':') ? (d.startsWith(':') ? 'center' : 'right') : 'left')
    let end = i + 2
    while (row(end)) end++
    const rows = lines.slice(i + 2, end).map(l => header.map((_, c) => cells(l)[c] ?? ''))
    tables.push({ start: i, end, header, align, rows })
    i = end - 1
  }
  return tables
}

/** The links a table's cells hold, once each, as markdown that keeps them clickable outside the picture. Code is not a link. */
export function tableLinks(t: Table): string[] {
  const out = new Set<string>()
  for (const cell of [...t.header, ...t.rows.flat()]) {
    // Code spans blanked to spaces of their length: never a link, and a match's offsets still read the cell itself.
    const prose = cell.replace(/`[^`]*`/g, c => ' '.repeat(c.length))
    for (const m of prose.matchAll(/\[([^\]]+)\]\(([^)\s]+)\)|<?(https?:\/\/(?:[^\s<>|`()]|\([^\s<>|`()]*\))+)>?/g)) {
      out.add(m[3] ? `<${m[3]}>` : cell.slice(m.index, m.index + m[0].length))
    }
  }
  return [...out]
}


// ---------------------------------------------------------------------------
// Where width goes: one rule for the picture (px) and the monospace block (columns)
// ---------------------------------------------------------------------------

const EPS = 1e-6
const sum = (xs: readonly number[]) => xs.reduce((a, x) => a + x, 0)

/**
 * Column widths for a table too wide as written. Every column starts at its floor. The room left over is handed out
 * `step` at a time, each time to the column whose widening takes the most lines off the table per unit of width.
 * A column's next useful width is the nearest one at which some cell of it loses a line, so a stretch where
 * widening changes nothing is crossed, not mistaken for the end. When the tallest cells of a row tie, widening one of
 * them cuts no row, so a move that shortens a cell still counts, ranked after any that cuts a row. No column passes
 * its natural width (one line per cell), and when no step shortens a cell the rest of the room stays unspent.
 * `lines(r, c, w)` is how many lines cell (r, c) takes at width w.
 */
export function allocate(
  floors: readonly number[], naturals: readonly number[], room: number, step: number,
  rows: number, lines: (r: number, c: number, w: number) => number,
): number[] {
  const widths = [...floors]
  const memo = new Map<string, number>()
  const at = (r: number, c: number, w: number) => {
    const key = `${r},${c},${w}`
    let n = memo.get(key)
    if (n === undefined) memo.set(key, n = lines(r, c, w))
    return n
  }
  const taken = Array.from({ length: rows }, (_, r) => widths.map((w, c) => at(r, c, w)))
  let spare = room - sum(widths)
  type Move = { c: number; to: number; rows: number; cells: number }
  // Better: more rows' height cut per unit of width; failing that, more cell lines cut per unit.
  const better = (a: Move, b: Move) => {
    const [ar, br] = [a.rows / (a.to - widths[a.c]), b.rows / (b.to - widths[b.c])]
    if (Math.abs(ar - br) > EPS) return ar > br
    return a.cells / (a.to - widths[a.c]) > b.cells / (b.to - widths[b.c]) + EPS
  }
  for (;;) {
    let best: Move | undefined
    for (let c = 0; c < widths.length; c++) {
      let firstCell: Move | undefined
      for (let to = widths[c] + step; widths[c] < naturals[c]; to += step) {
        to = Math.min(to, naturals[c])
        if (to - widths[c] > spare + EPS) break
        let rowsCut = 0, cellsCut = 0
        for (let r = 0; r < rows; r++) {
          const others = Math.max(0, ...taken[r].filter((_, k) => k !== c))
          const now = at(r, c, to)
          rowsCut += Math.max(others, taken[r][c]) - Math.max(others, now)
          cellsCut += taken[r][c] - now
        }
        const move = { c, to, rows: rowsCut, cells: cellsCut }
        if (cellsCut > 0) firstCell ??= move
        if (rowsCut > 0) { if (!best || better(move, best)) best = move; break }
        if (to >= naturals[c]) break
      }
      // A row whose tallest cells tie is not shortened by one of them alone: the move that shortens a cell still counts,
      // so the tied columns widen in turn and the row drops when the last of them does.
      if (firstCell && firstCell.rows === 0 && (!best || (best.rows === 0 && better(firstCell, best)))) best = firstCell
    }
    if (!best) return widths
    spare -= best.to - widths[best.c]
    widths[best.c] = best.to
    for (let r = 0; r < rows; r++) taken[r][best.c] = at(r, best.c, best.to)
  }
}

// ---------------------------------------------------------------------------
// The monospace block: the table as text, for where no picture can go
// ---------------------------------------------------------------------------

/** Terminal columns a string takes: emoji and East Asian wide characters count two. */
function displayWidth(s: string): number {
  let w = 0
  for (const ch of s) {
    const cp = ch.codePointAt(0)!
    if (
      (cp >= 0x1F000 && cp <= 0x1FAFF) || // emoji block
      (cp >= 0x2600 && cp <= 0x27BF) ||    // misc symbols, dingbats
      (cp >= 0xFE00 && cp <= 0xFE0F) ||    // variation selectors (zero-width but often paired)
      (cp >= 0x200D && cp <= 0x200D)       // ZWJ
    ) {
      w += 2
    } else if (
      (cp >= 0x1100 && cp <= 0x115F) ||    // Hangul Jamo
      (cp >= 0x2E80 && cp <= 0x303E) ||    // CJK radicals, ideographic
      (cp >= 0x3040 && cp <= 0x33BF) ||    // Hiragana, Katakana, CJK
      (cp >= 0x3400 && cp <= 0x4DBF) ||    // CJK Unified Ext A
      (cp >= 0x4E00 && cp <= 0x9FFF) ||    // CJK Unified
      (cp >= 0xF900 && cp <= 0xFAFF) ||    // CJK Compatibility
      (cp >= 0xFF01 && cp <= 0xFF60) ||    // Fullwidth forms
      (cp >= 0x20000 && cp <= 0x2FA1F)     // CJK Unified Ext B+
    ) {
      w += 2
    } else {
      w += 1
    }
  }
  return w
}

// A code block holds about CODE_BUDGET columns before a chat wraps it mid-word or scrolls it; a table whose longest
// words need more widens, to CODE_WIDEST at most.
const CODE_BUDGET = 56, CODE_WIDEST = 90

/** A cell's words as written: split at spaces, except a `code span` is one word. */
const tokens = (cell: string): string[] => cell.match(/(?:`[^`]*`|\S)+/g) ?? []

/** Lines of at most `max` columns, broken at spaces only: a word wider than `max` keeps a line to itself. */
function wrapColumns(words: readonly string[], max: number): string[] {
  const out: string[] = []
  let line = ''
  for (const word of words) {
    if (line && displayWidth(`${line} ${word}`) > max) { out.push(line); line = word } else line = line ? `${line} ${word}` : word
  }
  return line || !out.length ? [...out, line] : out
}

/** A table whose words cannot sit side by side in CODE_WIDEST: one card a row, a label and its value a line. */
function cardList(t: Table): string {
  const label = Math.max(...t.header.map(displayWidth))
  const cards = t.rows.map(row => t.header.flatMap((h, c) => {
    const words = tokens(row[c])
    const room = Math.max(CODE_WIDEST - label - 2, ...words.map(displayWidth))
    return wrapColumns(words, room).map((l, k) => `${k ? '' : h}${' '.repeat(label - (k ? 0 : displayWidth(h)))}  ${l}`.trimEnd())
  }))
  return ['```', ...cards.flatMap((c, i) => (i ? ['', ...c] : c)), '```'].join('\n')
}

/**
 * The table as an aligned code block, cells as written. A cell too wide for the block wraps at its spaces, never
 * inside a word: the block widens, past CODE_BUDGET, before it splits one, and past CODE_WIDEST it becomes a card list.
 * A table with a wrapped cell has a blank line
 * between its rows, so one row's lines do not read as two.
 */
export function tableCodeBlock(t: Table): string {
  const grid = [t.header, ...t.rows].map(r => r.map(tokens))
  const natural = t.header.map((_, c) => Math.max(...grid.map(r => displayWidth(r[c].join(' ')))))
  const floors = t.header.map((_, c) => Math.max(...grid.flatMap(r => r[c].map(displayWidth))))
  const gutters = 2 * (natural.length - 1)
  if (sum(floors) > CODE_WIDEST - gutters && t.rows.length) return cardList(t)
  const room = (sum(floors) > CODE_BUDGET - gutters ? CODE_WIDEST : CODE_BUDGET) - gutters
  const widths = sum(natural) <= room ? natural
    : allocate(floors, natural, room, 1, grid.length, (r, c, w) => wrapColumns(grid[r][c], w).length)
  const pad = (s: string, w: number, a: Align) => {
    const gap = w - displayWidth(s)
    if (gap <= 0) return s
    if (a === 'right') return ' '.repeat(gap) + s
    if (a === 'center') { const l = Math.floor(gap / 2); return ' '.repeat(l) + s + ' '.repeat(gap - l) }
    return s + ' '.repeat(gap)
  }
  const rows = grid.map(r => {
    const cellLines = r.map((words, c) => wrapColumns(words, widths[c]))
    return Array.from({ length: Math.max(...cellLines.map(ls => ls.length)) }, (_, k) =>
      cellLines.map((ls, c) => pad(ls[k] ?? '', widths[c], t.align[c] ?? 'left')).join('  ').trimEnd())
  })
  const sep = widths.map(w => '─'.repeat(w)).join('──')
  const wrapped = rows.some(r => r.length > 1)
  const body = wrapped ? rows.slice(1).flatMap((r, i) => (i ? ['', ...r] : r)) : rows.slice(1).flat()
  return ['```', ...rows[0], sep, ...body, '```'].join('\n')
}

// ---------------------------------------------------------------------------
// The picture: light, Helvetica, laid out at 1× and sized 2× so the raster is crisp
// ---------------------------------------------------------------------------

// Helvetica and Helvetica-Bold advance widths for ASCII 32..126, per 1000 units of size (the standard AFM metrics).
const REGULAR = [278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556, 1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556, 333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584]
const BOLD = [278, 333, 474, 556, 556, 889, 722, 238, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 333, 333, 584, 584, 584, 611, 975, 722, 722, 722, 722, 667, 611, 778, 722, 278, 556, 722, 611, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 333, 278, 333, 584, 556, 333, 556, 611, 556, 611, 556, 333, 611, 611, 278, 278, 556, 278, 889, 611, 611, 611, 611, 389, 556, 333, 611, 556, 778, 556, 556, 500, 389, 280, 389, 584]
const MONO = 600 // Menlo and Courier advance this per 1000 units of size

// One picture goes to every screen, so the width and the text size are chosen together. Neither number is measured:
// both are assumptions to replace with a measurement.
//  - DESKTOP_INLINE: the width Discord's desktop client shows an attached image at before it scales it down.
//  - PHONE_WIDTH: the width a phone gives the picture, which it scales to fit.
// The picture is BUDGET wide, so desktop shows it as drawn, and a phone shows its text at SIZE * PHONE_WIDTH / BUDGET.
// SIZE is the least that keeps that at or above PHONE_TEXT.
const DESKTOP_INLINE = 550, PHONE_WIDTH = 340, PHONE_TEXT = 11
const BUDGET = DESKTOP_INLINE
export const SIZE = Math.ceil(PHONE_TEXT * BUDGET / PHONE_WIDTH)
// Wider than BUDGET, a screen scales the picture down. The ceiling is the widest picture whose text is still read at
// DESKTOP_MIN px on desktop and at PHONE_MIN px on a phone, whichever binds first; a table that needs more is drawn as cards.
const DESKTOP_MIN = 13, PHONE_MIN = 10
export const CEILING = Math.min(Math.floor(BUDGET * SIZE / DESKTOP_MIN), Math.floor(SIZE * PHONE_WIDTH / PHONE_MIN))
export { BUDGET }
// Everything else scales with the text.
const K = SIZE / 15
export const CODE_SIZE = 13 * K
const LINE = 22 * K, PAD_X = 12 * K, PAD_Y = 8 * K, MARGIN = 16 * K, BASE = 16 * K

/** Units per 1000 of size for one code point outside ASCII, erring wide so text never overruns its cell. */
function units(c: number): number {
  if ((c >= 0x300 && c < 0x370) || c === 0x200d || (c >= 0xfe00 && c < 0xfe10)) return 0 // combining marks, joiners, variation selectors
  if (c >= 0x1f000 || (c >= 0x2600 && c < 0x2800) || (c >= 0x2b00 && c < 0x2c00)) return 1300 // emoji, drawn larger than the text
  if (c >= 0x2e80) return 1000 // CJK and other wide scripts
  return 600
}

/** How a run of text is drawn: as is, bold, or `code` in a monospace face on a light background. */
export type Style = 'text' | 'bold' | 'code'
export type Piece = { text: string; style: Style }
/** Pieces with no space between them: the unit a line is never broken inside, but at punctuation when it must. */
type Word = Piece[]
/** A cell's words. */
type Cell = Word[]
/** One drawn line of a cell: its pieces left to right, spaces between words included. */
export type Line = Piece[]

/** Width in px. */
export function width(s: string, style: Style): number {
  const table = style === 'bold' ? BOLD : REGULAR
  let sum = 0
  for (const ch of s) {
    const c = ch.codePointAt(0)!
    sum += style === 'code' ? (c >= 32 && c < 127 ? MONO : units(c)) : c >= 32 && c < 127 ? table[c - 32] : units(c)
  }
  return sum * (style === 'code' ? CODE_SIZE : SIZE) / 1000
}
const pieceWidth = (p: Piece) => width(p.text, p.style)
const wordWidth = (w: Word) => sum(w.map(pieceWidth))

// Inline markdown, read: `code` | **bold** | __bold__ | ~~strike~~ | [text](url) | <url> | *italic* / _italic_.
const INLINE = /`([^`]+)`|\*\*(.+?)\*\*|__(.+?)__|~~(.+?)~~|\[([^\]]+)\]\([^)\s]+\)|<(https?:\/\/[^\s>]+)>|(?<![\w*])([*_])([^*_\s](?:[^*_]*[^*_\s])?)\7(?![\w*])/g

/** A cell's text as styled runs: code in code, bold in bold, a link as its text, other marks dropped. */
function inline(src: string, bold: boolean): Piece[] {
  const out: Piece[] = []
  const text = (s: string) => { if (s) out.push({ text: s, style: bold ? 'bold' : 'text' }) }
  let at = 0
  for (const m of src.replace(/<br\s*\/?>/gi, ' ').matchAll(INLINE)) {
    text(src.slice(at, m.index))
    at = m.index + m[0].length
    if (m[1] !== undefined) out.push({ text: m[1], style: 'code' })
    else if (m[2] !== undefined || m[3] !== undefined) out.push(...inline(m[2] ?? m[3], true))
    else if (m[4] !== undefined) out.push(...inline(m[4], bold))
    else if (m[5] !== undefined) out.push(...inline(m[5], bold))
    else if (m[6] !== undefined) text(m[6])
    else out.push(...inline(m[8], bold))
  }
  text(src.slice(at))
  return out
}

/** The words of a run list: split at whitespace, glued where runs touch (`a`b is one word). A code span is one word, spaces and all. */
function wordsOf(pieces: readonly Piece[]): Word[] {
  const out: Word[] = []
  let word: Word = []
  for (const { text, style } of pieces) {
    if (style === 'code') { word.push({ text: text.trim().replace(/\s+/g, ' '), style }); continue }
    text.split(/(\s+)/).forEach((part, i) => {
      if (i % 2) { if (word.length) out.push(word); word = [] } else if (part) word.push({ text: part, style })
    })
  }
  if (word.length) out.push(word)
  return out
}

/** A word's unbreakable runs: it may break after `_ - / .` before a letter or digit, inside code also after a space, and nowhere else. */
function chunksOf(word: Word): Word[] {
  const soft = (p: Piece) => (p.style === 'code' ? /(?<=[_\-/.])(?=[A-Za-z0-9])|(?<= )(?=\S)/ : /(?<=[_\-/.])(?=[A-Za-z0-9])/)
  const flat = word.flatMap(p => p.text.split(soft(p)).map(text => ({ text, style: p.style })))
  const out: Word[] = []
  flat.forEach((p, i) => {
    if (i && !(/[_\-/.]$/.test(flat[i - 1].text) && /^[A-Za-z0-9]/.test(p.text)) && !(flat[i - 1].style === 'code' && p.style === 'code' && flat[i - 1].text.endsWith(' '))) out[out.length - 1].push(p)
    else out.push([p])
  })
  return out
}

const charsOf = (word: Word): Word[] => word.flatMap(p => Array.from(p.text, ch => [{ text: ch, style: p.style }]))

/** The space between two words: code if both are code, so a pill runs across it; bold likewise. */
const spaceBetween = (a: Piece, b: Piece): Piece => ({ text: ' ', style: a.style === b.style ? a.style : 'text' })

const merged = (line: Line): Line =>
  line.reduce<Line>((out, p) => {
    const last = out.at(-1)
    if (last && last.style === p.style) last.text += p.text; else out.push({ ...p })
    return out
  }, [])

/**
 * Lines of at most `max` px, broken at spaces. A word wider than `max` is broken only then: at punctuation, and inside
 * a run of letters only if a run alone is wider than `max`.
 */
function wrap(words: readonly Word[], max: number): Line[] {
  const lines: Line[] = []
  let line: Line = [], used = 0
  const close = () => { lines.push(merged(line)); line = []; used = 0 }
  for (const word of words) {
    const space = line.length ? spaceBetween(line[line.length - 1], word[0]) : undefined
    const need = wordWidth(word) + (space ? pieceWidth(space) : 0)
    if (used + need <= max + EPS) {
      if (space) line.push(space)
      line.push(...word)
      used += need
      continue
    }
    if (line.length) close()
    if (wordWidth(word) <= max + EPS) { line.push(...word); used = wordWidth(word); continue }
    for (const run of chunksOf(word)) {
      for (const bit of wordWidth(run) <= max + EPS ? [run] : charsOf(run)) {
        if (line.length && used + wordWidth(bit) > max + EPS) close()
        line.push(...bit)
        used += wordWidth(bit)
      }
    }
  }
  if (line.length || !lines.length) close()
  return lines
}

const lineWidth = (line: Line) => sum(line.map(pieceWidth))

/**
 * The same lines as `wrap`, in number, with the words spread over them evenly: of the arrangements with the fewest
 * lines, the one with the least squared slack summed over all of them, so no last word is left alone where a
 * balance exists. A word wider than `max` is wrapped, not balanced.
 */
function wrapBalanced(words: readonly Word[], max: number): Line[] {
  const n = words.length
  if (n < 3 || words.some(w => wordWidth(w) > max + EPS)) return wrap(words, max)
  const span = (i: number, j: number): number => { // words i..j-1 on one line
    let w = 0
    for (let k = i; k < j; k++) w += wordWidth(words[k]) + (k > i ? pieceWidth(spaceBetween(words[k - 1].at(-1)!, words[k][0])) : 0)
    return w
  }
  const BIG = 1e9
  const best: number[] = Array(n + 1).fill(Infinity)
  const from: number[] = Array(n + 1).fill(0)
  best[0] = 0
  for (let j = 1; j <= n; j++) {
    for (let i = j - 1; i >= 0; i--) {
      const w = span(i, j)
      if (w > max + EPS) break
      const slack = (max - w) ** 2
      if (best[i] + BIG + slack < best[j]) { best[j] = best[i] + BIG + slack; from[j] = i }
    }
  }
  const out: Line[] = []
  for (let j = n; j > 0; j = from[j]) {
    const line: Line = []
    for (let k = from[j]; k < j; k++) {
      if (k > from[j]) line.push(spaceBetween(words[k - 1].at(-1)!, words[k][0]))
      line.push(...words[k])
    }
    out.unshift(merged(line))
  }
  return out
}

const escape = (s: string) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')

const INK = '#1f2328', RULE = '#d8dee4', HEAD = '#f6f8fa', BORDER = '#d0d7de', PILL = '#eaeef2'

/** The three sizes a word can be held to: whole, at its punctuation, at any letter. */
const FLOOR_LEVELS = [
  (w: Word) => wordWidth(w),
  (w: Word) => Math.max(...chunksOf(w).map(wordWidth)),
  (w: Word) => Math.max(...charsOf(w).map(wordWidth)),
]

const STEP = 4, SHRINK_PASSES = 8

/**
 * Column widths for a grid of cells (rows of columns of words), and whether the grid fits the ceiling with words held
 * no lower than `maxLevel` (FLOOR_LEVELS).
 *  1. A grid that fits BUDGET as written is drawn as written: no wrap, no stretch.
 *  2. Else every column starts at its floor, the width of its longest word. If the floors do not fit the budget the
 *     picture widens, to CEILING at most; past that the column with the widest floor gives way first, down to `maxLevel`.
 *  3. Spare width goes where it shortens the table most (`allocate`), then every column is shrunk to the least width that
 *     keeps its lines, and what that frees is handed out again, until nothing moves or SHRINK_PASSES rounds have run.
 *     The hand-out also runs from an even split of the room, and the shorter result is kept.
 */
function columnsFor(grid: readonly (readonly Cell[])[], maxLevel: number): { cols: number[]; fits: boolean } {
  const n = grid[0].length
  const column = (c: number) => grid.flatMap(r => r[c])
  const natural = Array.from({ length: n }, (_, c) => Math.max(...grid.map(r => lineWidth(wrap(r[c], Infinity)[0]))))
  const roomIn = (px: number) => px - 2 * MARGIN - n * 2 * PAD_X

  const level = natural.map(() => 0)
  const floorOf = (c: number) => Math.max(0, ...column(c).map(FLOOR_LEVELS[level[c]]))
  const floors = natural.map((_, c) => floorOf(c))
  while (sum(floors) > roomIn(CEILING)) {
    const giving = floors.map((_, c) => c).filter(c => level[c] < maxLevel)
    if (!giving.length) break
    const c = giving.reduce((a, b) => (floors[b] > floors[a] ? b : a))
    level[c]++
    floors[c] = floorOf(c)
  }
  const fits = sum(floors) <= roomIn(CEILING) + EPS

  const room = roomIn(sum(floors) > roomIn(BUDGET) ? CEILING : BUDGET)
  if (sum(natural) <= room) return { cols: natural, fits }
  const count = (r: number, c: number, w: number) => wrap(grid[r][c], w).length
  const settle = (start: readonly number[]): number[] => {
    let cols = allocate(start, natural, room, STEP, grid.length, count)
    for (let pass = 0; pass < SHRINK_PASSES; pass++) {
      const tight = cols.map((w, c) => {
        let lo = floors[c], hi = w
        const keeps = (x: number) => grid.every((_, r) => count(r, c, x) <= count(r, c, w))
        for (let k = 0; k < 14; k++) { const mid = (lo + hi) / 2; if (keeps(mid)) hi = mid; else lo = mid }
        return hi
      })
      if (tight.every((w, c) => w >= cols[c] - 0.01)) break
      cols = allocate(tight, natural, room, STEP, grid.length, count)
    }
    return cols
  }
  // Two starting points: every column at its floor, and the widest columns cut down to one common width. The step-by-step
  // hand-out is greedy, so on some tables it ends taller than the even split would have; the shorter of the two is kept.
  let cap = 0
  for (let hi = Math.max(...natural), k = 0; k < 30; k++) {
    const mid = (cap + hi) / 2
    if (sum(natural.map((w, c) => Math.max(floors[c], Math.min(w, mid)))) <= room) cap = mid; else hi = mid
  }
  const height = (cols: readonly number[]) => sum(grid.map((_, r) => Math.max(...cols.map((w, c) => count(r, c, w)))))
  const grown = settle(floors)
  const evened = settle(natural.map((w, c) => Math.max(floors[c], Math.min(w, cap))))
  const cols = height(evened) < height(grown) ? evened : grown
  return { cols, fits }
}

/**
 * A table as drawn: column widths, each cell's lines, each row's height, the picture's size, all in 1× px.
 * `cards` is a table drawn as one card a row, a label and a value a line, which `rowsPerCard` rows make up.
 */
export type TableLayout = {
  cols: number[]; align: Align[]; lines: Line[][][]; heights: number[]; width: number; height: number
  cards: boolean; rowsPerCard: number
}

/**
 * No word is split unless it must be (`columnsFor`). When even breaking words at their punctuation cannot fit the
 * columns in CEILING, the table is drawn as cards instead, a header label beside each value, where a value gets the
 * whole width and a word is cut inside its letters only if it is wider than the value column, which is CEILING less the label column and padding.
 */
export function tableLayout(t: Table): TableLayout {
  const head = t.header.map(h => wordsOf(inline(h, true)))
  const body = t.rows.map(r => r.map(cell => wordsOf(inline(cell, false))))
  let grid: Cell[][] = [head, ...body], align: Align[] = t.align, cards = false
  let { cols, fits } = columnsFor(grid, 1)
  if (!fits && body.length) {
    cards = true
    grid = body.flatMap(r => head.map((h, c) => [h, r[c]]))
    align = ['left', 'left']
    cols = columnsFor(grid, 2).cols
  }
  const n = cols.length
  const lines = grid.map(r => r.map((words, c) => wrapBalanced(words, cols[c])))
  const heights = lines.map(r => Math.max(...r.map(ls => ls.length)) * LINE + 2 * PAD_Y)
  return {
    cols, align, lines, heights, cards, rowsPerCard: cards ? t.header.length : 0,
    width: Math.ceil(sum(cols) + n * 2 * PAD_X + 2 * MARGIN), height: Math.ceil(sum(heights) + 2 * MARGIN),
  }
}

export function tableSvg(t: Table): string {
  const { cols, align: aligns, lines, heights, width: W, height: H, cards, rowsPerCard } = tableLayout(t)
  const tableW = sum(cols) + cols.length * 2 * PAD_X
  const tableH = sum(heights)

  const parts = [
    `<rect width="${W}" height="${H}" fill="#fff"/>`,
    `<clipPath id="card"><rect x="${MARGIN}" y="${MARGIN}" width="${tableW}" height="${tableH}" rx="6"/></clipPath>`,
    cards
      ? `<rect x="${MARGIN}" y="${MARGIN}" width="${cols[0] + 2 * PAD_X}" height="${tableH}" fill="${HEAD}" clip-path="url(#card)"/>`
      : `<rect x="${MARGIN}" y="${MARGIN}" width="${tableW}" height="${heights[0]}" fill="${HEAD}" clip-path="url(#card)"/>`,
  ]
  let x0 = MARGIN
  for (const w of cols.slice(0, -1)) {
    x0 += w + 2 * PAD_X
    parts.push(`<line x1="${x0}" y1="${MARGIN}" x2="${x0}" y2="${MARGIN + tableH}" stroke="${RULE}"/>`)
  }
  let y = MARGIN
  lines.forEach((r, i) => {
    if (i > 0) parts.push(`<line x1="${MARGIN}" y1="${y}" x2="${MARGIN + tableW}" y2="${y}" stroke="${(cards ? i % rowsPerCard === 0 : i === 1) ? BORDER : RULE}"${cards && i % rowsPerCard === 0 ? ' stroke-width="2.5"' : ''}/>`)
    let x = MARGIN
    r.forEach((ls, c) => {
      const align = aligns[c]
      ls.forEach((line, k) => {
        const slack = cols[c] - lineWidth(line)
        let px = x + PAD_X + (align === 'right' ? slack : align === 'center' ? slack / 2 : 0)
        const base = y + PAD_Y + k * LINE + BASE
        for (const p of line) {
          const body = p.text.trimStart()
          const at = px + width(p.text.slice(0, p.text.length - body.length), p.style)
          if (body) {
            if (p.style === 'code') parts.push(`<rect x="${at - 1}" y="${base - CODE_SIZE}" width="${width(body, p.style) + 2}" height="${18 * K}" rx="${3 * K}" fill="${PILL}"/>`)
            const face = p.style === 'code' ? ` font-family="Menlo" font-size="${CODE_SIZE}"` : p.style === 'bold' ? ' font-weight="700"' : ''
            parts.push(`<text x="${at}" y="${base}"${face}>${escape(body)}</text>`)
          }
          px += pieceWidth(p)
        }
      })
      x += cols[c] + 2 * PAD_X
    })
    y += heights[i]
  })
  parts.push(`<rect x="${MARGIN + 0.5}" y="${MARGIN + 0.5}" width="${tableW - 1}" height="${tableH - 1}" rx="6" fill="none" stroke="${BORDER}"/>`)
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W * 2}" height="${H * 2}" viewBox="0 0 ${W} ${H}" font-family="Helvetica" font-size="${SIZE}" fill="${INK}">${parts.join('')}</svg>`
}

const run = promisify(execFile)
export const SIPS = '/usr/bin/sips' // ships with macOS; rasterizes SVG through CoreSVG

/** Draws the table as a PNG at `png` (its SVG beside it), or rejects saying why: sips missing, failed or past 10 s. */
export async function drawTablePng(t: Table, png: string): Promise<void> {
  const svg = png.replace(/\.png$/, '.svg')
  writeFileSync(svg, tableSvg(t))
  try {
    await run(SIPS, ['-s', 'format', 'png', svg, '--out', png], { timeout: 10_000 })
  } catch (err) {
    const e = err as { code?: unknown; stderr?: string; killed?: boolean; message?: string }
    const why = e.code === 'ENOENT' ? `${SIPS} is missing (not macOS)` : e.killed ? 'sips ran past 10 s' : `sips exited ${e.code}: ${(e.stderr ?? e.message ?? '').trim().split('\n')[0]}`
    throw new Error(why)
  }
}
