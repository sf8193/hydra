import { test, expect } from 'bun:test'
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { readerRoute } from '../../app/web-reader.js'
import { apply, OTHERS_KEPT, type Reader, type ReaderWrite } from '../../shared/web-reader.js'

const T = 'web-00000000-0000-4000-8000-000000000001'
const NOW = Date.UTC(2026, 11, 26, 12)
const none: Reader = { seen: {}, drafts: {} }
let n = 0
const draft = (by: string, text: string, base: number, was?: string): ReaderWrite => ({ kind: 'draft', thread: T, text, base, by, id: `w${++n}`, ...(was !== undefined && { was }) })
const run = (...writes: ReaderWrite[]) => writes.reduce((r, w, i) => apply(r, w, NOW + i), none)
const at = (r: Reader) => [r.drafts[T]!.text, r.drafts[T]!.others]

// Guards: words lost, or merged, when two devices changed one draft.
test('the later of two drafts is the draft, and the replaced one is kept', () => {
  expect(at(run(draft('mac', 'start', 0), draft('phone', 'from the phone', 0)))).toEqual(['from the phone', ['start']])
  // The same words twice, and a page writing over its own earlier write, are no second draft.
  expect(at(run(draft('mac', 'start', 0), draft('phone', 'start', 0)))).toEqual(['start', []])
  expect(at(run(draft('mac', 'st', 0), draft('mac', 'start', 0)))).toEqual(['start', []])
  expect(at(run(...Array.from({ length: OTHERS_KEPT + 2 }, (_, i) => draft(`p${i}`, `text ${i}`, 0))))[1]).toEqual(['text 1', 'text 2', 'text 3', 'text 4', 'text 5'])
})

// Guards: the draft hydra holds dropped by a swap from a box that is behind, and a late copy of sent words coming back.
test('a swap keeps hydra\'s own draft, and sent words stay gone after newer ones', () => {
  const two = run(draft('mac', 'old', 0), draft('phone', 'box', 0), draft('tab', 'typed on phone', NOW + 1))
  expect(at(apply(two, { kind: 'swap', thread: T, other: 'old', text: 'box' }, NOW + 9))[1]).toEqual(['typed on phone', 'box'])
  const sent = run(draft('mac', 'ship it', 0), draft('mac', '', NOW, 'ship it'), draft('mac', 'next', NOW + 1))
  expect(at(apply(sent, draft('phone', 'ship it', 0), NOW + 9))).toEqual(['next', ['ship it']])
  // A send whose words go beyond what hydra took, the last answer lost, leaves nothing behind.
  const part = run(draft('mac', 'hel', 0))
  expect(at(apply(part, draft('mac-reloaded', '', 0, 'hello'), NOW + 9))).toEqual(['', []])
})

// Guards: a page that cannot tell its words are in hydra, or that they were sent since its box started.
test('the same words from two pages are both recorded, and a sending keeps its time', () => {
  const second = draft('mac', 'do X', 0), two = run(draft('phone', 'do X', 0), second)
  expect(two.drafts[T]!.ids).toContain((second as { id: string }).id)
  const then = run(draft('phone', 'do X', 0), draft('phone', '', NOW, 'do X'), draft('phone', 'next', NOW + 1))
  expect(then.drafts[T]).toMatchObject({ text: 'next', was: 'do X', wasAt: NOW + 1 })
})

// Guards: a write on its way while another text was swapped in, replacing it unkept; and a page's words offered again and again until
// they push another device's out.
test('a swapped-in text is kept from a late write, and a page offers one text, its last', () => {
  const two = run(draft('mac', 'mine', 0), draft('phone', 'theirs', 0))
  const used = apply(two, { kind: 'swap', thread: T, other: 'mine', text: 'theirs' }, NOW + 5)
  expect(at(apply(used, draft('phone', 'theirs, late', two.drafts[T]!.rev), NOW + 6))).toEqual(['theirs, late', ['theirs', 'mine']])
  const sent = run(draft('phone', 'a', 0), draft('phone', '', NOW, 'a'))
  const once = apply(sent, draft('mac', 'one', 0), NOW + 5)
  expect(at(apply(once, draft('mac', 'one two', 0), NOW + 6))).toEqual(['', ['one two']])
})

// Guards: a write whose answer was lost, sent again, taking the place of what another device wrote since.
test('a write sent again changes nothing', () => {
  const first = draft('phone', 'old', 0), one = run(first), newer = apply(one, draft('mac', 'new', one.drafts[T]!.rev), NOW + 5)
  expect(apply(newer, first, NOW + 9).drafts[T]).toEqual(newer.drafts[T]!)
})

// Guards: a sent draft brought back into the box by a device that was offline.
test('a sent draft stays gone; a longer copy of it is only offered', () => {
  const written = run(draft('phone', 'ship it', 0)), base = written.drafts[T]!.rev
  const sent = apply(written, draft('mac', '', base, 'ship it'), NOW + 10)
  expect(at(apply(sent, draft('phone2', 'ship it', base), NOW + 20))).toEqual(['', []])
  expect(at(apply(sent, draft('phone2', 'ship it today', base), NOW + 20))).toEqual(['', ['ship it today']])
  // Sending an older copy leaves a newer draft alone; sending the very same words clears it.
  const newer = apply(written, draft('phone', 'ship it on Monday', base), NOW + 10)
  expect(at(apply(newer, draft('mac', '', base, 'ship it'), NOW + 20))).toEqual(['ship it on Monday', []])
  expect(at(apply(newer, draft('mac', '', base, 'ship it on Monday'), NOW + 20))).toEqual(['', []])
})

test('use and discard take from the kept texts, and lose none by using one', () => {
  const two = run(draft('mac', 'mine', 0), draft('phone', 'theirs', 0))
  const used = apply(two, { kind: 'swap', thread: T, other: 'mine', text: 'theirs' }, NOW + 5)
  expect(at(used)).toEqual(['mine', ['theirs']])
  expect(at(apply(used, { kind: 'discard', thread: T, other: 'theirs' }, NOW + 6))).toEqual(['mine', []])
})

// Guards: a read mark moved back by a slower device, and "Since you left" lost to a phone that is only connected.
test('seen only moves forward, and only a visible page ends the time away', () => {
  const seen = (id: string, min: number): ReaderWrite => ({ kind: 'seen', thread: T, seen: { id, at: new Date(NOW + min * 60_000).toISOString() } })
  expect(run(seen('b', 2), seen('a', 1)).seen[T]!.id).toBe('b')
  // A chat quiet for months keeps the mark it was just given.
  expect(run(seen('old', -200_000), draft('mac', 'x', 0)).seen[T]!.id).toBe('old')
  const here = apply(none, { kind: 'here' }, NOW), back = apply(apply(here, { kind: 'left' }, NOW + 1000), { kind: 'here' }, NOW + 3_600_000)
  expect(back.away).toEqual({ seen: NOW + 3_600_000, from: NOW + 1000, to: NOW + 3_600_000 })
  expect(apply(back, { kind: 'got' }, NOW + 3_600_001).away).toEqual({ seen: NOW + 3_600_000 })
})

const post = (file: string, body: object) => readerRoute(new Request('http://x/api/reader', { method: 'POST', body: JSON.stringify(body) }), () => {}, file)

// Guards: a broken file written over, and with it every draft in it.
test('a file that cannot be read is kept aside', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'reader-')), file = join(dir, 'web-reader.json')
  writeFileSync(file, '{"drafts": half a wri')
  expect((await post(file, draft('mac', 'new', 0))).status).toBe(200)
  expect(readFileSync(join(dir, readdirSync(dir).find(f => f.includes('broken'))!), 'utf8')).toBe('{"drafts": half a wri')
  expect(JSON.parse(readFileSync(file, 'utf8')).drafts[T].text).toBe('new')
})

test('a write past the limit, or of no shape, is refused and changes nothing', async () => {
  const file = join(mkdtempSync(join(tmpdir(), 'reader-')), 'web-reader.json')
  expect((await post(file, draft('mac', 'x'.repeat(64_001), 0))).status).toBe(400)
  expect((await post(file, { kind: 'draft', thread: 'nope', text: 'x', base: 0, by: 'mac', id: 'i' })).status).toBe(400)
  for (let i = 0; i < 16; i++) await post(file, { kind: 'draft', thread: `web-00000000-0000-4000-8000-0000000000${10 + i}`, text: 'x'.repeat(64_000), base: 0, by: 'mac', id: 'i' })
  expect((await post(file, { kind: 'draft', thread: T, text: 'x'.repeat(64_000), base: 0, by: 'mac', id: 'i' })).status).toBe(409)
  expect(JSON.parse(readFileSync(file, 'utf8')).drafts[T]).toBeUndefined()
})

// Guards: a file from before openings were counted set aside as broken, and every draft in it lost; and an opening not kept.
test('a file without openings is read and takes one', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'reader-')), file = join(dir, 'web-reader.json')
  writeFileSync(file, JSON.stringify(run(draft('mac', 'kept', 0))))
  expect((await post(file, { kind: 'opened', thread: T })).status).toBe(200)
  expect(readdirSync(dir)).toEqual(['web-reader.json'])
  const now = JSON.parse(readFileSync(file, 'utf8'))
  expect([now.drafts[T].text, now.opened[T].score]).toEqual(['kept', 1])
})
