// The server behind the web page: the board, starting a session, writing to one, and live events. It listens on 127.0.0.1 only, and any
// request from the operator's own machine is theirs (no login). What it must refuse is another website open in their browser.

import type { PageLink } from '../gateways/gateway.js'
import { gateway, DEFAULT_SESSION_CHANNEL } from '../infra/config.js'
import { readClaudeStatus } from '../engines/claude-status.js'
import { heardIn } from '../sessions/access.js'
import { resolveEngine } from '../sessions/engine-instances.js'
import { mainTmux } from '../sessions/main.js'
import { registry, threadRegistry } from '../sessions/registry.js'
import { routeThreadId } from '../sessions/thread-route.js'
import type { BoardResponse, ChatResponse, PageEvent } from '../shared/web-api.js'
import { homeBoardFor } from './dashboard.js'
import { runHomeSpawnAction } from './home-actions.js'
import { chatOf, type ChatRecord } from './web-chat.js'

/** The most sessions the board reads; the rest are counted. */
const BOARD_SESSIONS = 60

/**
 * The sessions that may have spoken in a thread: its own, oldest first, and main, which is in no thread's history but gets a message
 * no session is there for, and answers it there. Main's own chat is main alone.
 */
export function sessionsOf(thread: string): ChatRecord[] {
  // ponytail: main's current session only, so what an earlier main said elsewhere is lost on a main restart.
  const main: ChatRecord = { sessionId: 'main', tmuxName: 'main', engine: 'claude', claudeSessionId: readClaudeStatus(mainTmux())?.sessionId, startedAt: 0 }
  if (thread === DEFAULT_SESSION_CHANNEL) return [main]
  const own = (threadRegistry.get(thread)?.sessionHistory ?? []).map(h => ({ ...h, claudeSessionId: h.claudeSessionId ?? registry.get(h.sessionId)?.claudeSessionId }))
  return [...own, { ...main, visitor: true }]
}

const liveDeps = {
  board: async (): Promise<BoardResponse> => ({
    board: await homeBoardFor('', true, BOARD_SESSIONS),
    threads: Object.fromEntries([...registry.values()].map(s => [s.sessionId, routeThreadId(s) ?? s.threadId])),
    mainThread: DEFAULT_SESSION_CHANNEL,
  }),
  spawn: runHomeSpawnAction,
  isThreadId: (id: string): boolean => gateway.isThreadId(id),
  chat: (thread: string): ChatResponse => chatOf(thread, sessionsOf(thread), resolveEngine),
  /** Whether a message from this user would be heard at all: false with no operator, or with `[gateways.web] off`. */
  takes: (thread: string, user: string): boolean => heardIn({ isDM: true, channelId: thread, parentChannelId: null }, user),
}

const refuse = (status: number, error: string): Response => Response.json({ error }, { status })

/** Why a request is another website's doing, or undefined. No Origin (curl, an agent) is not a browser's cross-site write. */
export function crossSite(req: Request): string | undefined {
  const host = req.headers.get('host') ?? ''
  const name = host.replace(/:\d+$/, '')
  // A hostile page can point its own name at 127.0.0.1; the Host it then sends is still its own.
  if (name !== 'localhost' && name !== '127.0.0.1' && !name.endsWith('.ts.net')) return `host "${host}" is not this machine`
  if (req.method === 'GET') return undefined
  const origin = req.headers.get('origin')
  if (origin !== null && origin.replace(/^https?:\/\//, '') !== host) return `origin "${origin}" is not this page`
  // A form on another site can post text without asking first; it cannot post JSON.
  if (!req.headers.get('content-type')?.startsWith('application/json')) return 'a write takes application/json'
  return undefined
}

/** The strings at `names` in a JSON body, each non-blank; undefined when the body is anything else. */
async function fields<K extends string>(req: Request, ...names: K[]): Promise<Record<K, string> | undefined> {
  const body: unknown = await req.json().catch(() => undefined)
  const ok = typeof body === 'object' && body !== null && names.every(n => typeof (body as Record<string, unknown>)[n] === 'string' && (body as Record<K, string>)[n].trim())
  return ok ? body as Record<K, string> : undefined
}

/** `html` is the page (web/build.ts), built before the server starts so that a page that does not build stops the boot. */
export function startWebServer(page: PageLink, port: number, html: string, deps: typeof liveDeps = liveDeps): { port: number; stop(): void } {
  const streams = new Set<ReadableStreamDefaultController<string>>()
  const unlisten = page.listen((event: PageEvent) => { for (const s of streams) s.enqueue(`data: ${JSON.stringify(event)}\n\n`) })
  // ponytail: in memory and never pruned; a restart forgets, so a send retried across one is sent twice.
  const sent = new Map<string, string>()

  const events = (): Response => {
    let stream: ReadableStreamDefaultController<string>
    return new Response(new ReadableStream<string>({
      start(c) { stream = c; streams.add(c); c.enqueue(': connected\n\n') },
      cancel() { streams.delete(stream) },
    }), { headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-store' } })
  }

  async function answer(req: Request): Promise<Response> {
    const why = crossSite(req)
    if (why) return refuse(403, why)
    const route = `${req.method} ${new URL(req.url).pathname}`
    if (route === 'GET /') return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } })
    if (route === 'GET /api/board') return Response.json(await deps.board())
    if (route === 'GET /api/events') return events()
    if (route === 'POST /api/sessions') {
      const body = await fields(req, 'topic')
      if (!body) return refuse(400, 'send {"topic": "..."}')
      const started = await deps.spawn(body.topic, page.operator())
      return 'error' in started ? refuse(422, started.error) : Response.json(started)
    }
    const chat = /^(GET|POST) \/api\/chats\/([^/]+)(\/messages)?$/.exec(route)
    if (!chat || (chat[1] === 'POST') !== !!chat[3]) return refuse(404, 'no such path')
    const thread = chat[2]!
    if (!deps.isThreadId(thread)) return refuse(404, `${thread} is not a chat`)
    if (chat[1] === 'GET') return Response.json(deps.chat(thread))
    const body = await fields(req, 'key', 'text')
    if (!body) return refuse(400, 'send {"key": "...", "text": "..."}')
    if (!sent.has(body.key) && !deps.takes(thread, page.operator())) return refuse(409, 'hydra is not taking messages: no web operator, or [gateways.web] is off')
    // Nothing is awaited between the read and the write, so two sends of one key cannot both pass.
    const id = sent.get(body.key) ?? page.post(thread, body.text)
    sent.set(body.key, id)
    return Response.json({ id })
  }

  const server = Bun.serve({
    hostname: '127.0.0.1',
    port,
    // Off, so an error never answers with a page that shows source code.
    development: false,
    fetch(req, server) {
      // An event stream is quiet for as long as nothing happens.
      server.timeout(req, 0)
      return answer(req)
    },
  })
  return { port: server.port!, stop: () => { unlisten(); void server.stop(true) } }
}
