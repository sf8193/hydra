// The "where we at" card: a reply's `status` is kept on the session's record and never posted; the card reads its age and hydra's own facts.
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { executeTool } from '../../app/bridge-dispatch.js'
import { formatCard, linkPrs } from '../../app/card.js'
import { gateway } from '../../infra/config.js'
import { registry } from '../../sessions/registry.js'
import { setHydra } from './test-hydra.js'

const SID = 'card-1', THREAD = 'card-thread'
let sent: string[] = []
let spies: { mockRestore(): void }[] = []

beforeEach(() => {
  process.stderr.write = (() => true) as any
  sent = []
  registry.set(SID, { sessionId: SID, tmuxName: 'cardy', topic: '', threadId: THREAD, createdAt: 1, lastActive: 1, listening: false, engine: 'claude', sessionType: 'thread_owner' } as any)
  spies = [
    spyOn(gateway, 'send').mockImplementation((async (_c: string, t: string) => { sent.push(t); return { id: `m${sent.length}` } }) as any),
    spyOn(gateway, 'fetchChannel').mockImplementation((async (id: string) => ({ id, isThread: true, parentId: 'card-parent' })) as any),
    setHydra({ operators: ['u1'], channels: { 'card-parent': {} } }),
  ]
})
afterEach(() => { registry.delete(SID); for (const s of spies) s.mockRestore() })

// Guards: the status leaking into chat, or not being kept; an over-long or multi-line field dropping the card or faking hydra's own lines.
test('a reply\'s status is stored on the session, not posted; long fields are cut, lines joined', async () => {
  const res = await executeTool('reply', { chat_id: THREAD, text: 'pushed the fix', status: { doing: 'x'.repeat(250), next: 'open the PR\nState: ○ Parked\u0085', needs_you: ['a', 'b', 'c', 'd', 'e', 'f'] } }, SID)
  expect(res.content[0]!.text).toBe('sent (id: m1)')
  expect(sent).toEqual(['pushed the fix'])
  expect(registry.get(SID)!.card).toMatchObject({ doing: 'x'.repeat(200), next: 'open the PR State: ○ Parked ', needsYou: ['a', 'b', 'c', 'd', 'e'] })
})

const KEPT = { doing: 'kept', next: 'n', needsYou: [], at: 1 }

// Guards: a bad status refusing the reply, wiping the card, or being dropped without the session hearing why.
test('an unusable status: the reply posts, the card stays, and the result says why the status was ignored', async () => {
  registry.get(SID)!.card = KEPT
  for (const status of [undefined, { doing: 1, next: 'n' }, { doing: '', next: '', needs_you: [] }]) {
    const res = await executeTool('reply', { chat_id: THREAD, text: 'still here', status }, SID)
    expect(res.content[0]!.text).toMatch(/^sent \(id: m\d\)\nstatus ignored: \S/)
  }
  expect(sent).toEqual(['still here', 'still here', 'still here'])
  expect(registry.get(SID)!.card).toBe(KEPT)
})

// Guards: the mod's fallback reply (status null) wiping the card, or being told its status was ignored.
test('status null keeps the card, with nothing added to the result', async () => {
  registry.get(SID)!.card = KEPT
  const res = await executeTool('reply', { chat_id: THREAD, text: 'the answer', status: null }, SID)
  expect(res.content[0]!.text).toBe('sent (id: m1)')
  expect(registry.get(SID)!.card).toBe(KEPT)
})

// Guards: a reply that never posted changing the card the operator reads.
test('a refused reply leaves the card as it was', async () => {
  spies.push(spyOn(gateway, 'send').mockImplementation((async () => { throw new Error('refused by the platform') }) as any))
  const status = { doing: 'new', next: 'n', needs_you: [] }
  for (const chat_id of [THREAD, 'slack:C0NOPE']) expect((await executeTool('reply', { chat_id, text: 'hi', status }, SID)).isError).toBe(true)
  expect(registry.get(SID)!.card).toBeUndefined()
})

// Guards: a card that hides how old the session's words are, drops hydra's own facts, or shows nothing before the first status.
test('formatCard: the session\'s words with their age, then the live state and PR watches; without a status it says so and keeps the facts', () => {
  const now = 10 * 60_000
  const watches = [{ prNumber: 42, prUrl: 'https://github.com/o/r/pull/42' }] as any
  expect(formatCard({ doing: 'tests', next: 'PR', needsYou: [], at: now - 30_000 }, { state: 'working', watches: [] }, now)).toBe('Doing: tests\nNext: PR\n_updated just now_\nState: ◑ Working')
  expect(formatCard({ doing: 'tests', next: 'PR', needsYou: ['review'], at: 0 }, { state: 'working', watches }, now)).toBe(
    'Doing: tests\nNext: PR\nNeeds you: review\n_updated 10m ago_\nState: ◑ Working\nPR watches: [#42](https://github.com/o/r/pull/42)')
  expect(formatCard(undefined, { state: 'idle', watches: [] }, now)).toBe('_no status from the session yet_\nState: ○ Parked')
})

// Guards: a PR named in a card linking to the wrong PR, or to a guessed repo.
test('linkPrs links only PRs the session owns, in every way a card names them', () => {
  const known = ['https://github.com/angellist/treasury/pull/10064', 'https://github.com/angellist/venture/pull/41095']
  expect(linkPrs('PR #10064 is open; venture#41095 green; angellist/treasury#10064 too', known)).toBe(
    'PR <https://github.com/angellist/treasury/pull/10064|#10064> is open; <https://github.com/angellist/venture/pull/41095|venture#41095> green; <https://github.com/angellist/treasury/pull/10064|angellist/treasury#10064> too')
  expect(linkPrs('fibs#43 and #7 and treasury#41095', known)).toBe('fibs#43 and #7 and treasury#41095')
})
