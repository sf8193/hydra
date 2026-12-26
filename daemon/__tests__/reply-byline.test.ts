import * as discord from 'discord.js'
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { executeTool } from '../../app/bridge-dispatch.js'
import { bylineLine } from '../../infra/quiet-send.js'
import { gateway } from '../../infra/config.js'
import { maxChunkLimit } from '../../sessions/access.js'
import { registry } from '../../sessions/registry.js'
import { DiscordGateway } from '../../gateways/discord.js'
import { SlackGateway } from '../../gateways/slack.js'
import type { SendOptions } from '../../gateways/gateway.js'
import { setHydra } from './test-hydra.js'
import { registerPreviewConfig } from '../../shared/link-previews.js'

// The bot posts for every session: a reply into a thread that is not the author's own names the author, in the same message.

const DOCS = 'byl-docs', OPS = 'byl-ops', GUEST = 'byl-guest'
const BYLINE = (name: string) => new RegExp(`^✍️ by \\S+ \\[${name}\\]\\(<https://discord\\.com/channels/1/[\\w-]+>\\)$`)
let sends: { chat: string; text: string; opts?: SendOptions }[] = []
let edits: { chat: string; id: string; text: string; opts?: { byline?: string } }[] = []
let sendImpl: (chat: string, text: string, opts?: SendOptions) => Promise<void> = async () => {}
let spies: { mockRestore(): void }[] = []

const record = (sessionId: string, tmuxName: string, threadId: string, sessionType = 'thread_owner') => registry.set(sessionId, {
  sessionId, tmuxName, topic: '', threadId, threadUrl: `https://discord.com/channels/1/${threadId}`,
  createdAt: Date.now(), lastActive: Date.now(), listening: false, engine: 'claude', sessionType,
} as any)

beforeEach(() => {
  process.stderr.write = (() => true) as any
  sends = []
  edits = []
  sendImpl = async () => {}
  record(DOCS, 'docs-desk', 'byl-own')
  record(OPS, 'ops-desk', 'byl-ops-own')
  record(GUEST, 'reviewer', 'byl-host', 'thread_guest')
  spies = [
    spyOn(gateway, 'send').mockImplementation((async (chat: string, text: string, opts?: SendOptions) => {
      await sendImpl(chat, text, opts)
      sends.push({ chat, text, opts })
      return { id: `m${sends.length}` }
    }) as any),
    spyOn(gateway, 'edit').mockImplementation((async (chat: string, id: string, text: string, opts?: { byline?: string }) => {
      edits.push({ chat, id, text, opts })
      return id
    }) as any),
    spyOn(gateway, 'fetchChannel').mockImplementation((async (id: string) => ({ id, isThread: true, parentId: 'byl-parent' })) as any),
    setHydra({ operators: ['u1'], channels: { 'byl-parent': {} } }),
  ]
})

afterEach(() => {
  registerPreviewConfig(() => undefined)
  for (const id of [DOCS, OPS, GUEST]) registry.delete(id)
  for (const s of spies) s.mockRestore()
})

describe('reply byline', () => {
  test('a reply into another thread is one message: the reply, with a byline naming its author, linked to its thread', async () => {
    const res = await executeTool('reply', { chat_id: 'byl-home', text: 'the folder is here', progress: null }, DOCS)
    expect(res.isError).toBeUndefined()
    expect(sends).toHaveLength(1)
    expect(sends[0]!.text).toBe('the folder is here')
    expect(sends[0]!.opts!.byline).toMatch(BYLINE('docs-desk'))
    expect(sends[0]!.opts!.byline).toContain('byl-own')
    expect(res.content[0]!.text).toBe('sent (id: m1)')
  })

  test('a reply into its own thread has no byline', async () => {
    await executeTool('reply', { chat_id: 'byl-own', text: 'done' }, DOCS)
    expect(sends).toEqual([{ chat: 'byl-own', text: 'done', opts: {} }])
  })

  test('main posts as the bot, with no byline', async () => {
    await executeTool('reply', { chat_id: 'byl-home', text: 'hi' }, 'main')
    expect(sends.map(s => s.opts?.byline)).toEqual([undefined])
  })

  test('a guest, whose record holds its host\'s thread, names itself there', async () => {
    await executeTool('reply', { chat_id: 'byl-host', text: 'my review' }, GUEST)
    expect(sends).toHaveLength(1)
    expect(sends[0]!.opts!.byline).toMatch(BYLINE('reviewer'))
  })

  test('a reply_to answer carries its byline in the same message that answers', async () => {
    await executeTool('reply', { chat_id: 'byl-home', text: 'answering', reply_to: 'q1' }, DOCS)
    expect(sends).toHaveLength(1)
    expect(sends[0]!.opts).toMatchObject({ replyTo: 'q1' })
    expect(sends[0]!.opts!.byline).toMatch(BYLINE('docs-desk'))
  })

  test('a long reply: only the first chunk carries the byline, and it fits beside it', async () => {
    const text = Array.from({ length: 200 }, (_, i) => `line ${i} ${'x'.repeat(20)}`).join('\n')
    await executeTool('reply', { chat_id: 'byl-home', text }, DOCS)
    expect(sends.length).toBeGreaterThan(1)
    expect(sends.map(s => !!s.opts?.byline)).toEqual(sends.map((_, i) => i === 0))
    const first = sends[0]!
    // The first message as a platform shows it: the byline on its own subtext line, then the chunk.
    expect(first.opts!.byline!.length + 4 + first.text.length).toBeLessThanOrEqual(maxChunkLimit())
  })

  test('two sessions replying at once into one thread: each message names its own author', async () => {
    // Sends settle out of order, as they do over a real connection.
    let n = 0
    sendImpl = () => new Promise(r => setTimeout(r, [7, 1, 4, 0, 5, 2][n++ % 6]))
    const long = (who: string) => Array.from({ length: 150 }, (_, i) => `${who} ${i} ${'y'.repeat(20)}`).join('\n')
    await Promise.all([
      executeTool('reply', { chat_id: 'byl-home', text: long('docs') }, DOCS),
      executeTool('reply', { chat_id: 'byl-home', text: long('ops') }, OPS),
      executeTool('reply', { chat_id: 'byl-home', text: 'docs short' }, DOCS),
      executeTool('reply', { chat_id: 'byl-home', text: 'ops short' }, OPS),
    ])
    const bylined = sends.filter(s => s.opts?.byline)
    expect(bylined).toHaveLength(4)
    for (const s of bylined) expect(s.opts!.byline).toMatch(BYLINE(s.text.startsWith('docs') ? 'docs-desk' : 'ops-desk'))
  })

  test('a reply that fails to post leaves nothing behind: no byline on its own', async () => {
    // Only the reply's words fail: a byline sent on its own would get through and be left behind.
    sendImpl = async (_chat, text) => { if (text.includes('lost')) throw new Error('Missing Permissions') }
    const res = await executeTool('reply', { chat_id: 'byl-home', text: 'lost' }, DOCS).catch(e => ({ isError: true, content: [{ type: 'text', text: String(e) }] }))
    expect(res.isError).toBe(true)
    expect(sends).toEqual([])
  })

  test('an edit replaces the whole message, so an edit outside the author\'s own thread gives the byline again; inside it, none', async () => {
    await executeTool('edit_message', { chat_id: 'byl-home', message_id: 'm9', text: 'step 2 of 3' }, DOCS)
    await executeTool('edit_message', { chat_id: 'byl-own', message_id: 'm8', text: 'step 3 of 3' }, DOCS)
    expect(edits[0]!).toMatchObject({ chat: 'byl-home', id: 'm9', text: 'step 2 of 3' })
    expect(edits[0]!.opts!.byline).toMatch(BYLINE('docs-desk'))
    expect(edits[1]!.opts).toBeUndefined()
  })

  test('an edit that fills the message keeps its words and goes without the byline, rather than being refused', async () => {
    const full = 'z'.repeat(maxChunkLimit() - 10)
    await executeTool('edit_message', { chat_id: 'byl-home', message_id: 'm9', text: full }, DOCS)
    expect(edits[0]!).toMatchObject({ text: full, opts: undefined })
  })

  test('bylineLine keeps the emoji outside the link, and is plain with no link', () => {
    expect(bylineLine({ name: 'docs-desk', emoji: '🪪', url: 'https://x/1' })).toBe('✍️ by 🪪 [docs-desk](<https://x/1>)')
    expect(bylineLine({ name: 'docs-desk', emoji: '🪪' })).toBe('✍️ by 🪪 docs-desk')
  })
})

describe('each gateway renders the byline in the message it sends', () => {
  const line = '✍️ by 🪪 [docs-desk](<https://example.com/t/1>)'

  function discord() {
    const sent: any[] = []
    const gw = Object.create(DiscordGateway.prototype) as DiscordGateway
    const ch = { id: '100', isTextBased: () => true, isThread: () => false, parentId: null, send: async (p: any) => { sent.push(p); return { id: 'm1', channelId: '100' } } }
    ;(gw as any).conn = { discord, client: { channels: { fetch: async () => ch } } }
    ;(gw as any).noteSent = () => {}
    return { gw, sent }
  }

  function slack() {
    const posts: any[] = []
    const gw = Object.create(SlackGateway.prototype) as SlackGateway
    ;(gw as any).app = { client: { chat: { postMessage: async (args: any) => { posts.push(args); return { ts: '1.1' } } } } }
    ;(gw as any)._sendChain = Promise.resolve()
    ;(gw as any)._lastSendAt = 0
    ;(gw as any)._sendRateMs = 0
    ;(gw as any).noteSent = () => {}
    return { gw, posts }
  }

  test('Discord: a subtext first line, then the reply, as one message that answers reply_to', async () => {
    const { gw, sent } = discord()
    await gw.send('100', 'the reply\nsecond line', { byline: line, replyTo: 'q1' })
    expect(sent).toHaveLength(1)
    expect(sent[0].content).toBe(`-# ${line}\nthe reply\nsecond line`)
    expect(sent[0].reply).toMatchObject({ messageReference: 'q1' })
  })

  test('Discord: a reply that is only files still carries its byline', async () => {
    const { gw, sent } = discord()
    ;(gw as any).maxAttachments = 10
    await gw.send('100', '', { byline: line, files: [import.meta.path] })
    expect(sent[0].content).toBe(`-# ${line}`)
  })

  test('Slack gateway with reply_to: the byline and the reply are one post, in the thread it answers', async () => {
    const { gw, posts } = slack()
    await gw.send('C0OPS', 'the **reply**', { byline: line, replyTo: '1700.1' })
    expect(posts).toHaveLength(1)
    expect(posts[0].thread_ts).toBe('1700.1')
    expect(posts[0].markdown_text).toBeUndefined()
    expect(posts[0].text).toBe('the **reply**')
    expect(posts[0].blocks).toEqual([
      { type: 'context', elements: [{ type: 'mrkdwn', text: '✍️ by 🪪 <https://example.com/t/1|docs-desk>' }] },
      { type: 'markdown', text: 'the **reply**' },
    ])
  })

  test('Slack gateway: a reply that is only files carries the byline with no empty body block', async () => {
    const { gw, posts } = slack()
    await gw.send('C0OPS', '', { byline: line })
    expect(posts[0].blocks).toEqual([{ type: 'context', elements: [{ type: 'mrkdwn', text: '✍️ by 🪪 <https://example.com/t/1|docs-desk>' }] }])
  })

  test('Slack gateway: the byline\'s own link does not count against a place\'s one-link previews', async () => {
    registerPreviewConfig(() => ({ places: { 'slack:C0OPS': { files: false, messages: 'addressed', linkPreviews: 'single' } } }) as any)
    const { gw, posts } = slack()
    await gw.send('C0OPS', 'see https://example.com/a', { byline: line })
    expect(Object.keys(posts[0])).not.toContain('unfurl_links')
  })

  test('an edit gives the byline again: Discord as the first line, the Slack gateway as the context block', async () => {
    const d = Object.create(DiscordGateway.prototype) as DiscordGateway
    const dEdits: any[] = []
    const ch = { id: '100', isTextBased: () => true, isThread: () => false, parentId: null, messages: { fetch: async () => ({ edit: async (p: any) => { dEdits.push(p); return { id: 'm1' } } }) } }
    ;(d as any).conn = { discord, client: { channels: { fetch: async () => ch } } }
    await d.edit('100', 'm1', 'updated', { byline: line })
    expect(dEdits[0]).toBe(`-# ${line}\nupdated`)

    const updates: any[] = []
    const { gw } = slack()
    ;(gw as any).app.client.chat.update = async (args: any) => { updates.push(args); return { ts: '1.1' } }
    await gw.edit('C0OPS:1700.1', '1.2', 'updated', { byline: line })
    expect(updates[0].markdown_text).toBeUndefined()
    expect(updates[0].blocks.map((b: any) => b.type)).toEqual(['context', 'markdown'])
    expect(updates[0].text).toBe('updated')
  })

  test('an edit with clearButtons takes the buttons off: Discord sends no components, Slack sends blocks with no actions block', async () => {
    const d = Object.create(DiscordGateway.prototype) as DiscordGateway
    const dEdits: any[] = []
    const ch = { id: '100', isTextBased: () => true, isThread: () => false, parentId: null, messages: { fetch: async () => ({ edit: async (p: any) => { dEdits.push(p); return { id: 'm1' } } }) } }
    ;(d as any).conn = { discord, client: { channels: { fetch: async () => ch } } }
    await d.edit('100', 'm1', 'closed', { clearButtons: true })
    expect(dEdits[0]).toEqual({ content: 'closed', components: [] })

    const updates: any[] = []
    const { gw } = slack()
    ;(gw as any).app.client.chat.update = async (args: any) => { updates.push(args); return { ts: '1.1' } }
    await gw.edit('C0OPS:1700.1', '1.2', 'closed', { clearButtons: true })
    expect(updates[0].blocks.length).toBeGreaterThan(0)
    expect(updates[0].blocks.some((b: any) => b.type === 'actions')).toBe(false)
  })

  test('Slack gateway without a byline posts as before', async () => {
    const { gw, posts } = slack()
    await gw.send('C0OPS', 'the reply', { replyTo: '1700.1' })
    expect(posts[0]).toMatchObject({ markdown_text: 'the reply', thread_ts: '1700.1' })
    expect(posts[0].blocks).toBeUndefined()
  })
})
