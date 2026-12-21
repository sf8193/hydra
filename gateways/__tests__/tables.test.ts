import { describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { allocate, drawTablePng, findTables, SIPS, tableCodeBlock, tableLayout, tableLinks, tableSvg, width, BUDGET, CEILING, CODE_SIZE, SIZE, type Line } from '../tables.js'
import { CORPUS } from './fixtures/table-corpus.js'

const lines = (t: string) => t.split('\n')
const sum = (xs: number[]) => xs.reduce((a, x) => a + x, 0)
const viewWidth = (svg: string) => Number(/viewBox="0 0 (\d+)/.exec(svg)![1])

describe('findTables', () => {
  test('a GFM table: header, delimiter and body rows, with alignment and escaped pipes', () => {
    const [t] = findTables(lines('intro\n| Name | Count |\n|:--|--:|\n| a \\| b | 3 |\n| c | 10 |\noutro'))
    expect(t).toEqual({ start: 1, end: 5, header: ['Name', 'Count'], align: ['left', 'right'], rows: [['a | b', '3'], ['c', '10']] })
  })

  test('rows without a delimiter row, a delimiter of another width, and tables inside code are not tables', () => {
    expect(findTables(lines('| a | b |\n| 1 | 2 |'))).toEqual([])
    expect(findTables(lines('| a | b |\n|---|\n| 1 | 2 |'))).toEqual([])
    expect(findTables(lines('```\n| a | b |\n|---|---|\n```'))).toEqual([])
    expect(findTables(lines('~~~\n| a | b |\n|---|---|\n~~~'))).toEqual([])
  })

  test('a table ends at the first line without a pipe; outer pipes are optional', () => {
    const ts = findTables(lines('a | b\n--- | ---\n1 | 2\n\n| x |\n|---|\n| y |'))
    expect(ts.map(t => [t.start, t.end, t.rows])).toEqual([[0, 3, [['1', '2']]], [4, 7, [['y']]]])
  })

  test('short rows are padded and long ones cut to the header', () => {
    const [t] = findTables(lines('| a | b |\n|---|---|\n| 1 |\n| 1 | 2 | 3 |'))
    expect(t.rows).toEqual([['1', ''], ['1', '2']])
  })
})

describe('tableLinks', () => {
  test('once each, bare URLs kept whole, code spans are not links', () => {
    const [t] = findTables(lines('| a | b |\n|---|---|\n| [x](https://e.com/1) | https://e.com/2 |\n| [x](https://e.com/1) | `https://e.com/code` |'))
    expect(tableLinks(t)).toEqual(['[x](https://e.com/1)', '<https://e.com/2>'])
  })

  test('code in a link keeps its text; a URL with parentheses stays whole', () => {
    const [t] = findTables(lines('| a | b |\n|---|---|\n| [a `b`](https://e.com/c) | https://en.wikipedia.org/wiki/Foo_(bar) |'))
    expect(tableLinks(t)).toEqual(['[a `b`](https://e.com/c)', '<https://en.wikipedia.org/wiki/Foo_(bar)>'])
  })
})

describe('tableCodeBlock', () => {
  test('aligns columns, right-aligned where the delimiter says, wide characters counted twice', () => {
    const [t] = findTables(lines('| Name | n |\n|---|--:|\n| 日本 | 3 |\n| ab | 10 |'))
    expect(tableCodeBlock(t)).toBe('```\nName   n\n────────\n日本   3\nab    10\n```')
  })
})

describe('tableSvg', () => {
  test('2× its layout, escaped, links drawn as their text, the header and whole-bold cells at weight 700', () => {
    const [t] = findTables(lines('| <b> & co | Link |\n|---|---|\n| **y** | [PR #1](https://example.com/1) |'))
    const svg = tableSvg(t)
    const [, w, h, vw, vh] = /width="(\d+)" height="(\d+)" viewBox="0 0 (\d+) (\d+)"/.exec(svg)!.map(Number)
    expect([w, h]).toEqual([vw * 2, vh * 2])
    expect(svg).toContain('&lt;b&gt; &amp; co')
    expect(svg).toContain('>PR #1<')
    expect(svg).not.toContain('https://')
    // CoreSVG draws weight "bold" regular; 700 is what it honours.
    expect(svg).toMatch(/font-weight="700"[^>]*>&lt;b&gt;/)
    expect(svg).toMatch(/font-weight="700"[^>]*>y</)
  })

  test('a long cell wraps to keep the picture phone-legible; a column rule between columns', () => {
    const long = Array(40).fill('lorem').join(' ')
    const svg = tableSvg(findTables(lines(`| Status | Description |\n|---|---|\n| merged | ${long} |`))[0])
    expect(viewWidth(svg)).toBeLessThanOrEqual(BUDGET)
    expect(svg).toContain('>merged<')
    expect(svg.match(new RegExp(`<line x1="[\\d.]+" y1="${16 * SCALE}"`, 'g'))).toHaveLength(1)
  })

  test('emoji are measured wider than letters, so a cell holding them is not overrun', () => {
    const vw = (cell: string) => viewWidth(tableSvg(findTables(lines(`| ${cell} |\n|---|`))[0]))
    expect(vw('❌❌❌')).toBeGreaterThan(vw('WWW'))
  })
})

const corpus = (name: string) => findTables(CORPUS[name].split('\n'))[0]
const lineText = (l: Line) => l.map(p => p.text).join('')
/** The words a cell shows, marks removed: what a line may be cut between, never inside. */
const shown = (cell: string) => cell.replace(/\*\*|`/g, '').split(/\s+/).filter(Boolean)

// The picture's height (px, 1×) under the algorithm this replaced, which cut words at 64 px, run at today's type size and
// budget. Recorded from it on CORPUS. Left out: the tables whose words cannot all stay whole within the widest picture.
const LEGACY_HEIGHT: Record<string, number> = {
  example: 1112, 'many-short': 274, 'huge-prose': 315, 'key-value': 380, 'status-list': 300,
  'numbers-right': 228, 'single-column': 176, 'emoji-cjk': 176,
}
const SCALE = SIZE / 15

describe('tableLayout', () => {
  test('no word is ever split when its column can hold it', () => {
    for (const name of Object.keys(LEGACY_HEIGHT)) {
      const t = corpus(name)
      const { lines } = tableLayout(t)
      for (const [r, row] of [t.header, ...t.rows].entries()) row.forEach((cell, c) => {
        expect({ name, r, c, words: lines[r][c].flatMap(l => lineText(l).split(' ')) }).toEqual({ name, r, c, words: shown(cell) })
      })
    }
  })

  test('a label column stays at its longest word; prose takes the width', () => {
    const kv = tableLayout(corpus('key-value')).cols
    expect(kv[0]).toBeCloseTo(15 * 0.6 * CODE_SIZE, 0) // HYDRA_STATE_DIR in monospace, 15 characters
    expect(kv[1]).toBeGreaterThan(2 * kv[0])
    const [piece, gives, breaks] = tableLayout(corpus('example')).cols
    expect(piece).toBeLessThan(gives)
    expect(piece).toBeLessThan(180) // "Contract-version", the longest word, is about 143
    expect(gives + breaks).toBeGreaterThan(1.5 * piece)
    const status = tableLayout(corpus('status-list')).cols
    expect(status[0]).toBeLessThan(60)
    expect(status[2]).toBeGreaterThan(280)
  })

  test('is never taller than the algorithm it replaced', () => {
    for (const [name, was] of Object.entries(LEGACY_HEIGHT)) expect({ name, ok: tableLayout(corpus(name)).height <= was }).toEqual({ name, ok: true })
  })

  test('a table that fits as written is drawn as written: no wrap, no stretch', () => {
    const t = findTables(lines('| a | b |\n|---|---|\n| one | two words |'))[0]
    const { lines: ls, width } = tableLayout(t)
    expect(ls.flat().every(cell => cell.length === 1)).toBe(true)
    expect(width).toBeLessThan(250)
  })

  test('widens past the budget rather than cut a word, up to a ceiling, and no further', () => {
    const { width, lines: ls } = tableLayout(corpus('long-identifiers'))
    expect(width).toBeGreaterThan(BUDGET)
    expect(width).toBeLessThanOrEqual(CEILING)
    expect(ls[1][0].map(lineText)).toEqual(['HYDRA_SPAWN_MODEL_OVERRIDE_ALL'])
    for (const name of Object.keys(CORPUS)) expect(tableLayout(corpus(name)).width).toBeLessThanOrEqual(CEILING)
  })

  test('when the widest picture cannot hold its words whole, they break at punctuation, not mid-letter', () => {
    const w = ['alpha-bravo-charlie-delta-echo', 'foxtrot_golf_hotel_india_juliet', 'kilo/lima/mike/november/oscar', 'papa.quebec.romeo.sierra.tango', 'uniform-victor-whiskey-xray-yankee']
    const t = findTables(lines(`| ${w.map((_, i) => `h${i}`).join(' | ')} |\n|${'---|'.repeat(5)}\n| ${w.join(' | ')} |`))[0]
    const { lines: ls, width } = tableLayout(t)
    expect(width).toBeLessThanOrEqual(CEILING)
    expect(ls[1].some(cell => cell.length > 1)).toBe(true) // the widest columns gave way; the rest kept their words whole
    ls[1].forEach((cell, c) => {
      // Put back together with no space after a line that ends in punctuation, it is the word again.
      expect(cell.map(lineText).reduce((a, l) => a + (/[-_/.]$/.test(a) ? '' : ' ') + l)).toBe(w[c])
    })
  })

  test('cards appear exactly when the words cannot fit the ceiling even broken at punctuation', () => {
    const cards = Object.keys(CORPUS).filter(name => tableLayout(corpus(name)).cards)
    expect(cards).toEqual(['unbreakable-wide', 'twelve-columns', 'six-column-cards'])
    const { cols, lines: ls, width, rowsPerCard } = tableLayout(corpus('six-column-cards'))
    expect(width).toBeLessThanOrEqual(CEILING)
    expect(rowsPerCard).toBe(6)
    expect(ls.length).toBe(2 * 6) // a line of each card per column
    expect(ls[0][0].map(lineText)).toEqual(['Service'])
    expect(cols[0]).toBeLessThan(cols[1] / 2) // labels stay narrow
    // The long URL is broken after its punctuation, not inside a run of letters.
    const url = ls[4][1].map(lineText)
    expect(url.length).toBeGreaterThan(1)
    expect(url.slice(0, -1).every(l => /[-_/.]$/.test(l))).toBe(true)
  })

  test('only as a last resort, in a card, a run of letters wider than any picture is cut', () => {
    const t = findTables(lines(`| x | y |\n|---|---|\n| a | ${'z'.repeat(300)} |`))[0]
    const { lines: ls, width, cards } = tableLayout(t)
    expect(cards).toBe(true)
    expect(width).toBeLessThanOrEqual(CEILING)
    expect(ls[1][1].length).toBeGreaterThan(1)
    expect(ls[1][1].map(lineText).join('')).toBe('z'.repeat(300))
  })

  test('lines are balanced: no orphan last word where an even split exists', () => {
    const seven = Array(7).fill('mmmmmmmm').join(' ')
    const t = findTables(lines(`| h |\n|---|\n| ${seven} |`))[0]
    const cell = tableLayout(t).lines[1][0]
    expect(cell.length).toBeGreaterThan(1)
    const count = cell.map(l => lineText(l).split(' ').length)
    expect(Math.max(...count) - Math.min(...count)).toBeLessThanOrEqual(1)
  })

  test('code is drawn in code, bold in bold, a link as its text, and none of it with its marks', () => {
    const t = findTables(lines('| h |\n|---|\n| run `a b` and **bold `c`** or [link](https://e.com) and *it* |'))[0]
    const cell = tableLayout(t).lines[1][0].flat()
    expect(cell.map(p => p.style)).toEqual(expect.arrayContaining(['text', 'bold', 'code']))
    const text = cell.map(p => p.text).join('')
    expect(text).not.toMatch(/[`*\[\]]|https/)
    expect(text).toContain('link')
    const svg = tableSvg(t)
    expect(svg).toMatch(/<rect [^>]*rx="[\d.]+" fill="#eaeef2"\/><text [^>]*font-family="Menlo"[^>]*>a b</)
    expect(svg).toMatch(/font-weight="700">bold</)
  })

  test('a code span is one word: a space inside it is not a place to break', () => {
    const t = corpus('code-heavy')
    const { lines: ls } = tableLayout(t)
    t.rows.forEach((row, i) => {
      const span = /`([^`]+)`/.exec(row[0])![1]
      expect(ls[i + 1][0].map(lineText)).toEqual([span])
    })
    // Too wide for any column to hold, it breaks at a space inside the code only because it must.
    const wide = findTables(lines(`| a | b |\n|---|---|\n| \`${'word '.repeat(60)}end\` | x |`))[0]
    const cell = tableLayout(wide).lines[1][0].map(lineText)
    expect(cell.length).toBeGreaterThan(1)
    expect(cell.join('').replace(/\s+/g, ' ').trim()).toBe(`${'word '.repeat(60)}end`)
  })

  test('code is measured as monospace: its width is 0.6 em a character, whatever the letters', () => {
    const w = (s: string) => tableLayout(findTables(lines(`| \`${s}\` |\n|---|`))[0]).cols[0]
    expect(w('iiiiiiii')).toBeCloseTo(w('WWWWWWWW'), 5)
    expect(w('iiiiiiii')).toBeCloseTo(8 * 0.6 * CODE_SIZE, 5)
  })

  test('numbers align right when the delimiter row asks', () => {
    const svg = tableSvg(corpus('numbers-right'))
    const x = (s: string) => Number(new RegExp(`<text x="([\\d.]+)" y="[\\d.]+">${s}<`).exec(svg)![1])
    // Right-aligned, a shorter number starts further right than a longer one in its column.
    expect(x('9,000,000') - x('12,500,000')).toBeGreaterThan(0)
    expect(x('3,500,000') - x('34,750,000')).toBeGreaterThan(0)
  })
})

// The algorithm this replaced, ported: columns floored at 64 px and water-filled to equal widths, words cut where they
// overrun. Run at today's type size and budget, on tables whose words are under 64 px, so it never had to cut one. With
// many columns its 64 px floors overran the budget, which this layout keeps unless its own floors need more; the
// comparison below leaves those out.
function legacyLayout(t: ReturnType<typeof corpus>): { height: number; width: number } {
  const K = SIZE / 15, LINE = 22 * K, PAD_X = 12 * K, PAD_Y = 8 * K, MARGIN = 16 * K
  const rows = [t.header, ...t.rows].map(r => r.map(cell => cell.replace(/\*\*|`/g, '')))
  const wrapped = (text: string, max: number, bold: boolean) => {
    let n = 1, line = ''
    for (const word of text.split(/\s+/).filter(Boolean)) {
      const joined = line ? `${line} ${word}` : word
      if (width(joined, bold ? 'bold' : 'text') <= max) { line = joined; continue }
      if (line) n++
      line = word
    }
    return n
  }
  const natural = t.header.map((_, c) => Math.max(...rows.map((r, i) => width(r[c], i === 0 ? 'bold' : 'text'))))
  const floors = natural.map(w => Math.min(w, 64))
  const room = BUDGET - 2 * MARGIN - natural.length * 2 * PAD_X
  const total = (cap: number) => natural.reduce((a, w, c) => a + Math.max(floors[c], Math.min(w, cap)), 0)
  let lo = 0
  if (total(Infinity) > room) {
    let hi = Math.max(...natural)
    for (let k = 0; k < 30; k++) { const mid = (lo + hi) / 2; if (total(mid) <= room) lo = mid; else hi = mid }
  }
  const cols = total(Infinity) <= room ? natural : natural.map((w, c) => Math.max(floors[c], Math.min(w, lo)))
  const heights = rows.map((r, i) => Math.max(...r.map((cell, c) => wrapped(cell, cols[c], i === 0))) * LINE + 2 * PAD_Y)
  return { height: Math.ceil(heights.reduce((a, h) => a + h, 0) + 2 * MARGIN), width: sum(cols) + cols.length * 2 * PAD_X + 2 * MARGIN }
}
const legacyHeight = (t: ReturnType<typeof corpus>) => legacyLayout(t).height

describe('tableLayout against the algorithm it replaced, on generated tables', () => {
  // A fixed pseudo-random stream, so a failure names the same table every run.
  let seed = 20240607
  const rnd = (n: number) => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed % n }
  const letters = 'etaoinshrdlu'
  // Plain words only: the old layout measured bold and code as regular text, so a table of them is not a fair comparison.
  const word = () => Array.from({ length: 1 + rnd(6) }, () => letters[rnd(letters.length)]).join('')
  const cell = (max: number) => Array.from({ length: 1 + rnd(max) }, word).join(' ')
  const tables = Array.from({ length: 1500 }, () => {
    const n = 1 + rnd(7)
    const row = (max: number) => `| ${Array.from({ length: n }, () => cell(max)).join(' | ')} |`
    const md = [row(3), `|${'---|'.repeat(n)}`, ...Array.from({ length: 1 + rnd(8) }, () => row(1 + rnd(2) * 10))].join('\n')
    return { md, t: findTables(md.split('\n'))[0] }
  })

  test('two columns holding a row\'s height between them do not stall the hand-out', () => {
    const md = '| h0 how | h1 be | h2 | h3 |\n|---|---|---|---|\n| my | find | ok bind_conversation gateways/tables.ts | 42 **an** of write |'
    const t = findTables(md.split('\n'))[0]
    const { height, width: w } = tableLayout(t)
    expect(height).toBeLessThanOrEqual(legacyHeight(t))
    expect(w).toBeGreaterThan(BUDGET - 40)
  })

  test('never taller than the algorithm it replaced', () => {
    const bad: string[] = []
    for (const { md, t } of tables) {
      const { height, cards } = tableLayout(t)
      const was = legacyLayout(t)
      if (!cards && was.width <= BUDGET && height > was.height) bad.push(`taller ${height} > ${was.height}\n${md}`)
    }
    expect(bad.length).toBe(0)
  }, 30_000)
})

describe('allocate', () => {
  const linesOf = (content: number[][]) => (r: number, c: number, w: number) => Math.ceil(content[r][c] / w)

  test('tied tallest cells in a row: widening one cuts no row, yet the room is still spent on both', () => {
    const content = [[600, 600]]
    const w = allocate([60, 60], [600, 600], 500, 4, 1, linesOf(content))
    expect(Math.min(...w)).toBeGreaterThanOrEqual(200)
    expect(sum(w)).toBeGreaterThan(500 - 4 * 2)
  })

  test('on generated tables it ends only where no single step shortens any cell', () => {
    const stuck: string[] = []
    let seed = 7
    const rnd = (n: number) => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed % n }
    for (let i = 0; i < 150; i++) {
      const cols = 2 + rnd(4), rows = 1 + rnd(5)
      const content = Array.from({ length: rows }, () => Array.from({ length: cols }, () => 20 + rnd(700)))
      const naturals = Array.from({ length: cols }, (_, c) => Math.max(...content.map(r => r[c])))
      const floors = naturals.map(n => Math.min(n, 30 + rnd(40)))
      const room = sum(floors) + rnd(Math.max(1, sum(naturals) - sum(floors)))
      const lines = linesOf(content)
      const w = allocate(floors, naturals, room, 4, rows, lines)
      const spare = room - sum(w)
      expect(spare).toBeGreaterThanOrEqual(-1e-6)
      for (let c = 0; c < cols; c++) {
        for (let to = w[c] + 4; to - w[c] <= spare; to += 4) {
          if (w[c] >= naturals[c]) break
          const x = Math.min(to, naturals[c])
          for (let r = 0; r < rows; r++) if (lines(r, c, x) < lines(r, c, w[c])) stuck.push(`table ${i}, column ${c}, row ${r}`)
        }
      }
    }
    expect(stuck).toEqual([])
  }, 30_000)
})

describe('tableCodeBlock wrapping', () => {
  test('a wide table wraps its cells at spaces and loses no word', () => {
    for (const name of Object.keys(CORPUS)) {
      const t = corpus(name)
      const block = tableCodeBlock(t)
      const body = block.split('\n').slice(1, -1).join(' ')
      for (const cell of [...t.header, ...t.rows.flat()]) for (const word of cell.split(/\s+/).filter(Boolean)) expect({ name, word, found: body.includes(word) }).toEqual({ name, word, found: true })
    }
  })

  test('a `code span` is one word in the block too', () => {
    const t = findTables(lines(`| Command | What it does |\n|---|---|\n| \`hydra health --daemon discord\` | ${'prints one line per session '.repeat(4)} |`))[0]
    expect(tableCodeBlock(t).split('\n').some(l => l.startsWith('`hydra health --daemon discord`'))).toBe(true)
  })

  test('rows are told apart by a blank line only once a cell has wrapped', () => {
    expect(tableCodeBlock(findTables(lines('| a | b |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |'))[0])).not.toContain('\n\n')
    expect(tableCodeBlock(corpus('status-list'))).toContain('\n\n')
  })

  test('past the widest block it is a list of cards, label and value a line, no word cut', () => {
    const block = tableCodeBlock(corpus('six-column-cards'))
    expect(block).toContain('Service       Authorization-gateway')
    expect(block).toContain('Runbook       https://runbooks.example.com/ledger-reconciliation/duplicate-settlement')
    expect(block.split('\n\n')).toHaveLength(2)
  })

  test('a word wider than the block widens it instead of splitting', () => {
    const lines_ = tableCodeBlock(corpus('long-identifiers')).split('\n')
    expect(lines_.some(l => l.includes('`HYDRA_IDEMPOTENCY_LOG_RETENTION`'))).toBe(true)
    expect(Math.max(...lines_.map(l => l.length))).toBeLessThanOrEqual(90)
  })
})

describe.skipIf(!existsSync(SIPS))('drawTablePng (macOS)', () => {
  test('sips draws a real PNG', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tables-test-'))
    try {
      await drawTablePng(findTables(lines('| a | b |\n|---|---|\n| 1 | 2 |'))[0], join(dir, 't.png'))
      expect(readFileSync(join(dir, 't.png')).subarray(1, 4).toString()).toBe('PNG')
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
})
