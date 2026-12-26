// Files on the web page. All of it is outside input: what is sent up, and which file is asked for.
import { afterAll, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { liveDeps, startWebServer } from '../../app/web-server.js'
import type { InboundMessage } from '../../gateways/gateway.js'
import { WebGateway } from '../../gateways/web.js'
import { STATE_DIR } from '../../infra/config.js'
import type { ChatMessage } from '../../shared/chat-entry.js'
import { MAX_ATTACHMENT_BYTES } from '../../shared/constants.js'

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
let n = 0
const say = (...files: string[]) => { const id = `m${++n}`; logged.push({ id, at: '2026-01-01T00:00:00.000Z', from: { who: 'session' }, text: '', files }); return id }

// Guards: a file lost between the page and the session, or its picture gone from the chat once the session has it.
test('an attached file reaches the session, and the chat shows it before and after', async () => {
  const { id } = await (await up('../../my chart.png', 'pixels')).json() as { id: string }
  const sent = await (await post({ key: 'k1', text: '', files: [id] })).json() as { id: string }
  const shown = async () => { const r = await fetch(at(`files/${sent.id}/0`)); return [r.status, r.headers.get('content-type'), await r.text()] }
  expect(await shown()).toEqual([200, 'image/png', 'pixels'])
  expect(heard[0]!.attachments.map(a => [a.name, a.size])).toEqual([['../../my chart.png', 6]])
  const given = join(dir, 'given.png')
  const got = await web.downloadAttachments(chat, sent.id, async files => { writeFileSync(given, files[0]!.data); return [given] })
  expect([got[0]!.path, readFileSync(given, 'utf8')]).toEqual([given, 'pixels'])
  expect(await shown()).toEqual([200, 'image/png', 'pixels'])
  expect((await post({ key: 'k2', text: 'x', files: ['not-one'] })).status).toBe(409)
})

// Guards: the name a browser sends choosing where a file lands.
test('an upload lands in the inbox under a name of hydra\'s', async () => {
  const { id } = await (await up('../../../escape.txt', 'x')).json() as { id: string }
  await post({ key: 'k3', text: '', files: [id] })
  const { messages } = await (await fetch(at('').slice(0, -1))).json() as { messages: ChatMessage[] }
  expect(messages.at(-1)!.files[0]!.slice(join(STATE_DIR, 'inbox').length)).toMatch(/^\/\d{13}-[0-9a-f]{8}-[^/]*escape\.txt$/)
})

// Guards: a file a session sent running as a page of hydra's own address, where it could write to every chat.
test('only a known picture is shown; anything else downloads, and nothing runs', async () => {
  const id = say(put('page.html', '<script>1</script>'), put('draw.svg', '<svg onload="1"/>'), put('odd.constructor', 'x'), put('shot.PNG', 'x'))
  const heads = await Promise.all([0, 1, 2, 3].map(async i => { const { headers: h } = await fetch(at(`files/${id}/${i}`)); return [h.get('content-type'), h.get('content-disposition')!.split(';')[0], h.get('x-content-type-options'), h.get('content-security-policy')] }))
  const safe = ['nosniff', "default-src 'none'; sandbox"]
  expect(heads).toEqual([['application/octet-stream', 'attachment', ...safe], ['application/octet-stream', 'attachment', ...safe], ['application/octet-stream', 'attachment', ...safe], ['image/png', 'inline', ...safe]])
})

// Guards: any file on this machine readable through the page: by a path, through another chat, or hydra's own state by a link.
test('gives only the files of that chat\'s messages, never hydra\'s own state', async () => {
  const secret = join(STATE_DIR, 'secret-for-test')
  mkdirSync(STATE_DIR, { recursive: true })
  writeFileSync(secret, 'x')
  symlinkSync(secret, join(dir, 'link.png'))
  try {
    const id = say(put('mine.txt', 'x'), secret, join(dir, 'link.png'), join(dir, 'missing'), dir, 'relative.txt')
    const status = async (path: string, thread = chat) => (await fetch(at(path, thread))).status
    expect(await Promise.all([0, 1, 2, 3, 4, 5, 6].map(i => status(`files/${id}/${i}`)))).toEqual([200, 404, 404, 404, 404, 404, 404])
    expect(await Promise.all([status(`files/${id}/0`, other), status(`files/${encodeURIComponent(join(dir, 'mine.txt'))}/0`), status('files/nobody/0'), status(`files/${id}/0`, 'elsewhere')])).toEqual([404, 404, 404, 404])
  } finally { rmSync(secret) }
})

// Guards: a body of any size read into memory, and another website sending one (a form can send text, not these types).
test('refuses what is too large or not from the page', async () => {
  expect((await up('big', new Uint8Array(MAX_ATTACHMENT_BYTES + 1)).catch(() => ({ status: 413 }))).status).toBe(413)
  expect((await post({ key: 'k', text: 'x'.repeat(1024 * 1024) })).status).toBe(413)
  expect((await up('a.txt', 'x', 'text/plain')).status).toBe(403)
  expect((await post({ key: 'k', text: '', files: [] })).status).toBe(400)
  expect((await post({ key: 'k', text: '', files: [1] })).status).toBe(400)
})
