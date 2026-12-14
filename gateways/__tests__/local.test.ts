import { afterEach, expect, test } from 'bun:test'
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import type { ButtonClick, InboundMessage } from '../gateway.js'
import { parsePlace } from '../../config/types.js'
import { LOCAL_CHAT_FILE, LocalGateway, type LocalMessage } from '../local.js'

const dirs: string[] = []
const gateways: LocalGateway[] = []
afterEach(async () => {
  for (const g of gateways.splice(0)) await g.stop()
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

async function started(dir = mkdtempSync(join(tmpdir(), 'local-chat-'))): Promise<{ gw: LocalGateway; dir: string; url: string }> {
  if (!dirs.includes(dir)) dirs.push(dir)
  const gw = new LocalGateway({ stateDir: dir, port: 0 })
  gateways.push(gw)
  await gw.start('')
  return { gw, dir, url: gw.healthCheckUrl.replace(/\/health$/, '') }
}

const post = async (url: string, path: string, body: object) => (await fetch(`${url}${path}`, { method: 'POST', body: JSON.stringify(body) })).json() as Promise<any>
const read = async (url: string, conv: string, since = 0) =>
  (await fetch(`${url}/messages?in=${encodeURIComponent(conv)}&since=${since}`)).json() as Promise<{ messages: LocalMessage[]; cursor: number }>

// Guards: a person's post over HTTP must reach hydra's router as the same InboundMessage shape the other gateways give, or the gate
// and thread routing misplace it (a thread message read as a channel one, a DM read as a channel).
test('a message posted over HTTP reaches hydra as an InboundMessage with its channel, thread and author', async () => {
  const { gw, url } = await started()
  const heard: InboundMessage[] = []
  gw.onMessage(async m => { heard.push(m) })

  const top = await post(url, '/messages', { as: 'alice', to: 'c:general', text: '@hydra hi' })
  const inThread = await post(url, '/messages', { as: 'bob', thread_on: top.id, text: 'me too' })
  const again = await post(url, '/messages', { as: 'carol', thread_on: inThread.id, text: 'still the same thread' })
  const dm = await post(url, '/messages', { as: 'alice', to: 'dm:alice', text: 'psst' })
  expect(await post(url, '/messages', { as: 'bob', to: 'dm:alice', text: 'snoop' })).toHaveProperty('error')

  expect(heard.map(m => [m.authorId, m.channelId, m.isDM, m.isThread, m.parentChannelId, m.effectiveThreadId])).toEqual([
    ['alice', 'c:general', false, false, null, null],
    ['bob', inThread.in, false, true, 'c:general', inThread.in],
    ['carol', inThread.in, false, true, 'c:general', inThread.in],
    ['alice', 'dm:alice', true, false, null, null],
  ])
  expect(inThread.in).toMatch(/^t:\d+$/)
  // A thread is never a place of its own: hydra.toml cannot name it as a channel (an admit would write one).
  expect(parsePlace(`local:${inThread.in}`).ok).toBe(false)
  expect(heard[0].id).toBe(top.id)
  expect(dm.in).toBe('dm:alice')
  expect(await gw.isMentioned(heard[0])).toBe(true)
  expect(await gw.getThreadStarterInfo(inThread.in)).toMatchObject({ starterId: top.id, starterUser: 'alice' })
})

// Guards: a decision hydra asks with buttons must come back as a working ButtonClick, and what it does with it must be what a
// person then reads; otherwise a persona clicks into a void, or sees the buttons still live after the decision.
test('a click over HTTP gives hydra a ButtonClick whose clearButtons and respond change what a later read shows', async () => {
  const { gw, url } = await started()
  const clicks: ButtonClick[] = []
  gw.onButtonClick(c => { clicks.push(c) })
  const sent = await gw.send('c:general', 'Approve?', { buttons: [{ id: 'yes', label: 'Yes', style: 'success' }, { id: 'no', label: 'No', style: 'danger' }] })
  const before = await read(url, 'c:general')
  expect(before.messages.at(-1)!.buttons.map(b => b.id)).toEqual(['yes', 'no'])

  expect(await post(url, '/click', { as: 'alice', message: sent.id, button: 'maybe' })).toHaveProperty('error')
  expect(await post(url, '/click', { as: 'alice', message: sent.id, button: 'yes' })).toEqual({ ok: true })
  expect(clicks.map(c => [c.userId, c.customId, c.messageContent])).toEqual([['alice', 'yes', 'Approve?']])
  expect(await clicks[0].edited!()).toBe(false)
  await clicks[0].clearButtons('Approved by alice')
  await clicks[0].respond('Done.')

  const after = await read(url, 'c:general', before.cursor)
  expect(after.messages.map(m => [m.id, m.text, m.buttons.length, m.replyTo])).toEqual([
    [sent.id, 'Approved by alice', 0, null],
    [expect.any(String), 'Done.', 0, sent.id],
  ])
})

// Guards: the chat's history must outlive a daemon restart, even one that cut its last line short, and new ids must not reuse old
// ones (a reused id would make a reply or a click land on the wrong message).
test('a new gateway on the same state dir keeps the history and goes on numbering after it', async () => {
  const first = await started()
  const top = await post(first.url, '/messages', { as: 'alice', to: 'c:ideas', text: 'one' })
  const thread = await first.gw.createThread('c:ideas', 'talk', { messageId: top.id, text: 'opened' })
  await first.gw.edit('c:ideas', top.id, 'one, edited')
  await first.gw.stop()
  const file = join(first.dir, LOCAL_CHAT_FILE)
  const ids = readFileSync(file, 'utf8').split('\n').filter(Boolean).flatMap(l => { const r = JSON.parse(l); return r.msg ? [Number(r.msg.id)] : [] })
  appendFileSync(file, '{"msg":{"id":"99')

  const second = await started(first.dir)
  expect((await second.gw.fetchMessages('c:ideas', 10)).map(m => [m.id, m.content])).toEqual([[top.id, 'one, edited']])
  expect((await second.gw.fetchMessages(thread.id, 10)).map(m => m.content)).toEqual(['opened'])
  expect(await second.gw.threadExists(thread.id)).toBe(true)
  const next = await post(second.url, '/messages', { as: 'alice', to: 'c:ideas', text: 'two' })
  expect(Number(next.id)).toBeGreaterThan(Math.max(...ids, Number(thread.id.slice(2))))
  await second.gw.stop()

  const third = await started(first.dir)
  expect((await third.gw.fetchMessages('c:ideas', 10)).map(m => m.content)).toEqual(['one, edited', 'two'])
})

// Guards: a post the gateway refuses changes nothing (no stray channel), and text past maxMessageLength never reaches hydra.
test('a refused post makes no channel, and text over the length cap is refused', async () => {
  const { gw, url } = await started()
  expect(await post(url, '/messages', { as: 'alice', to: 'c:fresh', reply_to: '1', text: 'hi' })).toHaveProperty('error')
  expect(gw.conversations().map(c => c.id)).not.toContain('c:fresh')
  expect(await post(url, '/messages', { as: 'alice', to: 'c:general', text: 'x'.repeat(gw.maxMessageLength + 1) })).toHaveProperty('error')
  expect(await post(url, '/messages', { as: 'alice', to: 'c:general', text: 'x'.repeat(gw.maxMessageLength) })).toHaveProperty('id')
})
