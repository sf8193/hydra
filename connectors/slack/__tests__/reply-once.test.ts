import { describe, test, expect } from 'bun:test'
import { findKeyed, checkKey, idemMetadata } from '../reply-once.js'
import { recordPostedReply, postedReply, listIdempotencyEntries, clearIdempotency, REPLY_IDEMPOTENCY_TTL_MS } from '../../../infra/idempotency.js'
import type { SlackApi, Page } from '../catchup.js'

const api = (pages: Page[]): SlackApi & { calls: unknown[] } => {
  const calls: unknown[] = []
  return { calls, history: async () => ({ messages: [] }), replies: async a => { calls.push(a); return pages[calls.length - 1] ?? { messages: [] } } }
}

describe('finding a keyed post in its thread', () => {
  test('reads the thread as the bot, page by page, until the key is found', async () => {
    const a = api([
      { messages: [{ ts: '1.000001' }, { ts: '2.000001', metadata: idemMetadata('other') }], next: 'c2' },
      { messages: [{ ts: '3.000001', metadata: idemMetadata('ticket-1:v1') }], next: 'c3' },
    ])
    expect(await findKeyed(a, 'C1', '1.000001', 'ticket-1:v1')).toBe('3.000001')
    expect(a.calls).toEqual([
      { channel: 'C1', ts: '1.000001', oldest: '1.000001', inclusive: true, botOnly: true },
      { channel: 'C1', ts: '1.000001', oldest: '1.000001', inclusive: true, botOnly: true, cursor: 'c2' },
    ])
  })

  test('a key only in some other event type, or nowhere, is not found', async () => {
    expect(await findKeyed(api([{ messages: [{ ts: '2.000001', metadata: { event_type: 'other', event_payload: { key: 'k' } } }] }]), 'C1', '1.000001', 'k')).toBeUndefined()
  })

  test('a thread longer than the pages it reads is refused, not taken as "not there"', async () => {
    const a = api(Array(6).fill({ messages: [{ ts: '2.000001' }], next: 'more' }))
    await expect(findKeyed(a, 'C1', '1.000001', 'k')).rejects.toThrow('the thread is longer than the 1000 messages hydra reads for a key')
    expect(a.calls).toHaveLength(5)
  })
})

describe('the key itself', () => {
  test('one line, trimmed, at most 200 characters', () => {
    expect(checkKey('ticket-113:v2')).toBe('ticket-113:v2')
    for (const bad of ['', ' k', 'k ', 'a\nb', 'x'.repeat(201), 7]) expect(() => checkKey(bad)).toThrow('nothing was posted: idempotency_key must be one line')
  })

  test('a posted reply is remembered for 30 days', () => {
    recordPostedReply('slack-post:C1:1.000001:k', 's', { channel: 'C1', threadTs: '1.000001', ts: '2.000001' })
    expect(postedReply('slack-post:C1:1.000001:k')).toEqual({ posted: { channel: 'C1', threadTs: '1.000001', ts: '2.000001' }, partial: false })
    const e = listIdempotencyEntries().find(x => x.key === 'slack-post:C1:1.000001:k')!
    expect(e.expiresAt - e.createdAt).toBe(REPLY_IDEMPOTENCY_TTL_MS)
    expect(REPLY_IDEMPOTENCY_TTL_MS).toBe(30 * 86_400_000)
    clearIdempotency(e.key)
  })
})
