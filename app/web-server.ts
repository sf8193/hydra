// The server behind the web page: the board, starting a session, writing to one, and live events. It listens on 127.0.0.1 only, on two
// doors: any request from the operator's own machine is theirs (no login), and one forwarded from another device must name
// this machine and carry their Tailscale login from a listed device. What the first must refuse is another website open in their browser.

import { runPosts } from './protocol/run-posts.js'
import type { PageLink } from '../gateways/gateway.js'
import { gateway, DEFAULT_SESSION_CHANNEL, STATE_DIR } from '../infra/config.js'
import { heardIn } from '../sessions/access.js'
import { resolveEngine } from '../sessions/engine-instances.js'
import type { ChatMessage } from '../shared/chat-entry.js'
import type { BoardResponse, ChatResponse, EndedResponse, PageEvent, PostRequest } from '../shared/web-api.js'
import { CHAT_KEPT_DAYS, HEARD_MS, MAX_ATTACHMENT_BYTES } from '../shared/constants.js'
import { areWaiting, named, pruneWebFiles, saveWaiting } from '../infra/web-files.js'
import { fileResponse, postRequest } from './web-files.js'
import { homeBoardFor } from './dashboard.js'
import { homeStatusAction } from '../infra/home-status.js'
import { COPIES } from '../shared/web-hydras.js'
import { DEFAULT_LAYOUT } from '../shared/home-layout.js'
import type { BoardSession, HomeBoard } from '../shared/home-board.js'
import { emojiOfName } from '../sessions/anchor-state.js'
import { endedSessions } from '../sessions/ended-sessions.js'
import { join } from 'path'
import { DESTROY_RE, HEALTH_RE, LIST_RE, PEEK_RE, USAGE_RE, COMMANDS_RE, KILL_RE, RESTART_RE, RESUME_RE, THREAD_KILL_RE } from './command-patterns.js'
import { RESPAWN_RE } from '../infra/recovery-selection.js'
import { untilKilled } from './lifecycle/kill.js'
import { recovering, reviveThreadForDelivery } from './recovery.js'
import { registry, threadRegistry } from '../sessions/registry.js'
import { withTargetLock } from '../sessions/specialists.js'
import { on } from '../infra/event-bus.js'
import { fixSession, runHomeSpawnAction } from './home-actions.js'
import { mainDownSince, restartMain, withMain } from './main-down.js'
import { nowDate, nowMs } from '../shared/clock.js'
import { chatOf, conversationOf, withRunPosts } from './web-chat.js'
import { answeredLater, readQuiet } from '../infra/web-quiet.js'
import { quietRoute } from './web-quiet.js'
import { actOn, actRequest, cardLines, openCardsByThread } from './web-act.js'
import { mergeAsks, mergeCards, prState } from './web-merge.js'
import { changesSince, fleetNow } from './web-fleet.js'
import { webSettings } from './web-settings.js'
import { startRequest } from './spawn-models.js'
import { decisionsOf } from './web-decisions.js'
import { alertsFile, startAlerts } from './web-alerts.js'
import { overtaken, sentOnce } from './web-sends.js'
import { daemonPastOrphanGrace } from '../sessions/occupancy.js'
import { ICON, MANIFEST, WORKER, withHydras } from '../web/build.js'
import { panelOf, screenOf } from './web-panel.js'
import { interruptTurn, workingIn } from './web-interrupt.js'
import { keysRequest, typeKeys } from './session-keys.js'
import { boardThreads, chatState, crashedSessions, endedTurns, noteConversations, ownThreads, sessionsOf, startingSessions, taskOf, withInFlight } from './web-sessions.js'

/** The most sessions the board reads; the rest are counted. */
const BOARD_SESSIONS = 60
/** How often each running session's conversation id is noted. */
const NOTE_CONVERSATIONS_MS = 10_000
/** How soon an open page hears that a turn ended. Only looked for while a page is open. */
const TURN_END_MS = 2_000
/** Far above any message a person types. */
const MAX_BODY_BYTES = 1024 * 1024
/** A page this many events behind is dropped: it reconnects and reads again. */
const MAX_UNREAD_EVENTS = 500

/**
 * Commands that need no session brought back: they act on the ended one, which they would then find running, or ask hydra itself. No
 * pattern that ordinary words match ("review my changes", "recover the file") is here: those are for the session.
 */
const NO_SESSION_COMMANDS = [RESPAWN_RE, RESUME_RE, THREAD_KILL_RE, DESTROY_RE, PEEK_RE, LIST_RE, HEALTH_RE, RESTART_RE, USAGE_RE, COMMANDS_RE, KILL_RE]

/** A button only where it does something: the board calls a Blocked row actionable, and it has no action (as Slack's Home reads it). */
export const withRealButtons = (board: HomeBoard): HomeBoard => {
  const each = (s: BoardSession): BoardSession => ({ ...s, status: { ...s.status, actionable: s.status.actionable && !!homeStatusAction(s.status.state) }, ...(s.children && { children: s.children.map(each) }) })
  return { ...board, sessions: board.sessions.map(each) }
}

export const liveDeps = {
  endedTurns,
  alertsFile: alertsFile(STATE_DIR),
  sentFile: join(STATE_DIR, 'web-sent.json'),
  settled: () => daemonPastOrphanGrace() && !recovering(),
  conversationOf: (thread: string, session: string): string | undefined =>
    conversationOf(registry.get(session) ?? {}) ?? conversationOf(threadRegistry.get(thread)?.sessionHistory.findLast(h => h.sessionId === session) ?? {}),
  lastIn: (thread: string): string | undefined => threadRegistry.get(thread)?.sessionHistory.at(-1)?.sessionId,
  mainDownSince,
  board: async (): Promise<BoardResponse> => { const threads = boardThreads(); const res = withMain({
    board: withInFlight(withRealButtons(await homeBoardFor('', true, BOARD_SESSIONS, DEFAULT_LAYOUT))),
    own: ownThreads(),
    crashed: crashedSessions(),
    cards: openCardsByThread(),
    quiet: readQuiet(),
    threads,
    mainThread: DEFAULT_SESSION_CHANNEL,
    starting: startingSessions(),
  }); return { ...res, merges: mergeAsks(res.board, res.threads) } },
  starting: startingSessions,
  spawn: runHomeSpawnAction,
  fix: (id: string, shown: string, user: string) => id === 'main' ? restartMain() : fixSession(id, shown, user),
  ended: (q: string): EndedResponse => ({
    sessions: endedSessions(CHAT_KEPT_DAYS, undefined, undefined, s => `${s.name} ${s.description}`.toLowerCase().includes(q.toLowerCase()))
      .map(s => ({ name: s.name, emoji: emojiOfName(s.name), description: s.description, thread: s.thread_id, endedAt: s.ended_at })),
  }),
  act: actOn,
  /** `chat`: the page's read of a chat, which also holds sent messages no log has yet. */
  decisions: (chat: (thread: string) => ChatResponse) => decisionsOf(thread => chat(thread).messages),
  isThreadId: (id: string): boolean => gateway.isThreadId(id),
  chat: (thread: string, pending: Map<string, ChatMessage>): ChatResponse => {
    const read = withRunPosts(chatOf(thread, sessionsOf(thread), resolveEngine, taskOf(thread), pending), runPosts(thread))
    return { ...read, notices: [...read.notices, ...cardLines(thread)], ...(chatState(thread) === 'ended' && { ended: true as const }) }
  },
  /** Brings the chat's session back where it has to be before `text` can reach it; a string says why it can't be. */
  revive: async (thread: string, user: string, text: string): Promise<string | undefined> => {
    // A session being killed still looks live: a message would be lost with it, and `respawn` refused for it.
    if (!await untilKilled(registry.getByThread(thread) ?? '')) return 'the session is still ending; send it again in a moment'
    if (chatState(thread) === 'live' || NO_SESSION_COMMANDS.some(command => command.test(text))) return undefined
    const revived = await reviveThreadForDelivery(thread, user)
    if (!revived.ok) return revived.reason
    return chatState(thread) === 'live' ? undefined : 'the session came back and ended again at once'
  },
  /** Whether a message from this user would be heard at all: false with no operator, or with `[gateways.web] off`. */
  takes: (user: string): boolean => heardIn({ isDM: true, channelId: DEFAULT_SESSION_CHANNEL, parentChannelId: null }, user),
}

const UNHEARD = 'hydra is not taking messages: no web operator, or [gateways.web] is off'
/** The writes taken while `[gateways.web]` is off: a restart, which may be what mends it, and the phone's alert address, which every open of the app sends. */
const OPEN_WHILE_OFF: ReadonlySet<string> = new Set(['POST /api/settings/restart', 'POST /api/push'])

const refuse = (status: number, error: string): Response => Response.json({ error }, { status })

/** The second door, where every request is from another device: who may pass, and what this machine is called. */
export type RemoteDoor = { port: number; login: () => string | undefined; devices: () => readonly string[]; machine: () => Promise<string | undefined>
  /** The other hydras' pages it also answers, by origin. */
  pages: () => readonly string[]
  /** The other hydras its own page shows, by name. */
  hydras: Readonly<Record<string, string>> }

/**
 * Why the door a request came in by does not take it, or undefined. The door decides what a request is, never what it says of itself:
 * another device can send any Host.
 */
async function notHere(req: Request, remote: RemoteDoor | undefined): Promise<string | undefined> {
  const host = (req.headers.get('host') ?? '').toLowerCase()
  const name = host.replace(/:\d+$/, ''), wrong = `host "${host}" is not this machine`
  if (!remote) {
    // Serve adds these to all it forwards, so one pointed here by mistake gets nothing in, whatever Host it carries.
    if ([...req.headers.keys()].some(k => k === 'x-forwarded-for' || k.startsWith('tailscale-'))) return 'this was forwarded from another device'
    // A hostile page can point its own name at 127.0.0.1; the Host it then sends is still its own.
    return name === 'localhost' || name === '127.0.0.1' ? undefined : wrong
  }
  const machine = await remote.machine()
  if (!machine) return 'tailscale has not said what this machine is called'
  if (name !== machine) return wrong
  return mayEnter(req, remote)
}

/** Whether the operator's login and a listed device sent it; asked again for a stream that is still open. */
function mayEnter(req: Request, remote: RemoteDoor): string | undefined {
  // Serve sets both itself, replacing what a client sent; a tagged device gets no login.
  const login = remote.login()?.toLowerCase()
  if (!login || req.headers.get('tailscale-user-login')?.toLowerCase() !== login) return 'this hydra is not yours'
  // A second address in the header matches no listed one.
  return remote.devices().includes(req.headers.get('x-forwarded-for') ?? '') ? undefined : 'this device is not on the list'
}

/** Drops the page and what it read, of the other hydras it shows too, which a device off the list must not open again. What it never sent stays: those are the operator's words. */
const NOT_YOURS = `<!doctype html><meta name="viewport" content="width=device-width"><p>This hydra isn't yours.</p><script>
for (const k of Object.keys(localStorage)) if (${COPIES}.test(k)) localStorage.removeItem(k)
self.caches?.keys().then(all => all.forEach(k => caches.delete(k)))
</script>`

/** A line for a refused device, at most once a minute each: it retries by itself, and a stranger can ask without end. */
const REFUSAL_EVERY_MS = 60_000
const refusedAt = new Map<string, number>()
function noteRefusal(from: string, why: string): void {
  if (nowMs() - (refusedAt.get(from) ?? -Infinity) < REFUSAL_EVERY_MS) return
  if (refusedAt.size > 100) refusedAt.clear()   // only something on this Mac can make up addresses
  refusedAt.set(from, nowMs())
  process.stderr.write(`daemon: web: refused ${from.slice(0, 80)}: ${why.slice(0, 200)}\n`)
}

/** The chat a file is being sent to; undefined for any other request. */
const uploadTo = (req: Request): string | undefined => req.method === 'POST' ? /^\/api\/chats\/([^/]+)\/files$/.exec(URL.parse(req.url)?.pathname ?? '')?.[1] : undefined

/** The listed page of another hydra a request came from. It says nothing of whether its device may come in. */
const otherPage = (req: Request, door: RemoteDoor | undefined): string | undefined => door?.pages().find(p => p === req.headers.get('origin'))

/** Why a request is another website's doing, or undefined. No Origin (curl, an agent) is not a browser's cross-site write. `page`: a listed one it came from. */
export function crossSite(req: Request, page?: string): string | undefined {
  const host = req.headers.get('host') ?? ''
  const origin = req.headers.get('origin')
  if (origin !== null && origin !== page && origin.replace(/^https?:\/\//, '') !== host) return `origin "${origin}" is not this page`
  if (req.method === 'GET') return undefined
  // A form on another site can post text without asking first; it can post neither of these.
  const takes = uploadTo(req) ? 'application/octet-stream' : 'application/json'
  if (!req.headers.get('content-type')?.startsWith(takes)) return `a write takes ${takes}`
  return undefined
}

/** The strings at `names` in a JSON body, each non-blank; undefined when the body is anything else. */
async function fields<K extends string>(req: Request, ...names: K[]): Promise<Record<K, string> | undefined> {
  const body: unknown = await req.json().catch(() => undefined)
  const ok = typeof body === 'object' && body !== null && names.every(n => typeof (body as Record<string, unknown>)[n] === 'string' && (body as Record<K, string>)[n].trim())
  return ok ? body as Record<K, string> : undefined
}

/** `html` is the page (web/build.ts), built before the server starts so that a page that does not build stops the boot. */
export function startWebServer(page: PageLink, port: number, html: string, deps: typeof liveDeps = liveDeps, remote?: RemoteDoor): { port: number; remotePort?: number; stop(): void } {
  // Only a device on the network can reach the others, so this Mac's own address shows this hydra alone.
  const served = { local: html, remote: withHydras(html, remote?.hydras ?? {}) }
  const markOf = (html: string) => /<meta name="hydra-page" content="(\w+)">/.exec(html)?.[1]
  const streams = new Set<ReadableStreamDefaultController<string>>()
  /** The device each stream goes to. A page holds one only while it is on screen (web/live.ts). */
  const deviceOf = new WeakMap<ReadableStreamDefaultController<string>, string>()
  /** When each device last made an `/api/` request with this hydra on its screen, ms; and those that show another hydra. */
  const heard = new Map<string, number>(), behind = new Set<string>()
  /** For a stream from another device: whether it may still be told anything. */
  const stillAllowed = new WeakMap<ReadableStreamDefaultController<string>, () => boolean>()
  // Only where a phone can come in. A file that cannot be read costs the alerts, not the page.
  let alerts: ReturnType<typeof startAlerts> | undefined
  const lastHeard = (device: string) => heard.get(device) ?? 0
  const onScreen = (device: string) => !behind.has(device) && nowMs() - lastHeard(device) < HEARD_MS && [...streams].some(s => deviceOf.get(s) === device)
  try { alerts = remote && startAlerts({ file: deps.alertsFile, board: deps.board, devices: () => remote.devices(), machine: remote.machine, pages: remote.pages, onScreen, lastHeard }) } catch (err) {
    process.stderr.write(`daemon: web: no alerts: ${err instanceof Error ? err.message : err}\n`)
  }
  const tell = (event: PageEvent): void => {
    // A session getting stuck changes the board with no page open (the dashboard's status check).
    if (event.type === 'board') void alerts?.look()
    for (const s of streams) {
      if (stillAllowed.get(s)?.() === false) { streams.delete(s); s.close(); continue }
      s.enqueue(`data: ${JSON.stringify(event)}\n\n`)
      if (s.desiredSize! <= 0) { streams.delete(s); s.close() }
    }
  }
  const unlisten = page.listen(tell)
  const settings = webSettings(remote?.hydras, remote?.machine ?? (async () => undefined))
  pruneWebFiles()
  const noting = setInterval(noteConversations, NOTE_CONVERSATIONS_MS)
  const turns = new Map<string, number>()
  let starting = '', mainDown = false
  const watching = setInterval(() => {
    // Main going changes no board. Before the check for an open page: the phone's alert needs none.
    const down = deps.mainDownSince() !== undefined
    if (down !== mainDown) { mainDown = down; tell({ type: 'board' }) }
    if (!streams.size) return turns.clear()
    // A session that never connects stops being "starting" by the clock alone, which changes no board and so tells nobody.
    const now = deps.starting().join()
    if (now !== starting) { starting = now; tell({ type: 'board' }) }
    for (const thread of deps.endedTurns(turns)) tell({ type: 'reread', thread })
  }, TURN_END_MS)
  // A session that came or went changes what its chat says of itself.
  const reread = ({ threadId }: { threadId: string }) => tell({ type: 'reread', thread: threadId })
  const subscribed = [on('main:bridge-registered', () => tell({ type: 'board' }), 'web: main is back'), on('session:bridge-registered', reread, 'web: a chat has its session'), on('session:death', reread, 'web: a chat lost its session'),
    on('session:marked-dead', ({ sessionId }) => { const threadId = boardThreads()[sessionId]; if (threadId) reread({ threadId }) }, 'web: a chat\'s session crashed')]
  // The sends on their way, by chat and key, so a retry gets the same answer; `done` remembers those that went.
  const done = sentOnce(deps.sentFile)
  const sent = new Map<string, ReturnType<typeof deliver>>()
  const acted = new Map<string, Promise<string | undefined>>()
  // What the page sent, until a log holds it: a message waiting for a session, or taken by hydra as a command, is in none.
  // ponytail: in memory, so a restart shows a queued one only once it is delivered.
  const posted = new Map<string, Map<string, ChatMessage>>()
  const pendingIn = (thread: string) => posted.get(thread) ?? posted.set(thread, new Map()).get(thread)!
  /** Crashed session id → the session its first message brought back. Later messages for the crashed one go only there. */
  const broughtBack = new Map<string, string>()
  /** The page's key for each message it sent, by the message's id. */
  const keys = new Map<string, string>()
  /** The one way a chat is put together: for the page, a session's `fetch_messages` and Decisions. */
  const chatIn = (thread: string): ChatResponse => { const read = deps.chat(thread, pendingIn(thread)); return { ...read, messages: named(thread, read.messages) } }
  page.setChatReader(chatIn)
  const spawns = new Map<string, ReturnType<typeof deps.spawn>>()

  const events = (allowed?: () => boolean, device?: string | null): Response => {
    let stream: ReadableStreamDefaultController<string>
    return new Response(new ReadableStream<string>({
      start(c) { stream = c; streams.add(c); if (allowed) stillAllowed.set(c, allowed); if (device) deviceOf.set(c, device); c.enqueue(': connected\n\n') },
      cancel() { streams.delete(stream) },
    }, new CountQueuingStrategy({ highWaterMark: MAX_UNREAD_EVENTS })), { headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-store' } })
  }

  /** Another hydra's page may read what it is told, a refusal too: it tells one that will not have this device from one that is asleep. */
  async function answer(req: Request, door: RemoteDoor | undefined): Promise<Response> {
    const page = otherPage(req, door)
    const res = await answerTo(req, door, page)
    if (page) { res.headers.set('access-control-allow-origin', page); res.headers.append('vary', 'origin') }
    return res
  }

  async function answerTo(req: Request, door: RemoteDoor | undefined, from: string | undefined): Promise<Response> {
    const html = door ? served.remote : served.local
    const route = `${req.method} ${URL.parse(req.url)?.pathname ?? ''}`   // no Host, or a bad one, leaves no URL: checked all the same
    // No refusal of the device, so it says nothing: the page holds what it has and tries again.
    if (door && !await door.machine()) return new Response('tailscale has not said what this machine is called', { status: 503 })
    // First, so the page, a read, a write and the event stream all pass it.
    const stranger = await notHere(req, door)
    if (stranger && door) noteRefusal(req.headers.get('x-forwarded-for') || 'an unnamed device', stranger)
    if (stranger && door && route === 'GET /') return new Response(NOT_YOURS, { status: 403, headers: { 'content-type': 'text/html; charset=utf-8' } })
    // A browser asks before another page's write. Only a listed page's is answered; this hydra's own never asks.
    if (!stranger && from && req.method === 'OPTIONS') return new Response(null, { status: 204, headers: { 'access-control-allow-methods': 'GET, POST', 'access-control-allow-headers': 'content-type', 'access-control-max-age': '600' } })
    const why = stranger ?? crossSite(req, from)
    // `off`: this device may no longer come in, and the page clears what it kept.
    if (why) return Response.json({ error: why, ...(stranger && door && { off: true }) }, { status: 403 })
    if (door) {
      const device = req.headers.get('x-forwarded-for')!
      if (new URL(req.url).searchParams.has('behind')) behind.add(device)
      else if (route === 'GET /api/here' || route === 'GET /api/events') behind.delete(device)
      // The page itself is asked for before it can say which hydra it shows.
      if (!behind.has(device) && route.includes(' /api/')) heard.set(device, nowMs())
    }
    if (route === 'GET /api/here') return Response.json({})
    // Only a file may be larger; a body that does not say its size is not read.
    if (req.method !== 'GET' && !uploadTo(req) && !(Number(req.headers.get('content-length') ?? NaN) <= MAX_BODY_BYTES)) return refuse(413, 'it is too long')
    if (req.method === 'POST' && !OPEN_WHILE_OFF.has(route) && !deps.takes(page.operator())) return refuse(409, UNHEARD)
    // No other site may frame the page and steal clicks.
    if (route === 'GET /') return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': "frame-ancestors 'none'" } })
    if (route === 'GET /manifest.webmanifest') return new Response(MANIFEST, { headers: { 'content-type': 'application/manifest+json' } })
    if (route === 'GET /icon.png') return new Response(Bun.file(ICON))
    if (route === 'GET /sw.js') return new Response(Bun.file(WORKER), { headers: { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache' } })
    if (route === 'GET /api/board') return Response.json({ ...await deps.board(), page: markOf(html) })
    if (route === 'GET /api/events') return events(door && (() => mayEnter(req, door) === undefined && (!from || otherPage(req, door) !== undefined)), door && req.headers.get('x-forwarded-for'))
    if (route === 'GET /api/push') return alerts ? Response.json({ key: alerts.publicKey }) : refuse(404, 'no alerts here')
    if (route === 'POST /api/push') {
      // The device's own address comes with the request, so only one from another device can ask.
      if (!door || !alerts) return refuse(403, 'alerts are turned on from the phone')
      const why = alerts.subscribe(await req.json().catch(() => undefined), req.headers.get('x-forwarded-for')!, from)
      return why === undefined ? Response.json({}) : refuse(400, why)
    }
    if (route === 'POST /api/push/test') {
      if (!door || !alerts) return refuse(403, 'alerts are tested from the phone')
      const why = await alerts.test(req.headers.get('x-forwarded-for')!)
      return why === undefined ? Response.json({}) : refuse(409, why)
    }
    const setting = await settings(route, req, from)
    if (setting) return setting
    if (route === 'GET /api/fleet') return Response.json(fleetNow())
    if (route === 'GET /api/since') { const q = new URL(req.url).searchParams; return Response.json(changesSince(Number(q.get('from') || NaN))) }
    if (route === 'GET /api/ended') return Response.json(deps.ended(new URL(req.url).searchParams.get('q') ?? ''))
    if (route === 'POST /api/quiet') return quietRoute(req, () => tell({ type: 'board' }))
    if (route === 'GET /api/decisions') return Response.json(await deps.decisions(chatIn))
    const fix = /^POST \/api\/sessions\/([^/]+)\/fix$/.exec(route)
    if (fix) {
      const body = await fields(req, 'shown')
      if (!body) return refuse(400, 'send {"shown": "..."}')
      const why = await deps.fix(fix[1]!, body.shown, page.operator())
      return why === undefined ? Response.json({}) : refuse(409, why)
    }
    if (route === 'POST /api/sessions') {
      const body = await fields(req, 'key', 'topic')
      if (!body) return refuse(400, 'send {"key": "...", "topic": "..."}')
      const asked = startRequest(body.topic)
      if (typeof asked === 'string') return refuse(422, asked)
      if (!spawns.has(body.key)) spawns.set(body.key, deps.spawn(asked.topic, page.operator(), asked.picked))
      const started = await spawns.get(body.key)!
      if (!('error' in started)) return Response.json(started)
      spawns.delete(body.key)   // nothing started, so the same key may try again
      return refuse(422, started.error)
    }
    const interrupt = /^POST \/api\/chats\/([^/]+)\/interrupt$/.exec(route)
    if (interrupt) {
      const body = await fields(req, 'session')
      if (!body) return refuse(400, 'send {"session": "..."}')
      const why = await interruptTurn(interrupt[1]!, body.session)
      return why === undefined ? Response.json({}) : refuse(409, why)
    }
    const beside = /^GET \/api\/chats\/([^/]+)\/(panel|screen)$/.exec(route)
    if (beside) {
      const read = beside[2] === 'panel' ? panelOf(beside[1]!) : await screenOf(beside[1]!)
      if (!read) return refuse(404, 'no running session')
      return 'unread' in read ? refuse(503, read.unread) : Response.json(read)
    }
    const typing = /^POST \/api\/chats\/([^/]+)\/keys$/.exec(route)
    if (typing) {
      const body = keysRequest(await req.json().catch(() => undefined))
      if (!body) return refuse(400, 'send {"session": "..."} with "text" or "key"')
      const why = await typeKeys(typing[1]!, body)
      return why === undefined ? Response.json({}) : refuse(409, why)
    }
    const file = /^GET \/api\/chats\/([^/]+)\/files\/([^/]+)\/(\d+)$/.exec(route)
    if (file) return deps.isThreadId(file[1]!) && fileResponse(file[1]!, file[2]!, Number(file[3])) || refuse(404, 'no such file')
    const to = uploadTo(req)
    if (to) {
      if (!deps.isThreadId(to)) return refuse(404, `${to} is not a chat`)
      pruneWebFiles()
      return Response.json({ id: saveWaiting(new URL(req.url).searchParams.get('name') ?? '', new Uint8Array(await req.arrayBuffer())) })
    }
    const merges = /^GET \/api\/chats\/([^/]+)\/merge$/.exec(route)
    if (merges) { const pr = new URL(req.url).searchParams.get('pr'); return Response.json({ merges: pr === null ? await mergeCards(merges[1]!, { board: deps.board }) : await prState(pr) }) }
    const act = /^POST \/api\/chats\/([^/]+)\/act$/.exec(route)
    if (act) {
      const thread = act[1]!, body = actRequest(await req.json().catch(() => undefined))
      if (!body) return refuse(400, 'send {"key": "...", "act": {...}}')
      const key = `act ${thread} ${body.key}`
      let done = acted.get(key)
      if (!done) acted.set(key, done = deps.act(thread, body.act, page.operator(), { board: deps.board, say }))
      const why = await done
      if (why === undefined) return Response.json({})
      acted.delete(key)
      return refuse(409, why)
    }
    const chat = /^(GET|POST) \/api\/chats\/([^/]+)(\/messages)?$/.exec(route)
    if (!chat || (chat[1] === 'POST') !== !!chat[3]) return refuse(404, 'no such path')
    const thread = chat[2]!
    if (!deps.isThreadId(thread)) return refuse(404, `${thread} is not a chat`)
    if (chat[1] === 'GET') {
      const read = chatIn(thread)
      return Response.json({ ...read, working: await workingIn(thread), messages: read.messages.map(m => keys.has(m.id) ? { ...m, key: keys.get(m.id) } : m) })
    }
    const body = await postRequest(req)
    if (!body) return refuse(400, 'send {"key": "...", "text": "..."}, and "files" for any')
    const key = `${thread} ${body.key}`
    const before = done.get(key)
    if (before) return Response.json({ id: before })
    // Nothing is awaited between the read and the write, so two sends of one key cannot both pass.
    let answer = sent.get(key)
    if (!answer) {
      // One at a time, so they go in order. Its own key: the revive takes the thread's lock.
      answer = withTargetLock(`web-send ${thread}`, () => deliver(thread, body.key, body.text, body.files, body))
      sent.set(key, answer)
    }
    const outcome = await answer
    sent.delete(key)   // one that went is in `done`; any other may be tried again
    if (outcome !== 'later' && 'id' in outcome) return Response.json(outcome)
    if (outcome === 'later') return new Response('sessions are still coming back', { status: 503 })
    return refuse(409, outcome.refused)
  }

  async function deliver(thread: string, key: string, text: string, ids: readonly string[], written: Pick<PostRequest, 'session' | 'asks' | 'after'>): Promise<{ id: string } | { refused: string } | 'later'> {
    try {
      const crashed = typeof written.session === 'object' ? written.session.crashed : undefined
      const session = crashed === undefined ? written.session : broughtBack.get(crashed) ?? written.session
      const stale = session || written.asks?.length
        ? overtaken(await deps.board(), thread, { ...written, session }, deps, done.get(`${thread} ${written.after}`) !== undefined) : undefined
      if (stale) return stale === 'later' ? stale : { refused: stale.why }
      if (!areWaiting(ids)) return { refused: `a file is no longer here: it was sent already, or attached over ${CHAT_KEPT_DAYS} days ago` }
      // Asked again here and before the post: the gateway may go off while this waits.
      if (!deps.takes(page.operator())) return { refused: UNHEARD }
      const refused = await deps.revive(thread, page.operator(), text)
      if (refused !== undefined) return { refused }
      const revived = registry.getByThread(thread)
      if (crashed !== undefined && revived && revived !== crashed && !broughtBack.has(crashed)) broughtBack.set(crashed, revived)
      if (!deps.takes(page.operator())) return { refused: UNHEARD }
      const id = page.post(thread, text, key, ids)
      answeredLater(thread)
      // Before the next of this chat is checked, which may name it.
      done.put(`${thread} ${key}`, id)
      keys.set(id, key)
      pendingIn(thread).set(id, { id, at: nowDate().toISOString(), from: { who: 'operator' }, text, files: [] })
      return { id }
    } catch (err) {
      process.stderr.write(`web server: a message to ${thread} was not sent: ${err instanceof Error ? err.stack : err}\n`)
      return { refused: err instanceof Error ? err.message : String(err) }
    }
  }

  /** Says something in a chat as the operator, once a key: what a tapped act tells the session. */
  async function say(thread: string, key: string, text: string): Promise<void> {
    // Looked for inside the lock: two devices tapping at once tell it once.
    const said = await withTargetLock(`web-send ${thread}`, async () => done.get(`${thread} ${key}`) ? { id: '' } : deliver(thread, key, text, [], {}))
    if (said === 'later' || 'refused' in said) throw new Error(said === 'later' ? 'sessions are still coming back' : said.refused)
  }

  const listen = (port: number, door: RemoteDoor | undefined) => Bun.serve({
    hostname: '127.0.0.1',
    port,
    // Off, so an error never answers with a page that shows source code.
    development: false,
    maxRequestBodySize: MAX_ATTACHMENT_BYTES,
    fetch(req, server) {
      // An event stream is quiet for as long as nothing happens.
      server.timeout(req, 0)
      return answer(req, door)
    },
  })
  const server = listen(port, undefined)
  // A second door that cannot open costs the phone, not this Mac's page.
  let away: ReturnType<typeof listen> | undefined
  try { away = remote && listen(remote.port, remote) } catch (err) {
    process.stderr.write(`daemon: web: no second door on 127.0.0.1:${remote!.port}: ${err instanceof Error ? err.message : err}\n`)
  }
  return { port: server.port!, ...(away && { remotePort: away.port! }), stop: () => { alerts?.stop(); clearInterval(noting); clearInterval(watching); unlisten(); for (const off of subscribed) off(); void server.stop(true); void away?.stop(true) } }
}
