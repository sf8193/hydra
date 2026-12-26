// The board links an ask to the reply message that made it, and a session that puts a choice on a line is pointed to the decision tool.
// Guards: an ask linking the thread in general when its message is known; a link given to the wrong reply (a line sent again, or set with no message); a choice warned about when the tool is off or again on every reply.
import { expect, test } from 'bun:test'
import { parseProgress, readsAsChoice } from '../../app/progress.js'
import { itemsOf, needsOf, lineAskKey, itemAskKey } from '../../shared/home-board.js'
import type { SessionProgress } from '../../sessions/registry.js'

const base = { in_flight: 'a', next: 'b', needs_you: [] as string[], holder: 'me' as const }
const set = (r: ReturnType<typeof parseProgress>): SessionProgress => { if (r.kind !== 'set') throw new Error('not set'); return r.progress }
const M1 = 'https://discord.com/channels/1/2/101', M2 = 'https://discord.com/channels/1/2/102'
const THREAD = 'https://discord.com/channels/1/2'
const row = (progress: SessionProgress) => ({ sessionId: 's', name: 'prism', url: THREAD, openLines: true, progress })
const asked = (p: SessionProgress) => needsOf(row(p)).map(n => [n.text, n.moveUrl])

test('a line is linked to the reply that first asked it; sent again it keeps that link; one asked with no message is linked to the thread', () => {
  const a = set(parseProgress({ ...base, needs_you: ['approve the refund'] }, 10, undefined, { askUrl: M1 }))
  expect(a.askUrls).toEqual({ [lineAskKey('approve the refund')]: M1 })
  expect(asked(a)).toEqual([['approve the refund', M1]])
  const b = set(parseProgress({ ...base, needs_you: ['Approve the refund', 'sign the form'] }, 20, a, { askUrl: M2 }))   // case apart, the same line
  expect(asked(b)).toEqual([['Approve the refund', M1], ['sign the form', M2]])
  const c = set(parseProgress({ ...base, needs_you: ['sign the form', 'pick a date'] }, 30, b))   // set with no message
  expect(asked(c)).toEqual([['sign the form', M2], ['pick a date', undefined]])
  expect(c.askUrls).toEqual({ [lineAskKey('sign the form')]: M2 })   // the line it stopped sending is forgotten
})

test('a line first set with no message is not linked to a later reply that only sends it again', () => {
  const a = set(parseProgress({ ...base, needs_you: ['sign it'] }, 10))
  const b = set(parseProgress({ ...base, needs_you: ['sign it'] }, 20, a, { askUrl: M2 }))
  expect(asked(b)).toEqual([['sign it', undefined]])
})

// Guards: an item's link dropping the direct link where it is done, or an item held by someone else left linking a bare page when its explaining reply is known.
test('every overview item is linked to the reply that first carried it, whoever holds it; its move_url, if any, follows as its direct link', () => {
  const ov = { items: [
    { key: 'PR-1', move: 'merge it', holder: 'you' }, { key: 'PR-2', move: 'merge it', holder: 'you', move_url: 'https://github.com/x/y/pull/2' }, { key: 'PR-3', move: 'wait for CI', holder: { external: 'ci' } },
  ] }
  const p = set(parseProgress({ ...base, overview: ov as never }, 10, undefined, { askUrl: M1 }))
  expect(Object.keys(p.askUrls!)).toEqual([itemAskKey('PR-1', 'merge it'), itemAskKey('PR-2', 'merge it'), itemAskKey('PR-3', 'wait for CI')])
  const items = itemsOf(row(p)).items
  const links = (key: string) => { const i = items.find(x => x.key === key)!; return [i.moveUrl, i.directUrl] }
  expect(links('PR-1')).toEqual([M1, undefined])
  expect(links('PR-2')).toEqual([M1, 'https://github.com/x/y/pull/2'])
  expect(links('PR-3')).toEqual([M1, undefined])
})

test('an item set with no message keeps its move_url as its link, and has no direct link', () => {
  const p = set(parseProgress({ ...base, overview: { items: [{ key: 'T-1', move: 'run it', holder: { external: 'ops' }, move_url: 'https://x.test/maintenance_tasks/ui/tasks/X' }] } as never }, 10))
  const [i] = itemsOf(row(p)).items
  expect([i!.moveUrl, i!.directUrl]).toEqual(['https://x.test/maintenance_tasks/ui/tasks/X', undefined])
})

test('a step someone else holds is not read for a choice: only an ask of the operator is', () => {
  const r = parseProgress({ ...base, overview: { items: [{ key: 'K', move: 'merge or close?', holder: { external: 'ops' } }] } as never }, 10, undefined, { askUrl: M1, decisions: true })
  expect(r.kind === 'set' && (r.note ?? '')).not.toContain('choice')
})

// Guards: an item that keeps its key and changes its ask keeping the old reply's link, and its new ask going unwarned.
test('an overview item that keeps its key but changes its ask is a new ask: it links the new reply and is warned about anew', () => {
  const one = (move: string) => ({ items: [{ key: 'CASE-7', move, holder: 'you' }] }) as never
  const a = set(parseProgress({ ...base, overview: one('approve the refund') }, 10, undefined, { askUrl: M1, decisions: true }))
  const b = set(parseProgress({ ...base, overview: one('Approve the refund') }, 20, a, { askUrl: M2, decisions: true }))   // case apart: the same ask
  expect(itemsOf(row(b)).items[0]!.moveUrl).toBe(M1)
  const c = parseProgress({ ...base, overview: one('keep the refund or claw it back?') }, 30, b, { askUrl: M2, decisions: true })
  expect(itemsOf(row(set(c))).items[0]!.moveUrl).toBe(M2)
  expect(c.kind === 'set' && c.note).toContain('reads as a choice')
})

test('a link inside a line is no choice: a "?" in a query string does not trip the warning', () => {
  expect(readsAsChoice('review https://x.test/p?a=1&b=2')).toBe(false)
  expect(readsAsChoice('review https://x.test/p?a=1 or close it')).toBe(true)
})

test('the next step of a turn of you is linked to the reply that said it, unless the session gave a next_url', () => {
  const p = set(parseProgress({ ...base, next: 'say which date', holder: 'you' as const }, 10, undefined, { askUrl: M1 }))
  expect(asked(p)).toEqual([['say which date', M1]])
  expect(itemsOf(row(p)).self?.moveUrl).toBe(M1)   // and the session's own item
  const q = set(parseProgress({ ...base, next: 'say which date', holder: 'you', next_url: 'https://x.test/form' }, 10, undefined, { askUrl: M1 }))
  expect(asked(q)).toEqual([['say which date', 'https://x.test/form']])
})

test('a new line that reads as a choice is warned about once, only where decisions are on', () => {
  for (const t of ['which one?', 'whether to merge now', 'merge or close', 'ship it (default: merge)']) expect(readsAsChoice(t)).toBe(true)
  for (const t of ['approve the refund', 'review the order form', 'sign it']) expect(readsAsChoice(t)).toBe(false)
  const on = { askUrl: M1, decisions: true }
  const r = parseProgress({ ...base, needs_you: ['merge or close?', 'sign it'] }, 10, undefined, on)
  expect(r.kind === 'set' && r.note).toContain('"merge or close?" reads as a choice: put a choice to the operator with the decision tool')
  const again = parseProgress({ ...base, needs_you: ['merge or close?', 'sign it'] }, 20, set(r), on)
  expect(again.kind === 'set' && (again.note ?? '')).not.toContain('choice')   // asked before: not said again
  const off = parseProgress({ ...base, needs_you: ['merge or close?'] }, 10, undefined, { askUrl: M1 })
  expect(off.kind === 'set' && (off.note ?? '')).not.toContain('choice')
  const item = parseProgress({ ...base, overview: { items: [{ key: 'K', move: 'which database?', holder: 'you' }] } as never }, 10, undefined, on)
  expect(item.kind === 'set' && item.note).toContain('reads as a choice')
  const mine = parseProgress({ ...base, overview: { items: [{ key: 'K', move: 'which database?', holder: 'me' }] } as never }, 10, undefined, on)
  expect(mine.kind === 'set' && (mine.note ?? '')).not.toContain('choice')
})

// Through the bridge, as a session calls it: the reply's own message is what the line is linked to.
import { afterEach, beforeEach, spyOn } from 'bun:test'
import { executeTool } from '../../app/bridge-dispatch.js'
import { gateway } from '../../infra/config.js'
import { registry, threadRegistry } from '../../sessions/registry.js'
import { setHydra } from './test-hydra.js'

const SID = 'ask-links-s', THREAD_ID = 'ask-links-thread'
let spies: { mockRestore(): void }[] = []
let n = 0
beforeEach(() => {
  process.stderr.write = (() => true) as any
  n = 0
  registry.set(SID, { sessionId: SID, tmuxName: 'prism', topic: '', threadId: THREAD_ID, threadUrl: `https://discord.com/channels/1/${THREAD_ID}`, createdAt: Date.now(), lastActive: Date.now(), listening: false, engine: 'claude', sessionType: 'thread_owner' } as any)
  spies = [
    spyOn(gateway, 'send').mockImplementation((async () => ({ id: `m${++n}` })) as any),
    spyOn(gateway, 'getMessageUrl').mockImplementation(((t: string, m: string) => `https://discord.com/channels/1/${t}/${m}`) as any),
    spyOn(gateway, 'fetchChannel').mockImplementation((async (id: string) => ({ id, isThread: true, parentId: 'ask-links-parent' })) as any),
    setHydra({ operators: ['u1'], channels: { 'ask-links-parent': {} } }),
  ]
})
afterEach(() => { registry.delete(SID); for (const s of spies) s.mockRestore() })

test('a reply that carries a needs_you line records the link of its first message; a progress-only update records none', async () => {
  const progress = { in_flight: 'a', next: 'b', needs_you: ['approve the refund'], holder: 'me' as const }
  const res = await executeTool('reply', { chat_id: THREAD_ID, text: 'x'.repeat(5000), progress }, SID)   // more than one chunk
  expect(res.isError).toBeUndefined()
  expect(n).toBeGreaterThan(1)
  expect(registry.get(SID)!.progress?.askUrls).toEqual({ [lineAskKey('approve the refund')]: `https://discord.com/channels/1/${THREAD_ID}/m1` })
  await executeTool('set_progress', { progress: { ...progress, needs_you: ['approve the refund', 'sign it'] } }, SID)
  expect(registry.get(SID)!.progress?.askUrls).toEqual({ [lineAskKey('approve the refund')]: `https://discord.com/channels/1/${THREAD_ID}/m1` })
})

// Guards: the web app, whose messages have no link, showing no reason beside a question, or an old one beside new words.
test('where a message has no link, a line records the reply that first asked it in these words', async () => {
  spies.push(spyOn(gateway, 'getMessageUrl').mockImplementation((() => '') as any))
  const progress = { in_flight: 'a', next: 'b', needs_you: ['Which venue?'], holder: 'me' as const }
  const ids = () => registry.get(SID)!.progress?.askIds
  await executeTool('reply', { chat_id: THREAD_ID, text: 'two fit', progress }, SID)
  await executeTool('reply', { chat_id: THREAD_ID, text: 'still waiting', progress }, SID)
  expect([ids(), registry.get(SID)!.progress?.askUrls]).toEqual([{ [lineAskKey('Which venue?')]: 'm1' }, undefined])
  await executeTool('set_progress', { progress: { ...progress, needs_you: ['Raise the cap?'] } }, SID)
  expect(ids()).toBeUndefined()
})

test('a reply into another session\'s thread records no link; one into a chat the session is bound to does', async () => {
  const progress = { in_flight: 'a', next: 'b', needs_you: ['approve the refund'], holder: 'me' as const }
  await executeTool('reply', { chat_id: 'someone-elses-thread', text: 'hello there', progress }, SID)
  expect(registry.get(SID)!.progress?.askUrls).toBeUndefined()
  threadRegistry.threads.set(THREAD_ID, { threadId: THREAD_ID, hears: ['bound-chat'], sessionHistory: [] } as never)
  try {
    await executeTool('reply', { chat_id: 'bound-chat', text: 'hello there', progress: { ...progress, needs_you: ['sign it'] } }, SID)
    expect(Object.keys(registry.get(SID)!.progress!.askUrls!)).toEqual([lineAskKey('sign it')])
  } finally { threadRegistry.threads.delete(THREAD_ID) }
})

// Guards: the session not being told that the message its ask links to must say the ask, read cold (the operator lands on it with nothing else).
import { UNIVERSAL_TOOLS } from '../../shared/tool-definitions.js'
test('the progress schema tells a session that the reply carrying a new ask states it cold, and what next_url now links', () => {
  for (const tool of ['reply', 'set_progress']) {
    const progress = (UNIVERSAL_TOOLS.find(t => t.name === tool)!.inputSchema as any).properties.progress.properties
    const text = (x: any) => JSON.stringify(x)
    expect(text(progress.needs_you)).toContain('read cold')
    expect(text(progress.needs_you)).toContain('set_progress')
    expect(text(progress.next)).toContain('read cold')
    expect(text(progress.next_url)).toContain('links to the reply that says it')
    expect(text(progress.overview.properties.items.items.properties.move)).toContain('read cold')
  }
})
