import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { executeTool } from '../../app/bridge-dispatch.js'
import { bindRouter } from '../../app/router.js'
import { gateway } from '../../infra/config.js'
import { WebGateway } from '../../gateways/web.js'
import { SlackGateway } from '../../gateways/slack.js'
import { handleSlackMessageDeleted } from '../../gateways/slack-delete.js'
import { DiscordGateway } from '../../gateways/discord.js'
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
  registry.setThread('hsw-thread', SID)
  spies = [
    spyOn(gateway, 'send').mockImplementation((async () => ({ id: 'm1' })) as any),
    spyOn(gateway, 'edit').mockImplementation((async (_chatId: string, id: string) => id) as any),
    spyOn(gateway, 'fetchChannel').mockImplementation((async (id: string) => ({ id, isThread: true, parentId: 'hsw-parent' })) as any),
    setHydra({ operators: ['u1'], channels: { 'hsw-parent': {} } }),
  ]
})

afterEach(() => {
  registry.delete(SID)
  registry.deleteThread('hsw-thread')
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

  // Guards: editing the head chunk missing lastReplyId, a tail edit overwriting the head gist, or a cross-post detaching own-thread edits.
  test('editing the latest own-thread reply head updates lastReplyGist across multi-chunk and cross-thread replies without moving lastReplyAt', async () => {
    let n = 0
    spies[0]!.mockRestore()
    spies[0] = spyOn(gateway, 'send').mockImplementation((async () => ({ id: `m${++n}` })) as any)
    await executeTool('reply', { chat_id: 'hsw-thread', text: 'First line\n\n' + 'x'.repeat(2500) }, SID)
    const at = registry.get(SID)!.lastReplyAt!
    const tail = registry.get(SID)!.lastReplyId!
    expect(registry.get(SID)!.lastReplyHeadId).toBe('m1')
    expect(tail).not.toBe('m1')
    expect(registry.get(SID)!.lastReplyGist).toBe('First line')
    // Cross-post advances lastReplyId but leaves the own-thread head intact.
    await executeTool('reply', { chat_id: 'hsw-elsewhere', text: 'fyi' }, SID)
    const cross = registry.get(SID)!.lastReplyId!
    expect(cross).not.toBe(tail)
    expect(registry.get(SID)!.lastReplyHeadId).toBe('m1')
    // Editing the tail chunk does nothing; editing the head chunk updates the gist without moving lastReplyAt.
    await executeTool('edit_message', { chat_id: 'hsw-thread', message_id: tail, text: 'Tail edit' }, SID)
    expect(registry.get(SID)!.lastReplyGist).toBe('First line')
    const res = await executeTool('edit_message', { chat_id: 'hsw-thread', message_id: 'm1', text: 'Done!' }, SID)
    expect(res.isError).toBeUndefined()
    expect(registry.get(SID)!.lastReplyGist).toBe('Done!')
    expect(registry.get(SID)!.lastReplyAt).toBe(at)
    // Main editing the thread owner's head reply still updates the owner's gist.
    await executeTool('edit_message', { chat_id: 'hsw-thread', message_id: 'm1', text: 'Edited by main' }, 'main')
    expect(registry.get(SID)!.lastReplyGist).toBe('Edited by main')
    await executeTool('edit_message', { chat_id: 'hsw-thread', message_id: 'm1', text: '   ' }, SID)
    expect(registry.get(SID)!.lastReplyGist).toBeUndefined()
  })

  // Guards: delete_message not clearing ReplyMarks/lastReplyId via bindRouter's onMessageDelete handler.
  test('delete_message through bindRouter onMessageDelete clears ReplyMarks and lastReplyId', async () => {
    let onDelete: ((id: string, tid: string) => void) | undefined
    const routerSpies = [
      spyOn(gateway, 'onThreadDelete').mockImplementation(() => {}),
      spyOn(gateway, 'onMessageDelete').mockImplementation(fn => { onDelete = fn }),
      spyOn(gateway, 'onMessage').mockImplementation(() => {}),
      ...(gateway.onReaction ? [spyOn(gateway, 'onReaction').mockImplementation(() => {})] : []),
      spyOn(gateway, 'delete').mockImplementation(async (chatId: string, msgId: string) => { onDelete?.(msgId, chatId) }),
    ]
    try {
      bindRouter()
      await executeTool('reply', { chat_id: 'hsw-thread', text: 'To delete' }, SID)
      expect(registry.get(SID)!.lastReplyGist).toBe('To delete')
      const res = await executeTool('delete_message', { chat_id: 'hsw-thread', message_id: 'm1' }, SID)
      expect(res.isError).toBeUndefined()
      expect(registry.get(SID)!.lastReplyId).toBeUndefined()
      expect(registry.get(SID)!.lastReplyHeadId).toBeUndefined()
      expect(registry.get(SID)!.lastReplyAt).toBeUndefined()
      expect(registry.get(SID)!.lastReplyGist).toBeUndefined()
    } finally { for (const s of routerSpies) s.mockRestore() }
  })

  // Guards: Web/Slack/Discord delete() or handleSlackMessageDeleted emitting wrong or missing thread ids.
  test('Web, Slack, and Discord delete paths emit non-null thread ids matching the onMessageDelete contract', async () => {
    const seen: Array<[string, string]> = []
    const web = new WebGateway('/tmp/hsw-unused-hb')
    web.onMessageDelete((id, tid) => seen.push([id, tid]))
    await web.delete('web-thread-1', 'wm1')
    const slack = new SlackGateway('xapp-test')
    ;(slack as any).app = { client: { chat: { delete: async () => ({}) } } }
    slack.onMessageDelete((id, tid) => seen.push([id, tid]))
    await slack.delete('C0ABC:123.456', '123.789')
    // Bare non-DM Slack channel delete waits for message_deleted instead of emitting bare channel id.
    await slack.delete('C0ABC', '123.456')
    await slack.delete('D0ABC', '123.111')
    const deletedThreads: Array<[string, { speculative?: boolean } | undefined]> = []
    const onThread = (tid: string, opts?: { speculative?: boolean }) => { deletedThreads.push([tid, opts]) }
    expect(handleSlackMessageDeleted({ subtype: 'message_deleted', channel: 'C0ABC', deleted_ts: '123.789', previous_message: { thread_ts: '123.456' } }, (id, tid) => seen.push([id, tid]), onThread)).toBe(true)
    expect(handleSlackMessageDeleted({ subtype: 'message_deleted', channel: 'C0ABC', deleted_ts: '123.456', previous_message: { thread_ts: '123.456' } }, (id, tid) => seen.push([id, tid]), onThread)).toBe(true)
    expect(handleSlackMessageDeleted({ subtype: 'message_deleted', channel: 'C0ABC', deleted_ts: '123.999' }, (id, tid) => seen.push([id, tid]), onThread)).toBe(true)
    expect(handleSlackMessageDeleted({ subtype: 'message_deleted', channel: 'D0ABC', deleted_ts: '123.222' }, (id, tid) => seen.push([id, tid]), onThread)).toBe(true)
    expect(handleSlackMessageDeleted({ channel: 'C0ABC', ts: '1' }, (id, tid) => seen.push([id, tid]), onThread)).toBe(false)
    // Exercise Discord delete() on an in-thread message (hasThread=false, channel.isThread()=true) and an anchor message.
    const discord = new DiscordGateway()
    discord.onMessageDelete((id, tid) => seen.push([id, tid]))
    ;(discord as any).fetchMessage = async () => ({ hasThread: false, channelId: 'd-thread-1', channel: { isThread: () => true }, delete: async () => {} })
    await discord.delete('d-thread-1', 'dm1')
    ;(discord as any).fetchMessage = async () => ({ hasThread: true, thread: { id: 'd-thread-2' }, channelId: 'd-parent', channel: { isThread: () => false }, delete: async () => {} })
    await discord.delete('d-parent', 'da1')
    expect(seen).toEqual([
      ['wm1', 'web-thread-1'],
      ['123.789', 'C0ABC:123.456'],
      ['123.111', 'D0ABC'],
      ['123.789', 'C0ABC:123.456'],
      ['123.222', 'D0ABC'],
      ['dm1', 'd-thread-1'],
      ['da1', 'd-thread-2'],
    ])
    expect(deletedThreads).toEqual([
      ['C0ABC:123.456', undefined],
      ['C0ABC:123.999', { speculative: true }],
      ['D0ABC:123.222', { speculative: true }],
    ])
  })
})
