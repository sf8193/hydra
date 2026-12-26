import * as discord from 'discord.js'
// An edit that is to keep a message's buttons gives them again: Slack's update replaces the blocks they sit in, so a text edit alone
// (what the void of a missed card does) leaves the card with nothing to tap. The payload each gateway builds is read here.
import { expect, test } from 'bun:test'
import { DiscordGateway } from '../discord.js'
import { SlackGateway } from '../slack.js'
import type { ButtonDef } from '../gateway.js'
import { _resetTails, noteTail, tailOf } from '../../infra/thread-tail.js'
import { gatewayProfile } from '../../shared/gateways/index.js'

const WHY: ButtonDef[] = [{ id: 'decision:0123456789:why:once', label: 'Not this time', style: 'secondary' }, { id: 'decision:0123456789:why:other', label: 'Other reason…', style: 'secondary' }]

function slack(updates: any[]) {
  const gw = Object.create(SlackGateway.prototype) as SlackGateway
  ;(gw as any).app = { client: { chat: { update: async (args: any) => { updates.push(args); return { ts: '1.1' } } } } }
  ;(gw as any)._sendChain = Promise.resolve()
  ;(gw as any)._lastSendAt = 0
  ;(gw as any)._sendRateMs = 0
  return gw
}

test('Slack: an edit given buttons sends blocks with an actions block holding them; without, the blocks hold none', async () => {
  const updates: any[] = []
  const gw = slack(updates)
  await gw.edit('C0OPS:1700.1', '1.2', '🚫 Voided\nWhy, if it helps?', { card: true, buttons: WHY })
  const actions = updates[0].blocks.filter((b: any) => b.type === 'actions')
  expect(actions).toHaveLength(1)
  expect(actions[0].elements.map((e: any) => e.action_id)).toEqual(WHY.map(b => b.id))
  expect(updates[0].markdown_text).toBeUndefined()
  // The text of the message is in the blocks beside them.
  expect(JSON.stringify(updates[0].blocks)).toContain('Voided')
  // A text edit that gives none rewrites the blocks without an actions block: the edit that lost the buttons.
  await gw.edit('C0OPS:1700.1', '1.2', 'plain edit', { card: true })
  expect((updates[1].blocks ?? []).some((b: any) => b.type === 'actions')).toBe(false)
  // clearButtons wins over buttons.
  await gw.edit('C0OPS:1700.1', '1.2', 'closed', { clearButtons: true, buttons: WHY })
  expect(updates[2].blocks.some((b: any) => b.type === 'actions')).toBe(false)
})

test('Discord: an edit given buttons sends them as components; without, it sends none and keeps what the message has', async () => {
  const d = Object.create(DiscordGateway.prototype) as DiscordGateway
  const edits: any[] = []
  const ch = { id: '100', isTextBased: () => true, isThread: () => false, parentId: null, messages: { fetch: async () => ({ edit: async (p: any) => { edits.push(p); return { id: 'm1' } } }) } }
  ;(d as any).conn = { discord, client: { channels: { fetch: async () => ch } } }
  await d.edit('100', 'm1', 'voided', { buttons: WHY })
  expect(edits[0].components).toHaveLength(1)
  expect(JSON.stringify(edits[0].components)).toContain('decision:0123456789:why:once')
  await d.edit('100', 'm1', 'plain')
  expect(edits[1]).toBe('plain')
})

// A rolling note (app/rolling-notes.ts) is rewritten as subtext, as it was posted.
test('Slack: an edit given subtext sends the lines as subtext blocks, not a body', async () => {
  const updates: any[] = []
  await slack(updates).edit('C0OPS:1700.1', '1.2', '⚡ vale · 2 msgs ✅ PR up\n⚡ plume · 1 msg ✅ done', { subtext: true })
  expect(updates[0].blocks.every((b: any) => b.type === 'context')).toBe(true)
  expect(JSON.stringify(updates[0].blocks)).toContain('plume')
  expect(updates[0].markdown_text).toBeUndefined()
})

test('Discord: an edit given subtext marks every line as subtext', async () => {
  const d = Object.create(DiscordGateway.prototype) as DiscordGateway
  const edits: any[] = []
  const ch = { id: '100', isTextBased: () => true, isThread: () => false, parentId: null, messages: { fetch: async () => ({ edit: async (p: any) => { edits.push(p); return { id: 'm1' } } }) } }
  ;(d as any).conn = { discord, client: { channels: { fetch: async () => ch } } }
  await d.edit('100', 'm1', 'one\ntwo', { subtext: true })
  expect(edits[0]).toBe('-# one\n-# two')
})

test('Slack: a relative-time token in a subtext line is drawn live, and nothing else in angle brackets is', async () => {
  const updates: any[] = []
  const at = new Date(1_700_000_000_000)
  const token = gatewayProfile('slack').relativeTime!(at)
  expect(token).toBe('<!date^1700000000^{ago}|22:13 UTC>')
  await slack(updates).edit('C0OPS:1700.1', '1.2', `⚡ vale · 2 msgs · ${token} ✅ <!channel> done`, { subtext: true })
  const text = updates[0].blocks[0].elements[0].text
  expect(text).toContain(token)
  expect(text).toContain('&lt;!channel&gt;')
})

test('Slack: a clock time token in a note is drawn by the client, in the reader\'s zone, and does not tick', async () => {
  const updates: any[] = []
  const token = gatewayProfile('slack').clockTime!(new Date(1_700_000_000_000))
  expect(token).toBe('<!date^1700000000^{time}|22:13 UTC>')
  await slack(updates).edit('C0OPS:1700.1', '1.2', `⚡ vale · 📤0 📨1 · ${token} · ← ✅ done`, { subtext: true })
  expect(updates[0].blocks[0].elements[0].text).toContain(token)
})

test('Discord and Slack each write a relative time the platform keeps current', () => {
  expect(gatewayProfile('discord').relativeTime!(new Date(1_700_000_000_000))).toBe('<t:1700000000:R>')
})

test('a deleted message or an archived thread is told apart from any other edit failure', () => {
  const d = Object.create(DiscordGateway.prototype) as DiscordGateway
  expect(d.messageLost!({ code: 10008 })).toBe('gone')
  expect(d.messageLost!({ code: 50083 })).toBe('closed')
  expect(d.messageLost!({ code: 50013 })).toBeUndefined()
  const s = Object.create(SlackGateway.prototype) as SlackGateway
  expect(s.messageLost!({ data: { error: 'message_not_found' } })).toBe('gone')
  expect(s.messageLost!({ data: { error: 'ratelimited' } })).toBeUndefined()
})

// What the notes ask (infra/thread-tail.ts): the newest message in a thread is the last the daemon posted or heard.
test('Slack: a post is the thread\'s newest message', async () => {
  _resetTails()
  const gw = Object.create(SlackGateway.prototype) as SlackGateway
  ;(gw as any).seenHandlers = []; gw.onMessageSeen(noteTail)
  ;(gw as any).app = { client: { chat: { postMessage: async () => ({ ts: '9.9' }) } } }
  ;(gw as any)._sendChain = Promise.resolve(); (gw as any)._lastSendAt = 0; (gw as any)._sendRateMs = 0; (gw as any).noteSent = () => {}
  await gw.send('C0OPS:1700.1', 'hi')
  expect(tailOf('C0OPS:1700.1')).toBe('9.9')
})

test('Discord: a post is the thread\'s newest message', async () => {
  _resetTails()
  const d = Object.create(DiscordGateway.prototype) as DiscordGateway
  ;(d as any).seenHandlers = []; d.onMessageSeen(noteTail)
  const ch = { id: '100', isTextBased: () => true, isThread: () => false, parentId: null, send: async () => ({ id: '7007', channelId: '100' }) }
  ;(d as any).conn = { discord, client: { channels: { fetch: async () => ch } } }
  ;(d as any).noteSent = () => {}
  await d.send('100', 'hi')
  expect(tailOf('100')).toBe('7007')
})

test('Discord: a silent post carries SUPPRESS_NOTIFICATIONS (4096), beside suppress-embeds when that is asked; a post that is not silent carries neither', async () => {
  const d = Object.create(DiscordGateway.prototype) as DiscordGateway

  const bodies: any[] = []
  const ch = { id: '100', isTextBased: () => true, isThread: () => false, parentId: null, send: async (b: any) => { bodies.push(b); return { id: 'm1', channelId: '100' } } }
  ;(d as any).conn = { discord, client: { channels: { fetch: async () => ch } } }
  ;(d as any).noteSent = () => {}
  await d.send('100', 'note', { subtext: true, silent: true })
  await d.send('100', 'note', { subtext: true, silent: true, unfurl: false })
  await d.send('100', 'note', { subtext: true })
  expect(bodies.map(b => b.flags)).toEqual([4096, 4 | 4096, undefined])
})

test('Discord: a post with a key carries it as an enforced nonce, so a retry of the same post yields the same message; one without carries none', async () => {
  const d = Object.create(DiscordGateway.prototype) as DiscordGateway
  const bodies: any[] = []
  const ch = { id: '100', isTextBased: () => true, isThread: () => false, parentId: null, send: async (b: any) => { bodies.push(b); return { id: 'm1', channelId: '100' } } }
  ;(d as any).conn = { discord, client: { channels: { fetch: async () => ch } } }
  ;(d as any).noteSent = () => {}
  await d.send('100', 'note', { subtext: true, nonce: 'k1' })
  await d.send('100', 'note', { subtext: true })
  expect(bodies.map(b => [b.nonce, b.enforceNonce])).toEqual([['k1', true], [undefined, undefined]])
})
