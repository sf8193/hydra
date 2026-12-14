/**
 * The local chat's HTTP API, on 127.0.0.1 only: how a person (or an agent acting as one) uses the chat. JSON in and out.
 * No auth: anything on this machine may act as any user (loopback is the boundary).
 *
 *   GET  /health
 *   GET  /conversations[?as=<user>]                          the channels, DMs and threads (`as`: only those that user is in)
 *   GET  /messages?in=<conv>[&since=<cursor>][&wait=<s>][&as=<user>][&id=<message>]
 *        messages changed after `since` (oldest change first, so an edit or a cleared button shows again), and the next cursor;
 *        `wait` holds the request up to that many seconds (at most 60) until something changes
 *   POST /messages {as, text, to?, thread_on?, reply_to?}     post in a conversation, or in the thread on a message (opened if none)
 *   POST /click    {as, message, button}                      click a button
 *   POST /react    {as, message, emoji}                       react to a message
 */

import type { LocalGateway, LocalResult } from './local.js'

const MAX_WAIT_S = 60

/** `port`: the one it listens on (the OS picks one for port 0). */
export type LocalChatServer = { port: number; stop(): Promise<void> }

const json = (body: unknown, status = 200): Response => Response.json(body, { status })
const answer = <T>(r: LocalResult<T>, body: (v: T) => unknown): Response => r.ok ? json(body(r.value)) : json({ error: r.error }, 400)
const str = (v: unknown): string | undefined => typeof v === 'string' ? v : undefined

export function serveLocalChat(chat: LocalGateway, port: number): LocalChatServer {
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port,
    // A long poll holds a request up to MAX_WAIT_S.
    idleTimeout: MAX_WAIT_S + 10,
    fetch: req => handle(chat, req),
  })
  return { port: server.port!, stop: () => server.stop(true) }
}

async function handle(chat: LocalGateway, req: Request): Promise<Response> {
  const url = new URL(req.url)
  const q = url.searchParams
  const route = `${req.method} ${url.pathname}`
  if (route === 'GET /health') return json({ ok: true })
  if (route === 'GET /conversations') return json({ conversations: chat.conversations(q.get('as') ?? undefined) })
  if (route === 'GET /messages') return read(chat, q)
  if (req.method !== 'POST') return json({ error: `no route ${route}` }, 404)
  let body: Record<string, unknown>
  try {
    const parsed: unknown = await req.json()
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object')
    body = parsed as Record<string, unknown>
  } catch { return json({ error: 'the body must be a JSON object' }, 400) }
  const as = str(body.as) ?? ''
  if (route === 'POST /messages') {
    return answer(chat.userPost(as, str(body.text) ?? '', { to: str(body.to), threadOn: str(body.thread_on), replyTo: str(body.reply_to) }), m => ({ id: m.id, in: m.in, cursor: m.rev }))
  }
  if (route === 'POST /click') return answer(chat.userClick(as, str(body.message) ?? '', str(body.button) ?? ''), () => ({ ok: true }))
  if (route === 'POST /react') return answer(chat.userReact(as, str(body.message) ?? '', str(body.emoji) ?? ''), () => ({ ok: true }))
  return json({ error: `no route ${route}` }, 404)
}

async function read(chat: LocalGateway, q: URLSearchParams): Promise<Response> {
  const conv = q.get('in') ?? ''
  const as = q.get('as')
  if (!chat.conversations().some(c => c.id === conv)) return json({ error: `no conversation ${conv}` }, 404)
  if (as !== null && !chat.mayRead(as, conv)) return json({ error: `${as} is not in ${conv}` }, 403)
  const id = q.get('id')
  if (id !== null) {
    const m = chat.live(id)
    return m && m.in === conv ? json({ messages: [m], cursor: m.rev }) : json({ error: `no message ${id} in ${conv}` }, 404)
  }
  const since = Number(q.get('since') ?? 0) || 0
  const deadline = Date.now() + Math.min(Number(q.get('wait') ?? 0) || 0, MAX_WAIT_S) * 1000
  let changed = chat.changes(conv, since)
  while (changed.length === 0 && Date.now() < deadline) {
    await chat.nextChange(deadline - Date.now())
    changed = chat.changes(conv, since)
  }
  return json({ messages: changed, cursor: changed.at(-1)?.rev ?? since })
}
