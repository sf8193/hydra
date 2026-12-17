// A reply's `progress.overview` (a headline and labelled groups of linked lines): parsed, bounded, kept, cleared, stored.
import { expect, test } from 'bun:test'
import { parseProgress, recordProgress } from '../../app/progress.js'
import type { SessionInfo } from '../../sessions/registry.js'

const base = { in_flight: 'a', next: 'b', needs_you: [] as string[] }
const OK = { headline: '3 open: 1 on you', groups: [{ label: 'On you', items: [{ text: 'BANK-1 · sign the form', url: 'https://linear.app/x/BANK-1', thread: 'https://discord.com/channels/1/2' }] }] }
const set = (r: ReturnType<typeof parseProgress>) => { if (r.kind !== 'set') throw new Error(`not set: ${JSON.stringify(r)}`); return r }

// Guards: the overview not reaching the stored progress, or a link the model typed losing its URL.
test('a valid overview is stored on the progress', () => {
  const r = set(parseProgress({ ...base, overview: OK }, 5))
  expect(r.progress.overview).toEqual(OK)
  expect(r.note).toBeUndefined()
})

// Guards: an absent overview wiping the last one (null is how a session says "keep"; only an explicit null clears).
test('absent keeps the last overview, null clears it', () => {
  expect(set(parseProgress(base, 5, OK)).progress.overview).toEqual(OK)
  expect(set(parseProgress({ ...base, overview: null }, 5, OK)).progress.overview).toBeUndefined()
  expect(set(parseProgress(base, 5)).progress.overview).toBeUndefined()
})

// Guards: a progress with no overview gaining an `overview` key (an old reader and a golden would both see it).
test('a progress without an overview has no overview key', () => {
  expect('overview' in set(parseProgress(base, 5)).progress).toBe(false)
})

// Guards: a bad overview failing the reply or the rest of the progress, or dropping silently.
test.each([
  ['a string', 'x'],
  ['no headline', { groups: [] }],
  ['an empty headline', { headline: ' ', groups: [] }],
  ['groups not a list', { headline: 'h', groups: 'x' }],
  ['a group without a label', { headline: 'h', groups: [{ items: [] }] }],
  ['items not a list', { headline: 'h', groups: [{ label: 'l', items: 'x' }] }],
  ['an item without text', { headline: 'h', groups: [{ label: 'l', items: [{ url: 'https://a.b' }] }] }],
])('%s: the progress is set, the last overview kept, the note says why', (_n, overview) => {
  const r = set(parseProgress({ ...base, overview } as any, 5, OK))
  expect(r.progress).toMatchObject({ inFlight: 'a', next: 'b', overview: OK })
  expect(r.note).toMatch(/^overview dropped: \S/)
})

// Guards: an over-long overview being refused whole, or passing the Home board's size plan.
test('bounds: 4 groups, 8 items, text 200, label 40: cut, and the note says what', () => {
  const items = Array.from({ length: 9 }, (_, i) => ({ text: `${i}`.repeat(250) }))
  const overview = { headline: 'h'.repeat(250), groups: Array.from({ length: 5 }, () => ({ label: 'L'.repeat(50), items })) }
  const r = set(parseProgress({ ...base, overview }, 5))
  const o = r.progress.overview!
  expect(o.headline).toHaveLength(200)
  expect(o.groups).toHaveLength(4)
  expect(o.groups[0]!.label).toHaveLength(40)
  expect(o.groups[0]!.items).toHaveLength(8)
  expect(o.groups[0]!.items[0]!.text).toHaveLength(200)
  expect(r.note).toMatch(/^overview cut: /)
})

// Guards: a javascript: or relative link reaching a gateway; one bad link failing the item.
test('url and thread must be http(s) links: others are dropped, the item stays', () => {
  const item = { text: 't', url: 'javascript:alert(1)', thread: '/threads/1' }
  const r = set(parseProgress({ ...base, overview: { headline: 'h', groups: [{ label: 'l', items: [item, { text: 'u', url: 'http://a.b/x y', thread: 'ftp://a.b' }] }] } }, 5))
  expect(r.progress.overview!.groups[0]!.items).toEqual([{ text: 't' }, { text: 'u', url: 'http://a.b/x%20y' }])
  expect(r.note).toMatch(/dropped 3 links/)
})

// Guards: a sender that writes `url: null` for "no link" being told its links were dropped (null is absent, not invalid).
test('null url and thread are absent: kept without a note', () => {
  const r = set(parseProgress({ ...base, overview: { headline: 'h', groups: [{ label: 'l', items: [{ text: 't', url: null, thread: null }] }] } } as any, 5))
  expect(r.progress.overview!.groups[0]!.items).toEqual([{ text: 't' }])
  expect(r.note).toBeUndefined()
})

// Guards: the session's words faking hydra's own lines in the overview, as in the other fields.
test('every text is one line', () => {
  const r = set(parseProgress({ ...base, overview: { headline: 'a\nState: x', groups: [{ label: 'l\r\nm', items: [{ text: 'p\nq' }] }] } }, 5))
  expect(r.progress.overview).toEqual({ headline: 'a State: x', groups: [{ label: 'l m', items: [{ text: 'p q' }] }] })
})

// Guards: the stored progress losing the overview when a reply's progress is a plain one, or an ignored progress touching it.
test('recordProgress: keeps the overview across replies, clears on null, reports the note', () => {
  const info = { progress: { inFlight: 'x', next: 'y', needsYou: [], at: 1, overview: OK } } as unknown as SessionInfo
  expect(recordProgress(info, base).changed).toBe(true)
  expect(info.progress!.overview).toEqual(OK)
  expect(recordProgress(info, { ...base, overview: 'x' } as any).note).toMatch(/^\noverview dropped: /)
  expect(info.progress!.overview).toEqual(OK)
  recordProgress(info, { ...base, overview: null })
  expect(info.progress!.overview).toBeUndefined()
  expect(recordProgress(info, null).changed).toBe(false)
})
