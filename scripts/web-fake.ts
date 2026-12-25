// A stand-in for hydra's web server with invented data, to drive the page by hand: bun scripts/web-fake.ts
// POST /_fake/<what> makes things happen: fail (the next send), reply?thread=, drop (the event stream, for 4 s), evil?thread=.

import type { ChatMessage } from '../shared/chat-entry.js'
import type { BoardSession, HomeBoard, HomeStatus } from '../shared/home-board.js'
import type { PageEvent, PostRequest, SpawnRequest } from '../shared/web-api.js'
import { buildPage } from '../web/build.js'

const session = (name: string, emoji: string, description: string, state: HomeStatus, extra: Partial<BoardSession> = {}): BoardSession => ({
  sessionId: name, name, emoji, description, url: '', age: '4m ago', status: { state, actionable: false, url: '' }, links: [], holds: false, activeAt: 0, ...extra,
})
const kid = (parent: string) => ({ parent: { name: parent, url: '' } })
const need = (move: string) => ({ holds: true, progress: { prs: [], ci: [], self: { key: 'x', move, holder: 'you' as const, seen: 0 } } })
const sessions = [
  session('lead', '🦁', 'Ship the relaunch fixes', 'working'),
  session('otter', '🦦', 'Fix the flaky relaunch test', 'needs_you', { ...kid('lead'), ...need('Merge PR 212?') }),
  session('sparrow', '🐦', 'Audit the login flow', 'login_required', kid('lead')),
  session('maple', '🍁', 'Write the upgrade notes', 'idle', kid('otter')),
  session('pixel', '🟪', 'Group the board by holder', 'working'),
]
const board = (): HomeBoard => ({
  title: 'Sessions', scoped: false, sessions, more: 0, longIdle: [], recent: [], onYou: null, layout: [], line: {} as HomeBoard['line'],
  onMe: null, onOthers: null, nested: false, at: 0,
})
const threads = new Map(sessions.map(s => [s.sessionId, `web-${s.name}`]))
let n = 0
const message = (from: ChatMessage['from'], text: string): ChatMessage => ({ id: String(++n), at: new Date(Date.UTC(2026, 0, 1) + n * 1000).toISOString(), from, text, files: [] })
const chats = new Map<string, ChatMessage[]>([['web-otter', [
  message({ who: 'other', name: 'lead' }, 'The relaunch test fails every few runs. Find out why.'),
  message({ who: 'session' }, 'The test read the **real clock**. It now passes `50/50` runs.\n\n| Run | Result |\n|---|---|\n| before | 4 fail |\n| after | 0 fail |\n\n- review found nothing\n- [PR 212](https://example.com/pr/212)'),
  message({ who: 'operator' }, 'Nice. Is it safe to merge?'),
  ...Array.from({ length: 14 }, (_, i) => message({ who: 'session' }, `Progress note ${i + 1}: checked another path, nothing new.`)),
]]])

const streams = new Set<ReadableStreamDefaultController<string>>()
const emit = (event: PageEvent) => { for (const s of streams) s.enqueue(`data: ${JSON.stringify(event)}\n\n`) }
const say = (thread: string, m: ChatMessage) => { chats.set(thread, [...chats.get(thread) ?? [], m]); emit({ type: 'message', thread, message: m }) }
const sent = new Map<string, string>()
let failNext = false, downUntil = 0
const html = await buildPage()

const server = Bun.serve({
  hostname: '127.0.0.1',
  port: Number(process.env.FAKE_PORT ?? 7641),
  async fetch(req, server) {
    server.timeout(req, 0)
    const url = new URL(req.url), route = `${req.method} ${url.pathname}`, thread = url.searchParams.get('thread') ?? 'web-otter'
    if (route === 'GET /') return new Response(html, { headers: { 'content-type': 'text/html' } })
    if (route === 'POST /_fake/fail') { failNext = true; return Response.json({}) }
    if (route === 'POST /_fake/reply') { say(thread, message({ who: 'session' }, 'A reply that arrives while you read.')); return Response.json({}) }
    if (route === 'POST /_fake/evil') { say(thread, message({ who: 'session' }, '<img src=x onerror="document.title=\'pwned\'"> <script>document.title="pwned"</script> [click me](javascript:document.title="pwned") ![remote](https://example.com/x.png)')); return Response.json({}) }
    if (route === 'POST /_fake/reread') { chats.get(thread)!.push(message({ who: 'session' }, 'Only the log had this.')); emit({ type: 'reread', thread }); return Response.json({}) }
    if (route === 'POST /_fake/drop') {
      downUntil = Date.now() + 4000
      for (const s of streams) s.close()
      streams.clear()
      say(thread, message({ who: 'session' }, 'Sent while you were disconnected.'))
      return Response.json({})
    }
    if (Date.now() < downUntil) return new Response('down', { status: 503 })
    if (route === 'GET /api/board') return Response.json({ board: board(), threads: Object.fromEntries(threads), mainThread: 'web-main' })
    if (route === 'GET /api/events') {
      let stream: ReadableStreamDefaultController<string>
      return new Response(new ReadableStream<string>({ start(c) { stream = c; streams.add(c); c.enqueue(': connected\n\n') }, cancel() { streams.delete(stream) } }), { headers: { 'content-type': 'text/event-stream' } })
    }
    if (route === 'POST /api/sessions') {
      const { topic } = await req.json() as SpawnRequest
      if (topic.includes('fail')) return Response.json({ error: 'no session could be started (invented failure)' }, { status: 422 })
      const s = session(`finch${sessions.length}`, '🐤', topic, 'working')
      sessions.push(s)
      threads.set(s.sessionId, `web-${s.name}`)
      emit({ type: 'board' })
      return Response.json({ threadId: `web-${s.name}` })
    }
    const chat = /^\/api\/chats\/([^/]+)(\/messages)?$/.exec(url.pathname)
    if (chat && !chat[2]) return Response.json({ messages: chats.get(chat[1]!) ?? [], notices: chat[1] === 'web-otter' ? [{ id: 'n1', at: '2026-01-01T00:00:00.500Z', text: 'otter was handed off to a fresh session' }] : [] })
    if (chat) {
      const { key, text } = await req.json() as PostRequest
      await Bun.sleep(700)
      if (failNext) { failNext = false; return Response.json({ error: 'the session could not be reached' }, { status: 502 }) }
      let id = sent.get(key)
      if (!id) { const m = message({ who: 'operator' }, text); id = m.id; sent.set(key, id); say(chat[1]!, m) }
      return Response.json({ id })
    }
    return new Response('no such path', { status: 404 })
  },
})
console.log(`fake hydra on http://127.0.0.1:${server.port}`)
