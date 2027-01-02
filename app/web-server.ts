// The server behind the web page: the board, starting a session, writing to one, and live events. It listens on 127.0.0.1 only, on two
// doors (web-door.ts says who comes in by each).

import { MAX_FILES, NEW_CHAT, previewAt } from '../shared/web-files.js'
import { runPosts } from './protocol/run-posts.js'
import type { PageLink } from '../gateways/gateway.js'
import { latestStatusEnabled, onHydraConfigLoad } from '../infra/hydra-config.js'
import { shownClosing } from './latest-status.js'
import { gateway, DEFAULT_SESSION_CHANNEL, STATE_DIR } from '../infra/config.js'
import { heardIn } from '../sessions/access.js'
import { resolveEngine } from '../sessions/engine-instances.js'
import { conversationIdOf } from '../sessions/conversation-id.js'
import type { ChatMessage } from '../shared/chat-entry.js'
import { MAX_VOICE_HINTS, MAX_VOICE_HINT_CHARS, type BoardResponse, type ChatResponse, type EndedResponse, type PageEvent, type SentFrom, type TranscribeResponse } from '../shared/web-api.js'
import { CHAT_KEPT_DAYS, MAX_ATTACHMENT_BYTES } from '../shared/constants.js'
import { dedupeHints, transcribeAudio, transcribeMaxBytes, transcribeTooLargeError, voiceConfigured } from '../infra/transcription.js'
import { areWaiting, named, pruneWebFiles, saveWaiting } from '../infra/web-files.js'
import { throughDoor, type RemoteDoor, type Visitor } from './web-door.js'
import { nowMs } from '../shared/clock.js'
import { nextWait } from '../shared/waits.js'
import { timed } from '../shared/loop-watch.js'
import { citedReader, fromThisComputer } from './web-cited.js'
import { fileResponse, isBinaryWrite, isTranscribe, postRequest, previewResponse, uploadTo, isFileIds } from './web-files.js'
import { homeBoardFor } from './dashboard.js'
import { homeStatusAction } from '../infra/home-status.js'
import { DEFAULT_LAYOUT } from '../shared/home-layout.js'
import type { BoardSession, HomeBoard } from '../shared/home-board.js'
import { emojiOfName } from '../sessions/anchor-state.js'
import { endedSessions } from '../sessions/ended-sessions.js'
import { dirname, join } from 'path'
import { DESTROY_RE, HEALTH_RE, LIST_RE, PEEK_RE, USAGE_RE, COMMANDS_RE, KILL_RE, RESTART_RE, RESUME_RE, THREAD_KILL_RE } from './command-patterns.js'
import { RESPAWN_RE } from '../infra/recovery-selection.js'
import { untilKilled } from './lifecycle/kill.js'
import { recovering, reviveThreadForDelivery } from './recovery.js'
import { registry, threadRegistry } from '../sessions/registry.js'
import { on } from '../infra/event-bus.js'
import { fixSession, runHomeSpawnAction } from './home-actions.js'
import { mainDownSince, restartMain, withMain } from './main-down.js'
import { chatOf, conversationOf, pageChatBefore, sliceChat, withRunPosts } from './web-chat.js'
import { readQuiet } from '../infra/web-quiet.js'
import { conversationsOf } from '../infra/conversations.js'
import { quietRoute } from './web-quiet.js'
import { actOn, actRequest, cardLines, openCardsByThread } from './web-act.js'
import { mergeAsks, mergeCards, prState } from './web-merge.js'
import { askedHeads } from './web-merge-heads.js'
import { changesSince, fleetNow } from './web-fleet.js'
import { pngWidth, readLook } from '../infra/web-look.js'
import { liveSettings, webSettings } from './web-settings.js'
import { webBrief } from './web-brief.js'
import { mermaidRoute } from './web-mermaid.js'
import { readReader } from '../infra/web-reader.js'
import { readerRoute } from './web-reader.js'
import { startRequest } from './spawn-models.js'
import { decisionsOf } from './web-decisions.js'
import { alertsFile, startAlerts } from './web-alerts.js'
import { oncePerKey, UNHEARD, webSends } from './web-sends.js'
import { openPages } from './web-streams.js'
import { daemonPastOrphanGrace } from '../sessions/occupancy.js'
import { choiceFile, framePolicy, iconFile, manifestOf, WORKER, withHydras, withLook } from '../web/build.js'
import { panelOf, screenOf } from './web-panel.js'
import { interruptTurn, workingIn } from './web-interrupt.js'
import { keysRequest, typeKeys } from './session-keys.js'
import { forkFrom } from './web-fork.js'
import { boardThreads, chatState, crashedSessions, endedTurns, foldersOf, grownLogs, noteConversations, ownThreads, runningChats, sessionsOf, startingSessions, taskOf, withGroups, setChatGroup, withInFlight, logTargets } from './web-sessions.js'
import { watchLogs } from './web-watch.js'

/** The most sessions the board reads; the rest are counted. */
const BOARD_SESSIONS = 60
/** How often each running session's conversation id is noted. */
const NOTE_CONVERSATIONS_MS = 10_000
/** How soon an open page hears that a turn ended. Only looked for while a page is open. */
export const TURN_END_MS = 2_000
/** Board changes this close together are read and pushed once. */
const BOARD_PUSH_MS = 100
/** Far above any message a person types. */
const MAX_BODY_BYTES = 1024 * 1024
const AUDIO_MIME_RE = /^(audio\/[a-z0-9.+-]+)(?:\s*;.*)?$/
const TRANSCRIBE_STATUS = { unconfigured: 503, too_large: 413, upstream: 502 } as const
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
  grownLogs,
  logTargets,
  alertsFile: alertsFile(STATE_DIR),
  look: () => readLook(STATE_DIR),
  sentFile: join(STATE_DIR, 'web-sent.json'),
  settled: () => daemonPastOrphanGrace() && !recovering(),
  conversationOf: (thread: string, session: string): string | undefined => {
    const live = registry.get(session)
    const hist = threadRegistry.get(thread)?.sessionHistory.findLast(h => h.sessionId === session)
    const engine = live?.engine ?? hist?.engine
    const rec = {
      sessionId: session,
      claudeSessionId: live?.claudeSessionId ?? hist?.claudeSessionId,
      codexThreadId: live?.codexThreadId ?? hist?.codexThreadId,
    }
    return (engine ? conversationIdOf({ engine, ...rec }, live) : undefined) ?? conversationsOf(session).at(-1)
  },
  lastIn: (thread: string): string | undefined => threadRegistry.get(thread)?.sessionHistory.at(-1)?.sessionId,
  mainDownSince,
  board: async (): Promise<BoardResponse> => { const threads = boardThreads(); const res = withMain({
    board: withGroups(withInFlight(withRealButtons(await homeBoardFor('', true, BOARD_SESSIONS, DEFAULT_LAYOUT)))),
    own: ownThreads(),
    crashed: crashedSessions(),
    cards: openCardsByThread(),
    quiet: readQuiet(),
    threads,
    mainThread: DEFAULT_SESSION_CHANNEL,
    starting: startingSessions(),
  }); return { ...res, ...(voiceConfigured() && { voice: true as const }), merges: mergeAsks(res.board, res.threads), askedIn: Object.fromEntries([...registry.values()].flatMap(s => s.progress?.askIds ? [[s.sessionId, s.progress.askIds]] : [])) } },
  starting: startingSessions,
  running: runningChats,
  folders: foldersOf,
  spawn: runHomeSpawnAction,
  fix: (id: string, shown: string, user: string) => id === 'main' ? restartMain() : fixSession(id, shown, user),
  ended: (q: string): EndedResponse => ({
    sessions: endedSessions(CHAT_KEPT_DAYS, undefined, undefined, s => `${s.name} ${s.description}`.toLowerCase().includes(q.toLowerCase()))
      .map(s => ({ name: s.name, emoji: emojiOfName(s.name), description: s.description, thread: s.thread_id, endedAt: s.ended_at })),
  }),
  act: actOn,
  forkFrom,
  setGroup: setChatGroup,
  /** `chat`: the page's read of a chat, which also holds sent messages no log has yet. */
  decisions: (chat: (thread: string) => ChatResponse) => decisionsOf(thread => chat(thread).messages),
  isThreadId: (id: string): boolean => gateway.isThreadId(id),
  chat: (thread: string, pending: Map<string, ChatMessage>): ChatResponse => {
    const record = threadRegistry.get(thread)
    const read = withRunPosts(chatOf(thread, sessionsOf(thread), resolveEngine, taskOf(thread), pending, latestStatusEnabled() ? (read, r) => shownClosing(thread, r.sessionId, r.visitor, read) : undefined, record?.formerThreadIds), runPosts(thread))
    const from = record?.forkedFrom, name = record?.sessionHistory[0]?.originFrom
    const origin = from && name ? [{ id: 'forked', at: new Date(0).toISOString(), text: `Forked from ${name}`, fork: { ...from, name } }] : []
    const wait = nextWait(record?.waits)
    return { ...read, notices: [...origin, ...read.notices, ...cardLines(thread)], ...(chatState(thread) === 'ended' && { ended: true as const }), ...(wait && { wait: { at: wait.at, why: wait.why } }) }
  },
  /** Brings the chat's session back where it has to be before `text` can reach it; a string says why it can't be. */
  revive: async (thread: string, user: string, text: string): Promise<string | undefined> => {
    // A session being killed still looks live: a message would be lost with it, and `respawn` refused for it.
    if (!await untilKilled(registry.getByThread(thread) ?? '')) return 'the session is still ending; send it again in a moment'
    if (chatState(thread) === 'live' || NO_SESSION_COMMANDS.some(command => command.test(text))) return undefined
    const revived = await reviveThreadForDelivery(thread, user)
    if (!revived.ok) return revived.failure.reason
    return chatState(thread) === 'live' ? undefined : 'the session came back and ended again at once'
  },
  /** Whether a message from this user would be heard at all: false with no operator, or with `[gateways.web] off`. */
  takes: (user: string): boolean => heardIn({ isDM: true, channelId: DEFAULT_SESSION_CHANNEL, parentChannelId: null }, user),
  transcribe: transcribeAudio,
}

/** The writes taken while `[gateways.web]` is off: a restart, which may be what mends it, the phone's alert address, which every open of the app sends, a spoken answer, which says so aloud, and a diagram to draw, which is only a read. */
const OPEN_WHILE_OFF: ReadonlySet<string> = new Set(['POST /api/settings/restart', 'POST /api/push', 'POST /api/brief/answer', 'POST /api/brief/tell', 'POST /api/mermaid'])

/** The methods a web request's loop-watch name may carry; any other is named `other`. */
const WEB_METHODS: ReadonlySet<string> = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'])

/** Smaller than this is not worth it. */
const COMPRESS_FROM_BYTES = 1024

/** The page and the JSON answers, gzipped for a browser that takes it: a phone reads a busy chat many times a minute. Never the event
 * stream, which would be held back, nor a file. */
export async function compressed(req: Request, res: Response): Promise<Response> {
  if (!/^(application\/json|text\/html)/.test(res.headers.get('content-type') ?? '') || res.headers.has('content-disposition') || !/\bgzip\b/.test(req.headers.get('accept-encoding') ?? '')) return res
  const body = new Uint8Array(await res.arrayBuffer())
  const headers = new Headers(res.headers)
  headers.append('vary', 'accept-encoding')
  if (body.length < COMPRESS_FROM_BYTES) return new Response(body, { status: res.status, headers })
  headers.set('content-encoding', 'gzip')
  return new Response(Bun.gzipSync(body), { status: res.status, headers })
}

const sentFrom = (req: Request): SentFrom => /iPhone|Android.+Mobile/.test(req.headers.get('user-agent') ?? '') ? 'phone' : 'computer'

const refuse = (status: number, error: string): Response => Response.json({ error }, { status })

async function transcribeRoute(req: Request, params: URLSearchParams, deps: Pick<typeof liveDeps, 'running' | 'transcribe'>): Promise<Response> {
  const mime = AUDIO_MIME_RE.exec((params.get('type') ?? '').trim().toLowerCase())?.[1]
  if (!mime) return refuse(400, 'invalid or missing audio MIME type')
  const rawLen = req.headers.get('content-length')?.trim() ?? ''
  if (!/^\d+$/.test(rawLen)) return refuse(411, 'content-length is required')
  const max = transcribeMaxBytes()
  if (Number(rawLen) > max) return refuse(413, transcribeTooLargeError(max))
  const bytes = new Uint8Array(await req.arrayBuffer())
  if (bytes.byteLength === 0) return refuse(400, 'audio is empty')
  const prefixHints = dedupeHints((params.get('hints') ?? '').split(',')).filter(h => [...h].length <= MAX_VOICE_HINT_CHARS).slice(0, MAX_VOICE_HINTS)
  // Pass caller hints separately so they precede both Home's [voice].hints and its active session names.
  const res = await deps.transcribe(bytes, 'voice', mime, { ...(prefixHints.length && { prefixHints }), hints: deps.running().map(c => c.name) })
  return res.ok ? Response.json({ text: res.text } satisfies TranscribeResponse) : refuse(TRANSCRIBE_STATUS[res.kind], res.error)
}

/** The strings at `names` in a JSON body, each non-blank; undefined when the body is anything else. */
async function fields<K extends string>(req: Request, ...names: K[]): Promise<Record<K, string> | undefined> {
  const body: unknown = await req.json().catch(() => undefined)
  const ok = typeof body === 'object' && body !== null && names.every(n => typeof (body as Record<string, unknown>)[n] === 'string' && (body as Record<K, string>)[n].trim())
  return ok ? body as Record<K, string> : undefined
}

/** The uploaded icon, else the built-in one's file. */
const iconOf = (uploaded: Buffer | undefined, file: string): Response => new Response(uploaded ? new Uint8Array(uploaded) : Bun.file(file), { headers: { 'content-type': 'image/png', 'x-content-type-options': 'nosniff' } })

/** `html` is the page (web/build.ts), built before the server starts so that a page that does not build stops the boot. */
export function startWebServer(page: PageLink, port: number, html: string, deps: typeof liveDeps = liveDeps, remote?: RemoteDoor): { port: number; remotePort?: number; stop(): void } {
  // Only a device on the network can reach the others, so this Mac's own address shows this hydra alone.
  const served = { local: html, remote: withHydras(html, remote?.hydras ?? {}) }
  const markOf = (html: string) => /<meta name="hydra-page" content="(\w+)">/.exec(html)?.[1]
  const pages = openPages()
  // Only where a phone can come in. A file that cannot be read costs the alerts, not the page.
  let alerts: ReturnType<typeof startAlerts> | undefined
  try { alerts = remote && startAlerts({ file: deps.alertsFile, board: deps.board, devices: () => remote.devices(), machine: remote.machine, pages: remote.pages, onScreen: pages.onScreen, lastHeard: pages.lastHeard, label: () => deps.look().name }) } catch (err) {
    process.stderr.write(`daemon: web: no alerts: ${err instanceof Error ? err.message : err}\n`)
  }
  const heads = askedHeads(join(dirname(deps.sentFile), 'web-merge-heads.json'), deps.board)
  void heads.note()
  let boardTimer: ReturnType<typeof setTimeout> | undefined, boardStale = false, stopped = false
  /** Pushes the board itself, one read at a time so an older one cannot land last. Without `page`: its mark differs by door, and a page
   * told the wrong one reloads. A read that fails sends the bare event, and the page asks. */
  const pushBoard = () => {
    boardTimer ??= setTimeout(async () => {
      // The last page may have gone while this waited.
      if (!pages.any()) return void (boardTimer = undefined)
      boardStale = false
      const data = await deps.board().then(({ page, ...board }) => board, () => undefined)
      boardTimer = undefined
      if (stopped) return
      pages.tell({ type: 'board', data })
      if (boardStale) pushBoard()
    }, BOARD_PUSH_MS)
  }
  const tell = (event: PageEvent): void => {
    if (stopped) return
    if (event.type !== 'board') return pages.tell(event)
    // A session getting stuck changes the board with no page open (the dashboard's status check).
    void alerts?.look(); void heads.note()
    if (!pages.any()) return
    boardStale = true
    pushBoard()
  }
  const unlisten = page.listen(tell)
  const settings = webSettings(remote?.hydras, remote?.machine ?? (async () => undefined), liveSettings, deps.look)
  pruneWebFiles()
  const noting = setInterval(noteConversations, NOTE_CONVERSATIONS_MS)
  const turns = new Map<string, number>(), logs = new Map<string, number>()
  let starting = '', mainDown = false
  const tellReread = (threads: string[]) => { for (const thread of new Set(threads)) tell({ type: 'reread', thread }) }
  // A watch and the timer look at the same sizes, so a growth is told once.
  const watched = watchLogs(target => tellReread(deps.grownLogs(logs, [target])))
  /** Notes each log's size before watching it: the first write after would otherwise only be noted. */
  const follow = (ended: string[] = []) => { const targets = deps.logTargets(); tellReread([...ended, ...deps.grownLogs(logs, targets)]); watched.sync(targets) }
  const watching = setInterval(() => {
    // Main going changes no board. Before the check for an open page: the phone's alert needs none.
    const down = deps.mainDownSince() !== undefined
    if (down !== mainDown) { mainDown = down; tell({ type: 'board' }) }
    if (!pages.any()) { turns.clear(); logs.clear(); watched.clear(); return }
    // A session that never connects stops being "starting" by the clock alone, which changes no board and so tells nobody.
    const now = deps.starting().join()
    if (now !== starting) { starting = now; tell({ type: 'board' }) }
    follow(deps.endedTurns(turns))
  }, TURN_END_MS)
  // A session that came or went changes what its chat says of itself.
  const reread = ({ threadId }: { threadId: string }) => tell({ type: 'reread', thread: threadId })
  const subscribed = [on('main:bridge-registered', () => tell({ type: 'board' }), 'web: main is back'), on('session:bridge-registered', ({ threadId }) => { if (pages.any()) follow([threadId]) }, 'web: a chat has its session'), on('session:death', reread, 'web: a chat lost its session'),
    on('session:marked-dead', ({ sessionId }) => { const threadId = boardThreads()[sessionId]; if (threadId) reread({ threadId }) }, 'web: a chat\'s session crashed'),
    on('waits:changed', reread, 'web: a chat\'s waits changed'),
    // Groups and [voice] live in hydra.toml, so an edit redraws them.
    onHydraConfigLoad(() => tell({ type: 'board' }))]
  const sends = webSends(page, deps)
  /** The one way a chat is put together: for the page, a session's `fetch_messages` and Decisions. */
  const chatIn = (thread: string): ChatResponse => { const read = deps.chat(thread, sends.pending(thread)); return { ...read, messages: named(thread, read.messages) } }
  page.setChatReader(chatIn)
  const cited = citedReader({ messages: thread => chatIn(thread).messages, folders: deps.folders })
  const starts = oncePerKey<Awaited<ReturnType<typeof deps.spawn>>>(started => 'error' in started)
  // A press keeps its key until it is answered, so one repeated after a lost connection gets the fork already made.
  const forks = oncePerKey<Awaited<ReturnType<typeof deps.forkFrom>>>(forked => 'error' in forked)
  /** The files of starts still running: they wait until one ends, and no second may take them. */
  const taken = new Set<string>()

  async function answer(req: Request, who: Visitor): Promise<Response> {
    const { device, from } = who
    const html = () => withLook(device === undefined ? served.local : served.remote, deps.look())
    const url = URL.parse(req.url)   // a bad port in the Host leaves none
    const route = `${req.method} ${url?.pathname ?? ''}`
    // A spoken brief is not the app on screen: alerts stay due.
    if (device !== undefined && url && !route.includes(' /api/brief')) pages.noteAsked(device, req.method, url)
    if (route === 'GET /api/here') return Response.json({})
    // Only a file or audio clip may be larger; a body that does not say its size is not read.
    if (req.method !== 'GET' && !isBinaryWrite(req) && !(Number(req.headers.get('content-length') ?? NaN) <= MAX_BODY_BYTES)) return refuse(413, 'it is too long')
    if (req.method === 'POST' && !OPEN_WHILE_OFF.has(route) && !deps.takes(page.operator())) return refuse(409, UNHEARD)
    // The door let this host in, so it is one of hydra's own names.
    if (route === 'GET /') return new Response(html(), { headers: { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': framePolicy(`${device === undefined ? 'http' : 'https'}://${req.headers.get('host')}`, device === undefined ? {} : remote?.hydras) } })
    if (route === 'GET /manifest.webmanifest') { const look = deps.look(), icon = look.icon(); return new Response(manifestOf({ ...look, iconSize: icon && pngWidth(icon) }), { headers: { 'content-type': 'application/manifest+json' } }) }
    if (req.method === 'GET' && url && iconFile(url.pathname)) { const look = deps.look(); return iconOf(look.icon(), iconFile(url.pathname, look.builtIn ?? undefined)!) }
    const choice = req.method === 'GET' && url ? choiceFile(url.pathname) : undefined
    if (choice) return iconOf(undefined, choice)
    if (route === 'GET /sw.js') return new Response(Bun.file(WORKER), { headers: { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache' } })
    if (route === 'GET /api/board') return Response.json({ ...await deps.board(), page: markOf(html()) })
    if (route === 'GET /api/events') { const stream = pages.open(who); follow(); return stream }
    if (route === 'GET /api/push') return alerts ? Response.json({ key: alerts.publicKey }) : refuse(404, 'no alerts here')
    if (route === 'POST /api/push') {
      // The device's own address comes with the request, so only one from another device can ask.
      if (device === undefined || !alerts) return refuse(403, 'alerts are turned on from the phone')
      const why = alerts.subscribe(await req.json().catch(() => undefined), device, from)
      return why === undefined ? Response.json({}) : refuse(400, why)
    }
    if (route === 'POST /api/push/test') {
      if (device === undefined || !alerts) return refuse(403, 'alerts are tested from the phone')
      const why = await alerts.test(device)
      return why === undefined ? Response.json({}) : refuse(409, why)
    }
    const spoken = await webBrief(route, req, { board: deps.board, isThreadId: deps.isThreadId, went: sends.went, send: (to, message) => sends.send(to, message, 'phone'), running: deps.running, chat: thread => chatIn(thread).messages, working: workingIn })
    if (spoken) return spoken
    const setting = await settings(route, req, from)
    if (setting) return setting
    if (route === 'GET /api/fleet') return Response.json(fleetNow())
    if (route === 'GET /api/since') { const q = new URL(req.url).searchParams; const to = q.get('to'); return Response.json(changesSince(Number(q.get('from') || NaN), to ? Number(to) : undefined, readReader().seen)) }
    if (route === 'GET /api/ended') return Response.json(deps.ended(new URL(req.url).searchParams.get('q') ?? ''))
    if (route === 'POST /api/mermaid') return mermaidRoute(req)
    if (route === 'POST /api/quiet') return quietRoute(req, () => tell({ type: 'board' }))
    if (route === 'GET /api/reader' || route === 'POST /api/reader') return readerRoute(req, () => tell({ type: 'reader' }))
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
      const files = (body as Record<string, unknown>).files ?? []
      if (!isFileIds(files)) return refuse(400, `"files" is up to ${MAX_FILES} ids of uploads`)
      // Looked for inside the once: a repeat of a start that went gets its answer, though its files have moved.
      const started = await starts(body.key, async () => {
        if (!areWaiting(files) || files.some(f => taken.has(f))) return { error: 'a file is gone, or another start has it, which may have worked: check for it, or remove the file and attach it again' }
        for (const f of files) taken.add(f)
        try { return await deps.spawn(asked.topic, page.operator(), asked.picked, files) } finally { for (const f of files) taken.delete(f) }
      })
      return 'error' in started ? refuse(422, started.error) : Response.json(started)
    }
    const fork = /^POST \/api\/chats\/([^/]+)\/fork$/.exec(route)
    if (fork) {
      const body = await fields(req, 'key', 'message')
      if (!body) return refuse(400, 'send {"key": "...", "message": "..."}')
      if (!deps.isThreadId(fork[1]!)) return refuse(404, `${fork[1]} is not a chat`)
      const forked = await forks(`${fork[1]} ${body.message} ${body.key}`, () => deps.forkFrom(fork[1]!, body.message, page.operator()))
      return 'error' in forked ? refuse(422, forked.error) : Response.json(forked)
    }
    const move = /^POST \/api\/chats\/([^/]+)\/group$/.exec(route)
    if (move) {
      const body = await req.json().catch(() => undefined) as { group?: unknown } | undefined
      const group = body?.group
      if (group !== null && (typeof group !== 'string' || !group.trim())) return refuse(400, 'send {"group": "<id>" | null}')
      const why = deps.setGroup(move[1]!, group === null ? null : group.trim())
      if (why) return refuse(why.status, why.error)
      tell({ type: 'board' })
      return Response.json({})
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
      const read = beside[2] === 'panel' ? panelOf(beside[1]!) : await screenOf(beside[1]!, url?.searchParams.get('session') ?? undefined)
      if (!read) return refuse(404, 'no running session')
      return 'unread' in read ? Response.json({ error: read.unread, ...('terminals' in read && { terminals: read.terminals }) }, { status: 503 }) : Response.json(read)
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
    const shown = req.method === 'GET' ? previewAt(url?.pathname ?? '') : undefined
    if (shown) return deps.isThreadId(shown[0]) && previewResponse(req, shown, device === undefined ? [] : remote?.pages() ?? []) || refuse(404, 'no such page')
    const names = /^GET \/api\/chats\/([^/]+)\/cited(?:\/([^/]+)\/(\d+))?$/.exec(route)
    if (names) {
      if (!deps.isThreadId(names[1]!)) return refuse(404, `${names[1]} is not a chat`)
      if (names[2] === undefined) return Response.json(await cited.list(names[1]!, nowMs()))
      const file = await cited.file(names[1]!, decodeURIComponent(names[2]), Number(names[3]), fromThisComputer(device))
      return 'refused' in file ? refuse(409, file.refused) : Response.json(file)
    }
    if (isTranscribe(req)) return transcribeRoute(req, url!.searchParams, deps)
    const to = uploadTo(req)
    if (to) {
      if (to !== NEW_CHAT && !deps.isThreadId(to)) return refuse(404, `${to} is not a chat`)
      pruneWebFiles()
      return Response.json({ id: saveWaiting(new URL(req.url).searchParams.get('name') ?? '', new Uint8Array(await req.arrayBuffer())) })
    }
    const merges = /^GET \/api\/chats\/([^/]+)\/merge$/.exec(route)
    if (merges) { const pr = new URL(req.url).searchParams.get('pr'); return Response.json({ merges: pr === null ? await mergeCards(merges[1]!, { board: deps.board, askedAt: heads.of }) : await prState(pr) }) }
    const act = /^POST \/api\/chats\/([^/]+)\/act$/.exec(route)
    if (act) {
      const body = actRequest(await req.json().catch(() => undefined))
      if (!body) return refuse(400, 'send {"key": "...", "act": {...}}')
      const why = await sends.act(act[1]!, body.key, body.act, sentFrom(req))
      return why === undefined ? Response.json({}) : refuse(409, why)
    }
    const chat = /^(GET|POST) \/api\/chats\/([^/]+)(\/messages)?$/.exec(route)
    if (!chat || (chat[1] === 'POST') !== !!chat[3]) return refuse(404, 'no such path')
    const thread = chat[2]!
    if (!deps.isThreadId(thread)) return refuse(404, `${thread} is not a chat`)
    if (chat[1] === 'GET') {
      // In this order, a turn that ends between the two reads is in the chat's `stopped`.
      const working = await workingIn(thread)
      const read = chatIn(thread)
      const full = { ...read, working, messages: read.messages.map(m => { const key = sends.keyOf(m.id); return key === undefined ? m : { ...m, key } }) }
      const params = new URL(req.url).searchParams
      const before = params.get('before')
      if (before !== null) {
        const page = pageChatBefore(full, before, params.get('limit'))
        return page ? Response.json(page) : refuse(410, 'message not found')
      }
      const out = sliceChat(full, params)
      return out ? Response.json(out) : new Response(null, { status: 304 })
    }
    const body = await postRequest(req)
    if (!body) return refuse(400, 'send {"key": "...", "text": "..."}, and "files" for any')
    const outcome = await sends.send(thread, body, sentFrom(req))
    if (outcome === 'later') return new Response('sessions are still coming back', { status: 503 })
    return 'id' in outcome ? Response.json(outcome) : refuse(409, outcome.refused)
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
      // Named by method, a fixed set, never by path: a path carries thread ids and session names.
      return timed(`web ${WEB_METHODS.has(req.method) ? req.method : 'other'}`, () => throughDoor(req, door, who => answer(req, who)).then(res => compressed(req, res)))
    },
  })
  const server = listen(port, undefined)
  // A second door that cannot open costs the phone, not this Mac's page.
  let away: ReturnType<typeof listen> | undefined
  try { away = remote && listen(remote.port, remote) } catch (err) {
    process.stderr.write(`daemon: web: no second door on 127.0.0.1:${remote!.port}: ${err instanceof Error ? err.message : err}\n`)
  }
  return { port: server.port!, ...(away && { remotePort: away.port! }), stop: () => { stopped = true; clearTimeout(boardTimer); watched.stop(); alerts?.stop(); clearInterval(noting); clearInterval(watching); unlisten(); for (const off of subscribed) off(); void server.stop(true); void away?.stop(true) } }
}
