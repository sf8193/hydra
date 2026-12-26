// Files on the web page. All of it is outside input: what is sent up, and which file is asked for.
import { afterAll, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { liveDeps, startWebServer } from '../../app/web-server.js'
import { codexChatFrom } from '../../engines/codex-chat.js'
import { markForCodex } from '../../engines/codex-mark.js'
import type { InboundMessage } from '../../gateways/gateway.js'
import { WebGateway } from '../../gateways/web.js'
import { areWaiting, filesOf, named, pruneWebFiles } from '../../infra/web-files.js'
import type { ChatMessage } from '../../shared/chat-entry.js'
import { MAX_ATTACHMENT_BYTES } from '../../shared/constants.js'
import { discord } from '../../shared/gateways/discord.js'

discord.drawsChats = true   // as web's entry: what only a page reads is kept

const chat = 'web-00000000-0000-4000-8000-0000000000f1', other = 'web-00000000-0000-4000-8000-0000000000f2'
const dir = mkdtempSync(join(tmpdir(), 'hydra-web-files-'))
const put = (name: string, text: string) => { writeFileSync(join(dir, name), text); return join(dir, name) }
const web = Object.assign(new WebGateway('/unused'), { operators: () => ['sam'] })
const heard: InboundMessage[] = []
web.onMessage(async m => { heard.push(m) })
const logged: ChatMessage[] = []
const server = startWebServer(web.page, 0, '', {
  ...liveDeps, takes: () => true, revive: async () => undefined, mainDownSince: () => undefined, endedTurns: () => [], starting: () => [],
  chat: (thread, pending) => ({ messages: [...(thread === chat ? logged : []), ...pending.values()], notices: [], activity: [] }),
})
afterAll(() => { server.stop(); rmSync(dir, { recursive: true }) })
const at = (path: string, thread = chat) => `http://127.0.0.1:${server.port}/api/chats/${thread}/${path}`
const up = (name: string, body: BodyInit, type = 'application/octet-stream') => fetch(at(`files?name=${encodeURIComponent(name)}`), { method: 'POST', headers: { 'content-type': type }, body })
const post = (body: object) => fetch(at('messages'), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })

// Guards: a file lost between the page and the session, or to a restart of hydra while either waits for the other.
test('an attached file reaches the session and the chat, over a restart too', async () => {
  const { id } = await (await up('../../my chart.png', 'pixels')).json() as { id: string }
  const sent = await (await post({ key: 'k1', text: '', files: [id] })).json() as { id: string }
  expect(heard[0]!.attachments.map(a => [a.name, a.size])).toEqual([['.._.._my chart.png', 6]])
  const restarted = new WebGateway('/unused')
  const got = await restarted.downloadAttachments(chat, sent.id, async files => { writeFileSync(join(dir, 'given.png'), files[0]!.data); return [join(dir, 'given.png')] })
  expect(readFileSync(got[0]!.path, 'utf8')).toBe('pixels')
  const r = await fetch(at(`files/${sent.id}/0`))
  expect([r.status, r.headers.get('content-type'), await r.text()]).toEqual([200, 'image/png', 'pixels'])
  expect(await restarted.downloadAttachments(other, sent.id, async () => ['x'])).toEqual([])
  expect((await post({ key: 'k2', text: 'x', files: [id] })).status).toBe(409)   // it is that message's now
  expect((await post({ key: 'k3', text: 'x', files: ['..'] })).status).toBe(409)
})

// Guards: a session held to its folder turning its copy into a link, and hydra reading through it for the next download.
test('a second download gives what was sent, whatever became of the first copy', async () => {
  const { id } = await (await up('a.txt', 'sent')).json() as { id: string }
  const sent = await (await post({ key: 'k4', text: '', files: [id] })).json() as { id: string }
  const given = join(dir, 'a.txt'), store = async (files: readonly { data: Uint8Array }[]) => { seen = Buffer.from(files[0]!.data).toString(); return [given] }
  let seen = ''
  await web.downloadAttachments(chat, sent.id, store)
  symlinkSync(put('id_rsa', 'secret'), given)
  await web.downloadAttachments(chat, sent.id, store)
  expect(seen).toBe('sent')
})

// Guards: a file swapped for a link after it was sent read through the page, a rewritten one changing an old message, and a chat losing the files its log does not name.
test('the chat shows a session\'s file as it was sent', async () => {
  const chart = put('chart.png', 'as sent')
  const { id } = await web.send(chat, 'look', { files: [chart], author: { who: 'session' } })
  rmSync(chart)
  symlinkSync(put('key', 'secret'), chart)
  expect(await (await fetch(at(`files/${id}/0`))).text()).toBe('as sent')
  mkdirSync(join(dir, 'confined-send-x'))
  const held = await web.send(chat, '', { files: [put('confined-send-x/0-report.pdf', 'x')], author: { who: 'session' } })
  expect(filesOf(chat, held.id).map(f => f.name)).toEqual(['report.pdf'])
  logged.push({ id, at: '2026-01-01T00:00:00.000Z', from: { who: 'other', name: 'lead' }, text: 'look', files: [] })
  const { messages } = await (await fetch(at('').slice(0, -1))).json() as { messages: ChatMessage[] }
  expect(messages.find(m => m.id === id)!.files).toEqual(['chart.png'])
})

// Guards: a file a session sent running as a page of hydra's own address, where it could write to every chat.
test('only a known picture is shown; anything else downloads, and nothing runs', async () => {
  const { id } = await web.send(chat, '', { files: [put('page.html', '<script>1</script>'), put('draw.svg', '<svg onload="1"/>'), put('odd.constructor', 'x'), put('shot.PNG', 'x')], author: { who: 'session' } })
  const heads = await Promise.all([0, 1, 2, 3].map(async i => { const { headers: h } = await fetch(at(`files/${id}/${i}`)); return [h.get('content-type'), h.get('content-disposition')!.split(';')[0], h.get('x-content-type-options'), h.get('content-security-policy')] }))
  const safe = ['nosniff', "default-src 'none'; sandbox"]
  expect(heads).toEqual([['application/octet-stream', 'attachment', ...safe], ['application/octet-stream', 'attachment', ...safe], ['application/octet-stream', 'attachment', ...safe], ['image/png', 'inline', ...safe]])
})

// Guards: any file on this machine readable through the page: by a path a log names, by one the browser names, or through another chat.
test('gives only what was sent in that chat', async () => {
  const mine = put('mine.txt', 'x'), { id } = await web.send(chat, '', { files: [mine], author: { who: 'session' } })
  logged.push({ id: 'old', at: '2026-01-01T00:00:00.000Z', from: { who: 'session' }, text: '', files: [mine] })
  const status = async (path: string, thread = chat) => (await fetch(at(path, thread))).status
  expect(await status(`files/${id}/0`)).toBe(200)
  // A session names the message it downloads from.
  expect(await web.downloadAttachments(other, `../${chat}/${id}`, async () => ['x'])).toEqual([])
  expect(await Promise.all([status(`files/${id}/1`), status('files/old/0'), status(`files/${id}/0`, other), status(`files/${id}/0`, 'elsewhere'), status(`files/${encodeURIComponent(mine)}/0`),
    status(`files/${encodeURIComponent(`../${chat}/${id}`)}/0`, other), status('files/%2e%2e/0')])).toEqual([404, 404, 404, 404, 404, 404, 404])
})

// Guards: files kept for ever, or thrown out while their chat still shows them or their message still waits for a signal.
test('forgets files after a month', async () => {
  const day = 86_400_000, { id } = await (await up('..', 'x')).json() as { id: string }
  const sent = await web.send(chat, '', { files: [put('kept.txt', 'x')], author: { who: 'session' } })
  const kept = () => [areWaiting([id]), filesOf(chat, sent.id).length]
  pruneWebFiles(Date.now() + 29 * day)
  expect(kept()).toEqual([true, 1])
  pruneWebFiles(Date.now() + 31 * day)
  expect(kept()).toEqual([false, 0])
})

// Guards: a Codex chat losing its files once hydra restarts: its log knows a message by an id of its own, and only hydra's mark holds the one they are kept under.
test('a Codex chat finds a message\'s files by its mark', async () => {
  const { id } = await web.send(chat, 'look', { files: [put('plot.png', 'x')], author: { who: 'other', name: 'lead' } })
  const text = markForCodex('[result from lead] look', { chat_id: chat, message_id: id, user: 'lead', user_id: 'session', initiator: 'sends_to:lead' })
  const line = JSON.stringify({ timestamp: '2026-01-01T00:00:00.000Z', type: 'event_msg', payload: { type: 'item_completed', item: { type: 'UserMessage', id: 'codex-own', content: [{ type: 'text', text }] } } })
  expect(named(chat, codexChatFrom([line], chat).messages).map(m => [m.id, m.files])).toEqual([[id, ['plot.png']]])
})

// Guards: a body of any size read into memory, and another website sending one (a form can send text, not these types).
test('refuses what is too large or not from the page', async () => {
  expect((await up('big', new Uint8Array(MAX_ATTACHMENT_BYTES + 1)).catch(() => ({ status: 413 }))).status).toBe(413)
  expect((await post({ key: 'k', text: 'x'.repeat(1024 * 1024) })).status).toBe(413)
  expect((await up('a.txt', 'x', 'text/plain')).status).toBe(403)
  expect((await post({ key: 'k', text: '', files: [] })).status).toBe(400)
  expect((await post({ key: 'k', text: '', files: [1] })).status).toBe(400)
})

// Guards: a page a session sent running as part of hydra, its scripts running for anyone who follows a link to it, and any other file drawn at all.
test('serves a page and a drawing shut off, scripts only to the app\'s own frame, and nothing else to be shown', async () => {
  const names = ['mock.html', 'flow.svg', 'plan.md', 'tool.js']
  const { id } = await web.send(chat, 'here', { author: 'in-log', files: names.map(n => put(n, `<script>${n}</script>`)) } as never)
  const get = async (path: string, loadedFor?: string) => {
    const r = await fetch(`http://127.0.0.1:${server.port}${path}`, { headers: { ...(loadedFor && { 'sec-fetch-dest': loadedFor }) } }), policy = r.headers.get('content-security-policy') ?? ''
    return [r.status, r.headers.get('content-type'), /sandbox[^;]*/.exec(policy)?.[0], /script-src [^;]*/.exec(policy)?.[0]]
  }
  const shown = `/preview/${chat}/${id}`, still = [200, 'text/html; charset=utf-8', 'sandbox', undefined]
  expect([await get(`${shown}/0`, 'iframe'), await get(`${shown}/0?run`), await get(`${shown}/0?run`, 'object')]).toEqual([still, still, still])
  expect(await get(`${shown}/0?run`, 'iframe')).toEqual([200, 'text/html; charset=utf-8', 'sandbox allow-scripts', "script-src 'unsafe-inline'"])
  expect(await get(`${shown}/1?run`, 'iframe')).toEqual([200, 'image/svg+xml', 'sandbox', undefined])
  // In a tab of its own, from a link in the chat, say, the app's policy would not hold it.
  expect([(await get(`${shown}/0?run`, 'document'))[0], (await get(`${shown}/1`, 'document'))[0]]).toEqual([404, 404])
  expect([(await get(`${shown}/2`))[0], (await get(`${shown}/3`))[0], (await get(`/preview/${other}/${id}/0`))[0]]).toEqual([404, 404, 404])
  expect(await get(`/api/chats/${chat}/files/${id}/0`)).toEqual([200, 'application/octet-stream', 'sandbox', undefined])
})
