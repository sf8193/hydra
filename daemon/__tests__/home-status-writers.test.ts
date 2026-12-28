import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { executeTool } from '../../app/bridge-dispatch.js'
import * as access from '../../sessions/access.js'
import { gateway } from '../../infra/config.js'
import { registry } from '../../sessions/registry.js'
import { setHydra } from './test-hydra.js'

const SID = 'hsw-owner'
let spies: { mockRestore(): void }[] = []

beforeEach(() => {
  process.stderr.write = (() => true) as any
  registry.set(SID, {
    sessionId: SID, tmuxName: SID, topic: '', threadId: 'hsw-thread',
    createdAt: Date.now(), lastActive: Date.now(), listening: false,
    engine: 'claude', sessionType: 'thread_owner',
  } as any)
  spies = [
    spyOn(gateway, 'send').mockImplementation((async () => ({ id: 'm1' })) as any),
    spyOn(gateway, 'edit').mockImplementation((async (_chatId: string, id: string) => id) as any),
    spyOn(gateway, 'fetchChannel').mockImplementation((async (id: string) => ({ id, isThread: true, parentId: 'hsw-parent' })) as any),
    setHydra({ operators: ['u1'], channels: { 'hsw-parent': {} } }),
  ]
})

afterEach(() => {
  registry.delete(SID)
  for (const s of spies) s.mockRestore()
})

describe('latest-reply writers', () => {
  test('a reply into the session’s own thread is its latest reply and stores its gist', async () => {
    const res = await executeTool('reply', { chat_id: 'hsw-thread', text: '**Done** — see [PR #1452](https://example.com)' }, SID)
    expect(res.isError).toBeUndefined()
    expect(registry.get(SID)!.lastReplyAt).toBeGreaterThan(0)
    expect(registry.get(SID)!.lastReplyGist).toBe('Done — see PR #1452')
  })

  test('a reply into another thread does not', async () => {
    const res = await executeTool('reply', { chat_id: 'hsw-elsewhere', text: 'fyi' }, SID)
    expect(res.isError).toBeUndefined()
    expect(registry.get(SID)!.lastReplyId).toBe('m1')
    expect(registry.get(SID)!.lastReplyAt).toBeUndefined()
    expect(registry.get(SID)!.lastReplyGist).toBeUndefined()
  })

  // Guards: editing the latest reply in place leaving a stale gist or bumping lastReplyAt.
  test('editing the latest reply in the session thread updates lastReplyGist without moving lastReplyAt', async () => {
    await executeTool('reply', { chat_id: 'hsw-thread', text: 'Working...' }, SID)
    const at = registry.get(SID)!.lastReplyAt!
    const res = await executeTool('edit_message', { chat_id: 'hsw-thread', message_id: 'm1', text: 'Done!' }, SID)
    expect(res.isError).toBeUndefined()
    expect(registry.get(SID)!.lastReplyGist).toBe('Done!')
    expect(registry.get(SID)!.lastReplyAt).toBe(at)
    await executeTool('edit_message', { chat_id: 'hsw-thread', message_id: 'm-older', text: 'Old edit' }, SID)
    expect(registry.get(SID)!.lastReplyGist).toBe('Done!')
    await executeTool('edit_message', { chat_id: 'hsw-thread', message_id: 'm1', text: '   ' }, SID)
    expect(registry.get(SID)!.lastReplyGist).toBeUndefined()
  })
})
