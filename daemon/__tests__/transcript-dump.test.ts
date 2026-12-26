import { afterEach, beforeEach, describe, test, expect } from 'bun:test'
import { readFileSync } from 'fs'
import { gateway } from '../../infra/config.js'
import { dumpTranscript, formatTranscript, PAGE_RETRY } from '../../infra/transcript-dump.js'

const entries = [
  { ts: '2026-07-08T20:00:00Z', author: 'me', content: '**Adversarial Review** — 3 rounds\nA critic will challenge.' },
  { ts: '2026-07-08T20:01:00Z', author: 'me', content: '[critic→owner]\nFinding 1: the design is wrong because…' },
  { ts: '2026-07-08T20:02:00Z', author: 'me', content: '_⚔️²▲₃ Critic posted (Round 2/3). Owner defending..._' },
  { ts: '2026-07-08T20:03:00Z', author: 'me', content: '[owner→critic]\nRebuttal: no, and here is the evidence…' },
]

describe('formatTranscript', () => {
  test('separates exchange from scaffolding, preserves both', () => {
    const out = formatTranscript('review', 't-1', entries, 5, { topic: 'liveness', outcome: 'complete' })
    expect(out).toContain('## The exchange')
    expect(out).toContain('Finding 1: the design is wrong')
    expect(out).toContain('Rebuttal: no, and here is the evidence')
    expect(out).toContain('## Scaffolding')
    expect(out).toContain('Critic posted (Round 2/3)')
    expect(out).toContain('> topic: liveness')
    expect(out).toContain('4/5 tracked messages captured (2 exchange, 2 scaffolding)')
  })
})

// A fake thread of `total` messages, read 100 at a time newest first, as Discord pages.
function fakeThread(total: number) {
  const all = Array.from({ length: total }, (_, i) => ({
    id: `m${String(i).padStart(4, '0')}`, authorId: 'bot', authorUsername: 'bot',
    content: `[critic→owner]\nmessage ${i}`, attachmentCount: 0, createdAt: new Date(Date.UTC(2026, 11, 1, 0, 0, i)),
  }))
  return {
    all,
    page(cursor?: string) {
      const end = cursor ? all.findIndex(m => m.id === cursor) : all.length
      const messages = all.slice(Math.max(0, end - 100), end).reverse()
      return messages.length < 100 || end - 100 <= 0 ? { messages } : { messages, next: messages.at(-1)!.id }
    },
  }
}

describe('dumpTranscript', () => {
  const saved = { page: gateway.fetchMessagePage, byId: gateway.fetchMessageById, exists: gateway.threadExists, isThread: gateway.isThreadId, retry: { ...PAGE_RETRY } }
  let calls: Array<string | undefined>
  beforeEach(() => {
    calls = []; PAGE_RETRY.firstDelayMs = 1; PAGE_RETRY.maxDelayMs = 4
    ;(gateway as any).isThreadId = () => true
    // By default a single-message read finds nothing: the platform says it is gone.
    ;(gateway as any).fetchMessageById = async () => null
  })
  afterEach(() => {
    ;(gateway as any).fetchMessagePage = saved.page
    ;(gateway as any).fetchMessageById = saved.byId
    ;(gateway as any).threadExists = saved.exists
    ;(gateway as any).isThreadId = saved.isThread
    Object.assign(PAGE_RETRY, saved.retry)
  })
  const serve = (read: (cursor?: string) => unknown) => {
    ;(gateway as any).fetchMessagePage = async (_t: string, cursor?: string) => { calls.push(cursor); return read(cursor) }
  }

  test('a run tracking 330 messages over four pages is captured whole', async () => {
    const thread = fakeThread(400)
    serve(c => thread.page(c))
    const tracked = thread.all.slice(70).map(m => m.id)
    const dump = await dumpTranscript('t-long', 'review', tracked)
    if (!('saved' in dump)) throw new Error(JSON.stringify(dump))
    expect(dump.alreadyGone).toEqual([])
    expect(calls).toHaveLength(4)
    const file = readFileSync(dump.saved, 'utf8')
    expect(file).toContain('330/330 tracked messages captured')
    expect(file).toContain('message 70\n')
    expect(file).toContain('message 399\n')
    expect(file).not.toContain('message 69\n')
  })

  test('stops reading once every tracked message is found', async () => {
    const thread = fakeThread(1000)
    serve(c => thread.page(c))
    const dump = await dumpTranscript('t-recent', 'review', thread.all.slice(850).map(m => m.id))
    expect('saved' in dump).toBe(true)
    expect(calls).toHaveLength(2)
  })

  test('tracked messages the thread no longer holds are named as deleted, and the rest saved', async () => {
    const thread = fakeThread(250)
    const gone = new Set(['m0100', 'm0249'])
    serve(c => { const p = thread.page(c); return { ...p, messages: p.messages.filter(m => !gone.has(m.id)) } })
    const dump = await dumpTranscript('t-gone', 'review', thread.all.slice(50).map(m => m.id))
    if (!('saved' in dump)) throw new Error(JSON.stringify(dump))
    expect(dump.alreadyGone.sort()).toEqual(['m0100', 'm0249'])
    const file = readFileSync(dump.saved, 'utf8')
    expect(file).toContain('198/200 tracked messages captured')
    expect(file).toContain('2 deleted before the run ended')
    expect(file).toContain('## Deleted before the run ended\n\n- `m0100`\n- `m0249`')
  })

  test('a page read that fails twice is tried again until it succeeds', async () => {
    const thread = fakeThread(150)
    let failures = 0
    ;(gateway as any).threadExists = async () => true
    serve(c => { if (c && failures < 2) { failures++; throw new Error('rate limited') } return thread.page(c) })
    const dump = await dumpTranscript('t-flaky', 'review', thread.all.map(m => m.id))
    if (!('saved' in dump)) throw new Error(JSON.stringify(dump))
    expect(dump.alreadyGone).toEqual([])
    expect(calls).toHaveLength(4)
  })

  test('a cursor that comes back again ends the reading instead of looping', async () => {
    serve(() => ({ messages: [], next: 'same' }))
    const dump = await dumpTranscript('t-loop', 'review', ['a', 'b'])
    if (!('saved' in dump)) throw new Error(JSON.stringify(dump))
    expect(dump.alreadyGone).toEqual(['a', 'b'])
    expect(calls).toEqual([undefined, 'same'])
  })

  test('a thread the platform says is gone stops the save: nothing to keep or strike', async () => {
    ;(gateway as any).threadExists = async () => false
    serve(() => { throw new Error('unknown channel') })
    const dump = await dumpTranscript('t-deleted', 'review', ['a'])
    expect(dump).toEqual({ threadGone: true })
    expect(calls).toHaveLength(1)
  })

  test('reads failing past the slow mark are reported once, and the save still completes', async () => {
    const thread = fakeThread(50)
    PAGE_RETRY.slowAfterMs = 10
    let failures = 0
    ;(gateway as any).threadExists = async () => true
    serve(c => { if (failures < 8) { failures++; throw new Error(`rate limited ${failures}`) } return thread.page(c) })
    const told: string[] = []
    const dump = await dumpTranscript('t-slow', 'review', thread.all.map(m => m.id), {}, undefined, { onSlow: r => told.push(r) })
    expect('saved' in dump).toBe(true)
    expect(told).toHaveLength(1)
    expect(told[0]).toMatch(/^rate limited \d/)
  })
})

describe('dumpTranscript: tracked messages the pages leave out', () => {
  const saved = { page: gateway.fetchMessagePage, byId: gateway.fetchMessageById, exists: gateway.threadExists, isThread: gateway.isThreadId }
  afterEach(() => {
    ;(gateway as any).fetchMessagePage = saved.page
    ;(gateway as any).fetchMessageById = saved.byId
    ;(gateway as any).threadExists = saved.exists
    ;(gateway as any).isThreadId = saved.isThread
  })

  test('each is read on its own: found is saved and kept, not found is gone, an error leaves it unread', async () => {
    const thread = fakeThread(10)
    const left = new Set(['m0003', 'm0005', 'm0007'])
    ;(gateway as any).fetchMessagePage = async () => ({ messages: thread.page().messages.filter(m => !left.has(m.id)) })
    ;(gateway as any).fetchMessageById = async (_t: string, id: string) => {
      if (id === 'm0003') return thread.all[3]
      if (id === 'm0005') return null
      throw new Error('timed out')
    }
    const dump = await dumpTranscript('t-hidden', 'review', thread.all.map(m => m.id))
    if (!('saved' in dump)) throw new Error(JSON.stringify(dump))
    expect(dump.kept).toHaveLength(8)
    expect(dump.kept).toContain('m0003')
    expect(dump.alreadyGone).toEqual(['m0005'])
    expect(dump.unread).toEqual(['m0007'])
    const file = readFileSync(dump.saved, 'utf8')
    expect(file).toContain('message 3\n')
    expect(file).not.toContain('message 7\n')
    expect(file).toContain('## Could not be read (left in the thread)\n\n- `m0007`')
  })

  test('the read is bounded by the run start it is given', async () => {
    const thread = fakeThread(10)
    const sinces: Array<Date | undefined> = []
    ;(gateway as any).fetchMessagePage = async (_t: string, _c?: string, since?: Date) => { sinces.push(since); return thread.page() }
    const since = new Date(Date.UTC(2026, 11, 1))
    await dumpTranscript('t-since', 'review', thread.all.map(m => m.id), {}, undefined, { since })
    expect(sinces).toEqual([since])
  })

  test('in a plain channel a failed read is retried, not taken for a deleted thread', async () => {
    const thread = fakeThread(10)
    let failures = 0
    ;(gateway as any).isThreadId = () => false
    ;(gateway as any).threadExists = async () => false
    ;(gateway as any).fetchMessagePage = async () => { if (failures++ < 2) throw new Error('blip'); return thread.page() }
    const saved = PAGE_RETRY.firstDelayMs
    PAGE_RETRY.firstDelayMs = 1
    try {
      const dump = await dumpTranscript('c-plain', 'review', thread.all.map(m => m.id))
      expect('saved' in dump).toBe(true)
      expect(failures).toBe(3)
    } finally {
      PAGE_RETRY.firstDelayMs = saved
    }
  })
})
