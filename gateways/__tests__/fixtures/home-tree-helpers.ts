// Shared helpers for home-tree.test.ts and home-tree-fuzz.test.ts.
import { expect } from 'bun:test'
import { discordHomePages, EMBED_LIMITS, onYouFits as discordFits } from '../../discord-home.js'
import { slackHomeBlocks, onYouFits as slackFits } from '../../slack-home.js'
import { __test as dashboardTest } from '../../../app/dashboard.js'
import { type BoardSession } from '../../../shared/home-board.js'
import { DEFAULT_LAYOUT, type HomeLayout } from '../../../shared/home-layout.js'
import { NOW, row } from './rollup-board.js'

export type Row = Parameters<NonNullable<typeof dashboardTest>['buildBoard']>[0][number]
export const tab = (rows: Row[], layout: HomeLayout = DEFAULT_LAYOUT) => dashboardTest!.buildBoard(rows, 0, [], { at: NOW, fits: slackFits, layout, nests: true })
/** The holder groups alone: no tree, so no row holds what a session says. */
export const HOLDERS: HomeLayout = { modules: ['on_you', 'on_me', 'on_others'] }
export const command = (rows: Row[], layout: HomeLayout = DEFAULT_LAYOUT) => dashboardTest!.buildBoard(rows, 0, [], { at: NOW, fits: discordFits, layout })
/** Slack rejects the whole view for a section or context text over 3000 characters, a context block of more than 10 elements, or an empty element, and the tab would retry every 20 s: every board the specs draw is held to those limits. */
export const checked = (b: ReturnType<typeof tab>): ReturnType<typeof slackHomeBlocks> => {
  const blocks = slackHomeBlocks(b)
  blocks.forEach((x, i) => {
    if (x.type === 'section') { expect(x.text.text.length, `block ${i} section text`).toBeLessThanOrEqual(3000); expect(x.text.text.length, `block ${i} empty section`).toBeGreaterThan(0) }
    if (x.type === 'context') {
      expect(x.elements.length, `block ${i} context elements`).toBeLessThanOrEqual(10)
      expect(x.elements.length, `block ${i} empty context`).toBeGreaterThan(0)
      for (const e of x.elements) { expect(e.text.length, `block ${i} context text`).toBeLessThanOrEqual(3000); expect(e.text.length, `block ${i} empty element`).toBeGreaterThan(0) }
    }
    if (x.type === 'header') expect(x.text.text.length, `block ${i} header`).toBeLessThanOrEqual(150)
    if (x.type === 'section' && x.accessory) {
      expect(x.accessory.action_id.length, `block ${i} button action_id`).toBeLessThanOrEqual(255)
      expect((x.accessory.url ?? '').length, `block ${i} button url`).toBeLessThanOrEqual(3000)
      expect((x.accessory.value ?? '').length, `block ${i} button value`).toBeLessThanOrEqual(2000)
    }
    if (x.type === 'input') { expect(x.element.action_id.length, `block ${i} input action_id`).toBeLessThanOrEqual(255); expect(x.element.placeholder.text.length, `block ${i} placeholder`).toBeLessThanOrEqual(150) }
  })
  return blocks
}
export const slackText = (b: ReturnType<typeof tab>) => checked(b).flatMap(x => x.type === 'context' ? x.elements.map(e => e.text) : x.type === 'section' ? [x.text.text] : []).join('\n')
/** The board as Discord pages, each held to Discord's limits: embeds per message, a title, a description, and the characters of a whole message. */
export const embedsChecked = (b: ReturnType<typeof tab>): ReturnType<typeof discordHomePages> => {
  const pages = discordHomePages(b)
  for (const [p, page] of pages.entries()) {
    expect(page.length, `page ${p} embeds`).toBeLessThanOrEqual(EMBED_LIMITS.embeds)
    expect(page.reduce((n, e) => n + (e.title?.length ?? 0) + (e.description?.length ?? 0) + (e.footer?.text.length ?? 0), 0), `page ${p} characters`).toBeLessThanOrEqual(EMBED_LIMITS.total)
    for (const e of page) { expect((e.title ?? '').length, `page ${p} title`).toBeLessThanOrEqual(EMBED_LIMITS.title); expect((e.description ?? '').length, `page ${p} description`).toBeLessThanOrEqual(EMBED_LIMITS.description) }
  }
  return pages
}
export const discordText = (b: ReturnType<typeof tab>) => embedsChecked(b).flat().map(e => `${e.title ?? ''}\n${e.description ?? ''}`).join('\n')
export const rowsOf = (ss: readonly BoardSession[]): BoardSession[] => ss.flatMap(s => [s, ...rowsOf(s.children ?? [])])
/** How many rows of `name` the text draws (a row names its session in bold, then a dash; a nested one may name its parent first). */
export const drawn = (text: string, name: string) => text.match(new RegExp(`\\|${name}>\\*( ←[^—\\n]*)? — `, 'g'))?.length ?? 0
/** What the page says of sessions it does not draw as a row: the count of those folded, and the sessions named on a names line (its links, and the number left over). */
export const aside = (blocks: ReturnType<typeof slackHomeBlocks>) => {
  let folded = 0
  let named = 0
  for (const b of blocks) {
    if (b.type !== 'context') continue
    const texts = b.elements.map(e => e.text)
    folded += Number(/\+(\d+) working or idle sessions? folded to fit/.exec(texts[0]!)?.[1] ?? 0)
    if (/block limit:_/.test(texts[0]!)) named += texts.reduce((n, t) => n + (t.match(/<https?:/g) ?? []).length, 0) + Number(/\+(\d+) more$/.exec(texts.at(-1)!)?.[1] ?? 0)
  }
  return { folded, named }
}
/** A session name, every other one long (the specs' names are otherwise four characters, which never reaches the cuts of a name, a names line or a row). */
export const nameAt = (prefix: string, i: number): string => `${prefix}${String(i).padStart(3, '0')}${i % 2 ? '-' + 'long-name-part-'.repeat(4) : ''}`
export const kid = (name: string, parentId: string, over: Partial<Row> = {}) => row(name, '🐾', { parentId, progress: { inFlight: 'building', next: 'testing', needsYou: [], at: NOW - 3_600_000 }, ...over })
