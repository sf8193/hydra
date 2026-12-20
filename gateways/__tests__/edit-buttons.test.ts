// An edit that is to keep a message's buttons gives them again: Slack's update replaces the blocks they sit in, so a text edit alone
// (what the void of a missed card does) leaves the card with nothing to tap. The payload each gateway builds is read here.
import { expect, test } from 'bun:test'
import { DiscordGateway } from '../discord.js'
import { SlackGateway } from '../slack.js'
import type { ButtonDef } from '../gateway.js'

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
  ;(d as any).client = { channels: { fetch: async () => ch } }
  await d.edit('100', 'm1', 'voided', { buttons: WHY })
  expect(edits[0].components).toHaveLength(1)
  expect(JSON.stringify(edits[0].components)).toContain('decision:0123456789:why:once')
  await d.edit('100', 'm1', 'plain')
  expect(edits[1]).toBe('plain')
})
