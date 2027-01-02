// A chat's history shows no gap where a post was. Hydra replaces its own posts and lets a session delete its own, so an operator's "yes" could be
// read back against an older question. Here the real deletes run over a fake chat, and a quote of that "yes" must say that a post is gone.
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import { gateway } from '../../infra/config.js'
import { bindRouter } from '../../app/router.js'
import { executeTool } from '../../app/bridge-dispatch.js'
import { _latestSettled, _resetLatestStatusForTesting, pollClosingStatus } from '../../app/latest-status.js'
import { noteDeps } from '../../app/rolling-notes.js'
import { operatorQuoteMeta } from '../../app/operator-quote.js'
import { deletedBetween, noteDeletedPost } from '../../sessions/deleted-posts.js'
import { registry, ThreadRegistry, threadRegistry, type SessionInfo } from '../../sessions/registry.js'
import { _setHydraConfigForTesting, currentHydraConfig } from '../../infra/hydra-config.js'

const T = 'dp-thread', OP = '1', GONE = 'a post made before the operator wrote is deleted'
type Post = { id: string; authorId: string; content: string }
let chat: Post[] = [], next = 10, closing = '', ends = 0
const say = (content: string, authorId = 'bot') => { const id = String(next); next += 10; chat.push({ id, authorId, content }); return id }
const fetched = (p: Post) => ({ ...p, byHand: true, authorUsername: p.authorId, attachmentCount: 0, createdAt: new Date(Number(p.id) * 1000) })
const sender = { sessionId: 'dp', tmuxName: 'dp', threadId: T, engine: 'claude', sessionType: 'thread_owner', createdAt: 0, adapter: {
  turnEndedAt: () => ++ends, closingTurn: () => ({ id: closing, at: new Date(5000).toISOString(), text: closing }),
} } as unknown as SessionInfo
/** A turn of the session ends with these words: hydra posts them, and deletes the status before. */
const status = async (words: string) => { closing = words; pollClosingStatus(0); await _latestSettled() }
const quote = async (id: string) => {
  const m = await operatorQuoteMeta(`approved: https://x.test/${id}`, sender, { sessionId: 'dp-to', engine: 'claude' } as SessionInfo)
  return [m.operator_quote, m.operator_quote_context, m.operator_quote_context_missing] as (string | undefined)[]
}
const spies: { mockRestore(): void }[] = []
const realHow = gateway.closingStatus

beforeAll(() => {
  let onDelete: (id: string, thread: string) => void = () => {}
  spies.push(
    spyOn(gateway, 'onThreadDelete').mockImplementation(() => {}), spyOn(gateway, 'onMessage').mockImplementation(() => {}),
    spyOn(gateway, 'onMessageDelete').mockImplementation(fn => { onDelete = fn }),
    ...(gateway.onReaction ? [spyOn(gateway, 'onReaction').mockImplementation(() => {})] : []),
    spyOn(gateway, 'send').mockImplementation(async (_t, text) => ({ id: say(text.split('\n').at(-1)!), channelId: T })),
    spyOn(gateway, 'delete').mockImplementation(async (thread, id) => { chat = chat.filter(p => p.id !== id); onDelete(id, thread) }),
    spyOn(gateway, 'readLinkedMessage').mockImplementation(async url => { const p = chat.find(x => url.endsWith(`/${x.id}`)); return p && fetched(p) }),
    spyOn(gateway, 'fetchMessagesBefore').mockImplementation(async (_t, id) => ({ messages: chat.filter(p => Number(p.id) < Number(id)).map(fetched), older: false })),
  )
  bindRouter()
})
afterAll(() => { for (const s of spies) s.mockRestore(); (gateway as any).closingStatus = realHow; _setHydraConfigForTesting(undefined) })
afterEach(() => { registry.delete('dp'); threadRegistry.delete(T); _resetLatestStatusForTesting() })

const start = () => {
  chat = []; next = 10
  registry.set('dp', sender)
  threadRegistry.set(T, { threadId: T, parentChannelId: 'mine', sessionHistory: [] } as never)
  ;(gateway as any).closingStatus = 'repost'
  _setHydraConfigForTesting({ ...currentHydraConfig(), latestStatus: true, operator: 'op', people: { op: { id: 'op', name: 'op', roles: [], addresses: [`discord:${OP}`] } },
    channels: { 'discord:mine': { access: { allow: ['op'], mention: false } } } } as never)
}

describe('a quote whose question was deleted says so', () => {
  test('question, status post, "yes", status replaced, link sent', async () => {
    start(); say('May I merge 12?'); await status('CI is red, so may I rebase it?')
    const yes = say('yes', OP)
    expect(await quote(yes)).toEqual(['yes', 'May I merge 12?\n\nCI is red, so may I rebase it?', undefined])
    await status('Rebased.')
    expect(chat.map(p => p.content)).toEqual(['May I merge 12?', 'yes', 'Rebased.'])
    expect(await quote(yes)).toEqual(['yes', 'May I merge 12?', GONE])
  })
  test('a post made after the operator wrote, or before their message before, marks nothing when it goes', async () => {
    start(); await status('Old status.'); say('go on', OP); say('May I rebase?')
    const yes = say('yes', OP)
    await status('Rebased.'); await status('All green.')
    expect(await quote(yes)).toEqual(['yes', 'May I rebase?', undefined])
  })
  test('the delete_message tool and a rolling note that moves are noted too', async () => {
    for (const remove of [
      (id: string) => executeTool('delete_message', { chat_id: T, message_id: id }, 'dp'),
      (id: string) => noteDeps.remove(T, id),
    ]) {
      start(); say('May I merge 12?'); const second = say('May I rebase it?'); const yes = say('yes', OP)
      await remove(second)
      expect(await quote(yes)).toEqual(['yes', 'May I merge 12?', GONE])
    }
  })
  test('what is noted outlives a restart, once for each post, the newest 100; older than all of those, it may have been', () => {
    start()
    for (const id of ['30', '30', 'web-id']) noteDeletedPost(T, id)
    const reread = new ThreadRegistry(); reread.boot(registry)
    expect(reread.get(T)!.deletedPosts).toEqual(['30'])
    expect(deletedBetween(T, undefined, '20')).toBe(false)
    for (let i = 140; i > 40; i--) noteDeletedPost(T, String(i))
    expect(threadRegistry.get(T)!.deletedPosts).toHaveLength(100)
    expect(threadRegistry.get(T)!.deletedPosts![0]).toBe('41')
    expect([deletedBetween(T, '10', '35'), deletedBetween(T, '140', '150'), deletedBetween(T, '139', '150')]).toEqual([true, false, true])
  })
})
