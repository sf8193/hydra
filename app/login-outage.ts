// Login outage: an engine's login is one credential for every session of that engine on one machine, so when it lapses every session
// there that starts a turn stops on the same failure. This module turns those into one alert per engine and machine in the operator's
// main channel, renews the login from one session when the operator answers it, and then recovers the sessions whose
// turns were lost. It knows no engine: each supplies its LoginRenewal (engine-adapter), and engines without one are
// never part of an outage.
//
//   pane-probe ──lost(session)──▶ one alert per engine (edited as sessions are added)
//   operator says "login" in main ──▶ the engine's renew keys in one idle session ──▶ browser sign-in ──▶ Enter on success
//                                 ──▶ each other paused session: its lost message re-sent, or told in-session to continue
//
// With a fallback sign-in set up (LoginFallback: Claude's fallback token), a paused session is not held for a renewal: it is
// relaunched, and its launch takes the fallback (resumed where it can be, fresh where not), and one note in main says so.
// Main is not relaunched (the CLI starts it); nor is a session moved once already that stops again soon after: both alert as before.
// A session whose launch took the fallback or an API key (SessionInfo.signInVia) that stops has failed on that, not the login: it
// alerts, and the login is not marked lapsed. Once the login is back, every session on the fallback, moved or launched there, is relaunched
// onto it at a moment it is not in a turn, and one line in main names them.
//
// Why one renewal is enough (Claude, 2026-12-03): a session that never ran /login answered its next turn after another
// session's /login. The session that ran it retried its own failed turn; hydra checks that it did.
//
// State is in memory. After a daemon restart the probe finds the paused sessions again from their transcripts; their
// lost messages are no longer known, so those sessions are told to continue instead.

import { operatorIds } from '../sessions/access.js'
import { DEFAULT_SESSION_CHANNEL } from '../infra/config.js'
import { hosts } from '../infra/host/pool.js'
import { safeEdit, safeSend } from '../infra/util.js'
import { transport } from '../sessions/bridge-transport.js'
import { registry, type SessionInfo } from '../sessions/registry.js'
import { occupancy } from '../sessions/session-reachability.js'
import type { LoginFailedTurn, LoginFallback, LoginRenewal, SignInVia } from '../engines/engine-adapter.js'
import { nowDate, nowMs } from '../shared/clock.js'
import { LOCAL_HOST, type HostName } from '../shared/host-protocol.js'

// ---------------------------------------------------------------------------
// Seams
// ---------------------------------------------------------------------------

export type LoginOutageIO = {
  capturePaneTail: (tmuxName: string, lines: number) => Promise<string | null>
  // How long the pane has been quiet, in seconds; null when tmux cannot say.
  idleSeconds: (tmuxName: string) => Promise<number | null>
  sendKeys: (tmuxName: string, ...keys: string[]) => Promise<boolean>
  send: (channelId: string, text: string) => Promise<string[]>
  edit: (channelId: string, messageId: string, text: string) => Promise<void>
  findSession: (tmuxName: string) => SessionInfo | undefined
  loginFailedTurn: (p: PausedSession) => LoginFailedTurn | null
  redeliver: (sessionId: string, delivery: Delivery) => void
  // A notice delivered into the session itself (not its thread): a paused session does nothing until it gets one.
  notify: (sessionId: string, chatId: string, text: string) => void
  clearPendingReply: (sessionId: string, chatId: string) => void
  operator: () => string | undefined
  defaultChannel: () => string
  sleep: (ms: number) => Promise<void>
  now: () => number
  // Ends the session and starts it again in its thread (resume, else fork, else fresh); its launch chooses its sign-in anew. Onto
  // the login, it waits for a session in a turn or owing a reply: that one is refused as busy, to try again later.
  relaunch: (s: SessionRef, onto: 'fallback' | 'login') => Promise<SignInRelaunch>
  // The live sessions whose launch took the fallback and that have a fallback now (registry: SessionInfo.signInVia).
  onFallback: () => FallbackSession[]
}

/** A session in its thread, as a relaunch names it. */
export type SessionRef = { tmuxName: string; sessionId: string; threadId: string }
/** A session on the fallback, with its engine's login and fallback on its `host` (absent: local). */
export type FallbackSession = SessionRef & { login: LoginRenewal; fallback: LoginFallback; host?: HostName }

/**
 * Tagged failure union for a relaunch attempt (replacing overlapping optional flags).
 * - `busy`: still running and cannot relaunch right now; retry later.
 * - `not-started`: refused or failed before tearing down the session; do not retry as busy.
 * - `torn-down`: old session was torn down and no new session started; `dropped` notifications were discarded.
 * - `unconnected`: old session was torn down and a new launch started, but its bridge has not connected; `waiting` notifications remain queued.
 */
export type RelaunchFailure =
  | { kind: 'busy'; reason: string }
  | { kind: 'not-started'; reason: string }
  | { kind: 'torn-down'; reason: string; dropped: number }
  | { kind: 'unconnected'; reason: string; waiting: number }

/** What a relaunch for the sign-in did: which tier ran and the session it started, or a tagged failure. */
export type SignInRelaunch =
  | { ok: true; method: 'resumed' | 'forked' | 'respawned'; sessionId: string; tmuxName: string }
  | ({ ok: false } & RelaunchFailure)

/** A user message as the router delivered it, kept so a turn lost to the login can be delivered again. */
export type Delivery = { content: string; meta: Record<string, string> }

const live = (info: SessionInfo) => occupancy(info) !== 'dead'

/** What pane-probe lends this module: its pane, chat and session seams, so one fake in a probe test covers both. */
export type ProbeSeams = Pick<LoginOutageIO, 'capturePaneTail' | 'sendKeys' | 'send' | 'findSession' | 'defaultChannel' | 'now' | 'idleSeconds'> & Partial<Pick<LoginOutageIO, 'edit'>>

let probe: ProbeSeams | null = null

/** pane-probe owns tmux reads and keys; daemon.ts binds its seams here once, at start. */
export function bindProbeSeams(p: ProbeSeams): void { probe = p }

/**
 * The reply guard's two calls. reply-guard sits above pane-probe, which calls this module, so this module cannot
 * import it; daemon.ts passes them in at start. Unbound (tests), nothing is tracked.
 */
export type ReplyGuardSeams = {
  notePendingReply: (sessionId: string, meta: Record<string, string>) => void
  clearPendingReply: (sessionId: string, chatId: string) => void
}
let replyGuard: ReplyGuardSeams | null = null
export function bindReplyGuard(r: ReplyGuardSeams): void { replyGuard = r }

/** The relaunch lives with recovery, above this module; daemon.ts binds it at start. Unbound (tests), a relaunch reports it cannot. */
let relauncher: LoginOutageIO['relaunch'] | null = null
export function bindSignInRelaunch(fn: LoginOutageIO['relaunch']): void { relauncher = fn }

const defaultIO: LoginOutageIO = {
  capturePaneTail: (n, l) => probe ? probe.capturePaneTail(n, l) : Promise.resolve(null),
  sendKeys: (n, ...k) => probe ? probe.sendKeys(n, ...k) : Promise.resolve(false),
  idleSeconds: (n) => probe ? probe.idleSeconds(n) : Promise.resolve(null),
  send: (ch, text) => probe ? probe.send(ch, text) : safeSend(ch, text),
  // safeEdit bounds the text: an over-length edit is rejected whole (Discord 50035) and the alert would stop updating.
  edit: async (ch, id, text) => { if (probe?.edit) await probe.edit(ch, id, text); else await safeEdit(ch, id, text) },
  findSession: (tmuxName) => probe ? probe.findSession(tmuxName) : [...registry.values()].find(s => s.tmuxName === tmuxName && live(s)),
  loginFailedTurn: (p) => p.lostTurn(),
  notify: (sessionId, chatId, text) => transport.sendOrQueue(sessionId, {
    type: 'notification', content: text, deferUntilTurnComplete: true,
    meta: { chat_id: chatId, message_id: '', user: 'system', user_id: 'system', ts: nowDate().toISOString() },
  }),
  redeliver: (sessionId, d) => {
    transport.sendOrQueue(sessionId, { type: 'notification', again: true, content: d.content, allowPiggyback: true, deferUntilTurnComplete: true, meta: d.meta })
    replyGuard?.notePendingReply(sessionId, d.meta)
  },
  clearPendingReply: (sessionId, chatId) => replyGuard?.clearPendingReply(sessionId, chatId),
  operator: () => operatorIds()[0],
  defaultChannel: () => probe ? probe.defaultChannel() : DEFAULT_SESSION_CHANNEL,
  sleep: (ms) => new Promise(r => setTimeout(r, ms)),
  now: () => probe ? probe.now() : nowMs(),
  relaunch: (s, onto) => relauncher ? relauncher(s, onto) : Promise.resolve({ ok: false, kind: 'not-started', reason: 'no relaunch is bound' }),
  onFallback: () => [...registry.values()].flatMap(info => {
    const fallback = info.signInVia === 'fallback' && live(info) ? info.adapter.loginFallback?.(info) : null
    return fallback && info.adapter.login ? [{ tmuxName: info.tmuxName, sessionId: info.sessionId, threadId: info.threadId, login: info.adapter.login, fallback, host: hosts.nameOf(info) }] : []
  }),
}

let io: LoginOutageIO = defaultIO
export function _setLoginOutageIO(custom: Partial<LoginOutageIO>): void { io = { ...defaultIO, ...custom } }
export function _resetLoginOutageIO(): void { io = defaultIO }

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

/**
 * A session whose turn the login stopped. `sessionId` is 'main' for the main session. `login` is its engine's renewal,
 * which with its `host` (absent: local) keys the outage it joins; `lostTurn` reads its last turn's login failure from the engine's record (whether or
 * not the login has come back since).
 */
export type PausedSession = {
  tmuxName: string; sessionId: string; threadId: string; isMain: boolean
  login: LoginRenewal
  lostTurn: () => LoginFailedTurn | null
  fallback?: LoginFallback
  signInVia?: SignInVia   // the sign-in its launch took
  host?: HostName
}

// One per engine credential: an engine's login on one machine. 'expiring' is the early warning (the engine says the login lapses soon); it closes when
// the warning goes away, and a real lapse always opens with a new post, so it pings.
type Outage = {
  login: LoginRenewal
  host: HostName
  apiKey: boolean          // the API key failed, not the login
  paused: Map<string, PausedSession>
  alertId: string | null
  reason: 'expired' | 'expiring'
  expiringIn?: string      // the session that showed the warning
  renewing: string | null  // the session the renew keys went to ('…' while one is chosen)
  typedKeys: boolean       // hydra itself put that session on the login screen (only then does it back out of it)
  oauthUrl: string | null
  note: string | null      // the alert's last line while renewing or after a failed try
}

// An API key is a credential of its own, which no /login renews: its failures are never in the login's outage.
const outageKey = (login: LoginRenewal, host: HostName = LOCAL_HOST, apiKey = false): string => `${login.name}\0${host}\0${apiKey}`
const keyOf = (o: Outage): string => outageKey(o.login, o.host, o.apiKey)
const isRemote = (o: { host?: HostName }): boolean => (o.host ?? LOCAL_HOST) !== LOCAL_HOST
/** ' on <host>' for a login of another machine, for the texts; nothing for this one's. */
const onHost = (o: { host?: HostName }): string => isRemote(o) ? ` on ${o.host}` : ''

// Both by outageKey.
const outages = new Map<string, Outage>()
const warnedAt = new Map<string, number>()
const lastDelivery = new Map<string, Delivery>()
// Sessions a renewal already handled, with the failure it handled (null when there is no record to name it). Until
// the probe sees one clear, its old failure is not a new outage: a session told to continue still ends on that failure.
const handledFailures = new Map<string, string | null>()   // by paneKey
const paneKey = (tmuxName: string, host: HostName = LOCAL_HOST): string => `${host}\0${tmuxName}`
const failureId = (p: PausedSession): string | null => io.loginFailedTurn(p)?.id ?? null

const EXPIRING_REALERT_MS = 24 * 60 * 60_000
const RENEW_POLL_MS = 2_000
const RENEW_TIMEOUT_MS = 10 * 60_000
// How the renewing session's own retry is checked: every RETRY_CHECK_MS, up to RETRY_CHECKS times.
const RETRY_CHECK_MS = 15_000
const RETRY_CHECKS = 20
const PANE_LINES = 40
// The probe's own idle gate: a pane quiet this long is not mid-turn. Keys go only into a pane this quiet.
const MIN_IDLE_S = 30
export const LOGIN_WORD = 'login'

/** The router records each user message it delivers; only the latest per session is kept, until the session ends. */
export function noteDelivered(sessionId: string, delivery: Delivery): void {
  lastDelivery.set(sessionId, delivery)
}
export function forgetDelivered(sessionId: string): void {
  lastDelivery.delete(sessionId)
}

/** Whether hydra is driving a renewal in this pane: the probe leaves its login screens to the renewal. */
export function isRenewing(tmuxName: string): boolean {
  return [...outages.values()].some(o => o.renewing === tmuxName)
}

// ---------------------------------------------------------------------------
// The alert
// ---------------------------------------------------------------------------

// The names in an alert, capped so a long list cannot push the alert past a message's length.
const MAX_NAMES = 12
function bold(names: Iterable<string>): string {
  const all = [...names]
  const shown = all.slice(0, MAX_NAMES).map(n => `**${n}**`).join(', ')
  return all.length > MAX_NAMES ? `${shown} and ${all.length - MAX_NAMES} more` : shown
}

const attachCommand = (o: Outage, tmuxName: string): string => `${isRemote(o) ? 'hydra attach' : 'tmux attach -t'} ${tmuxName}`

function alertText(o: Outage): string {
  const mention = io.operator() ? `<@${io.operator()}> ` : ''
  const name = o.login.name, on = onHost(o)
  // Every session paused here was launched on the fallback: the token failed, not the login. One alert mixing both keeps the
  // login's head, and each fallback session's note says what failed for it.
  const fallbackOnly = o.reason === 'expired' && [...o.paused.values()].every(p => p.signInVia === 'fallback')
  const pausedHere = `paused: ${bold(o.paused.keys())}`
  let head: string
  if (o.reason === 'expiring') head = `${name} login${on} expires soon (seen in **${o.expiringIn}**) · renew now so it does not stop a session mid-work`
  else if (o.apiKey) head = `${name} API key${on} did not sign in · ${pausedHere} · replace it (docs/claude-token.md)`
  else if (fallbackOnly) head = `${name} fallback token${on} did not sign in · ${pausedHere} · renew it (docs/claude-token.md)`
  else head = `${name} login${on} expired · ${pausedHere}`
  const lines = [`> 🔑 ${mention}${head}`]
  if (o.renewing) {
    lines.push(`> Typed \`${o.login.keys[0]}\` into **${o.renewing}**. Sign in with the browser that opened on ${isRemote(o) ? o.host : "hydra's machine"}.`)
    if (o.oauthUrl) lines.push(`> Browser didn't open? ${o.oauthUrl} (if it shows a code, paste it in: \`${attachCommand(o, o.renewing)}\`)`)
  } else if (fallbackOnly) {
    lines.push(`> Or reply \`${LOGIN_WORD}\` here to sign in with the login: once it holds, hydra moves them onto it.`)
  } else if (!o.apiKey) {
    lines.push(`> Reply \`${LOGIN_WORD}\` here to renew it.`)
  }
  if (o.note) lines.push(`> ${o.note}`)
  return lines.join('\n')
}

// Posts and edits run one at a time: the probe reports sessions concurrently, and a second report must edit the
// alert the first one posted, not post its own.
let alertChain: Promise<void> = Promise.resolve()
function chained(write: () => Promise<void>): Promise<void> {
  const run = alertChain.then(write)
  alertChain = run.catch(() => {})
  return run
}
const postOrEdit = (o: Outage, text?: string) => chained(() => writeAlert(o, text ?? alertText(o)))

async function writeAlert(o: Outage, text: string): Promise<void> {
  const channel = io.defaultChannel()
  if (!channel) return
  if (o.alertId) {
    await io.edit(channel, o.alertId, text).catch(err => process.stderr.write(`daemon: login-outage: alert edit failed: ${err}\n`))
    return
  }
  const ids = await io.send(channel, text).catch(() => [] as string[])
  o.alertId = ids[0] ?? null
}

// ---------------------------------------------------------------------------
// Inputs from the probe
// ---------------------------------------------------------------------------

/** A session's turn stopped on the login. The first one opens its engine's alert; later ones are added to it. */
export async function noteLoginLost(p: PausedSession): Promise<void> {
  if (outages.get(outageKey(p.login, p.host, p.signInVia === 'api-key'))?.paused.has(p.tmuxName) || moving.has(p.threadId)) return
  const pane = paneKey(p.tmuxName, p.host)
  if (handledFailures.has(pane)) {
    const handled = handledFailures.get(pane)
    const id = failureId(p)
    if (handled === null || id === null || id === handled) return
    handledFailures.delete(pane)
  }
  const movedAt = moved.get(p.threadId)
  // A session elsewhere has no failure record here, so a continued one can show the line it was moved for. The probe reports it again
  // after its cooldown: a fallback that did fail is told then.
  if (movedAt !== undefined && isRemote(p) && p.signInVia === 'fallback' && io.now() - movedAt < REMOTE_SETTLE_MS) return
  // The alert stands in for the reply guard's relay of the error line.
  io.clearPendingReply(p.sessionId, p.threadId)
  // With a fallback sign-in, the session is relaunched onto it instead of waiting, in the background so the probe goes on with
  // the rest. One launched on the fallback or an API key failed on that, not on the login: it alerts, saying so, and the login is
  // not marked lapsed. One moved within FALLBACK_REPEAT_MS that stops again is not moved again: it alerts too. A relaunch that fails alerts
  // as well. (Main has no fallback here: the CLI starts it, pane-probe loginOf.)
  const onIt = p.signInVia === 'fallback', onKey = p.signInVia === 'api-key'
  const again = movedAt !== undefined && io.now() - movedAt < FALLBACK_REPEAT_MS
  if (p.fallback && !onIt && !onKey && !again) {
    moving.add(p.threadId)
    void moveToFallback(p, p.fallback)
      .catch(err => process.stderr.write(`daemon: login-outage: moving ${p.tmuxName} to the fallback sign-in failed: ${err}\n`))
      .finally(() => moving.delete(p.threadId))
    return
  }
  await pauseInAlert(p, onIt
    ? `**${p.tmuxName}** signs in with the fallback, and the fallback did not sign in: renew it (docs/claude-token.md).`
    : onKey ? `**${p.tmuxName}** signs in with an API key, and the key did not sign in: replace it (docs/claude-token.md).`
    : again && p.fallback ? `**${p.tmuxName}** stopped on the login again soon after its move: it is not moved again.` : null)
}

/** Adds a stopped session to its engine's alert (opening it), with a note for the alert's last line. */
async function pauseInAlert(p: PausedSession, note: string | null): Promise<void> {
  const apiKey = p.signInVia === 'api-key'
  const key = outageKey(p.login, p.host, apiKey)
  let o = outages.get(key)
  if (!o) {
    o = { login: p.login, host: p.host ?? LOCAL_HOST, apiKey, paused: new Map(), alertId: null, reason: 'expired', renewing: null, typedKeys: false, oauthUrl: null, note: null }
    outages.set(key, o)
  } else if (o.reason === 'expiring') {
    // The lapse gets its own post, which pings; an edit to the warning far up the channel would notify no one. Changed
    // in place: a renewal already running holds this object and must see what it becomes.
    const warning = o.alertId
    o.alertId = null
    o.reason = 'expired'
    if (warning) void chained(() => io.edit(io.defaultChannel(), warning, `> ${o!.login.name} login${onHost(o!)} expired: see below.`).catch(() => {}))
  }
  o.paused.set(p.tmuxName, p)
  if (note) o.note = note
  process.stderr.write(`daemon: login-outage: ${p.tmuxName} paused on ${p.login.name} ${apiKey ? 'API key' : 'login'}${onHost(p)} (${o.paused.size} paused)\n`)
  await postOrEdit(o)
}

/** The engine warns that its login on `host` lapses soon: one early alert a day, while no outage of that login is open. */
export async function noteLoginExpiring(tmuxName: string, login: LoginRenewal, host: HostName = LOCAL_HOST): Promise<void> {
  const key = outageKey(login, host)
  const at = warnedAt.get(key)
  if (outages.has(key) || (at !== undefined && io.now() - at < EXPIRING_REALERT_MS)) return
  warnedAt.set(key, io.now())
  const o: Outage = { login, host, apiKey: false, paused: new Map(), alertId: null, reason: 'expiring', expiringIn: tmuxName, renewing: null, typedKeys: false, oauthUrl: null, note: null }
  outages.set(key, o)
  await postOrEdit(o)
}

/**
 * The probe found the session clear of any login screen, failure or warning: a later failure there is a new one. A
 * stopped session that reads clear means the login is back (renewed where hydra did not see it), so the rest recover;
 * a warning that is gone means the login was renewed, so the early alert closes.
 */
export function noteLoginClear(tmuxName: string, host: HostName = LOCAL_HOST): void {
  handledFailures.delete(paneKey(tmuxName, host))
  for (const o of outages.values()) {
    if (o.renewing || o.host !== host) continue
    if (o.apiKey) { leave(o, tmuxName); continue }   // nothing was renewed: the others still wait
    if (o.reason === 'expired' && o.paused.has(tmuxName)) void finish(o, tmuxName)
    else if (o.reason === 'expiring' && o.expiringIn === tmuxName) {
      outages.delete(keyOf(o))
      void postOrEdit(o, `> ✅ ${o.login.name} login${onHost(o)} renewed (the warning in **${tmuxName}** is gone)`)
    }
  }
}

/**
 * A login finished in a pane hydra was not driving (someone renewed it by hand): the credential is back for every
 * session of that engine on `host`. False when no outage of that login was open.
 */
export async function noteLoginRenewedElsewhere(tmuxName: string, login: LoginRenewal, host: HostName = LOCAL_HOST): Promise<boolean> {
  const o = outages.get(outageKey(login, host))
  if (!o) return false
  if (!o.renewing) await finish(o, tmuxName)
  return true
}

// ---------------------------------------------------------------------------
// The operator's one action
// ---------------------------------------------------------------------------

/**
 * The operator's answer in main: "login" while an alert a login can answer is open renews every such one. Returns true when the message
 * was that answer (the caller then does not deliver it anywhere).
 */
export function takeLoginWord(channelId: string, content: string, react: (emoji: string) => void): boolean {
  if (channelId !== io.defaultChannel() || content.trim().toLowerCase() !== LOGIN_WORD) return false
  const open = [...outages.values()].filter(o => !o.apiKey)
  if (!open.length) return false
  void Promise.all(open.map(o => renewLogin(o.login, o.host))).then(oks => react(oks.every(Boolean) ? '✅' : '❌'))
  return true
}

// Main first (the operator's own session, which then retries its own turn), then the paused sessions, then the one
// that showed the warning: the first that has been quiet MIN_IDLE_S and whose current screen is the login flow or a
// ready prompt. Keys never go into a session that is working, and scrollback never counts. A name can since belong to a session on
// another machine, whose login this is not: that one is passed over. A name with no session is a pane here (main).
/** The session to renew in, with the screen it was chosen on. */
async function pickTarget(o: Outage): Promise<{ name: string; tail: string } | null> {
  const paused = [...o.paused.values()]
  const names = [...paused.filter(p => p.isMain), ...paused.filter(p => !p.isMain)].map(p => p.tmuxName)
  if (o.expiringIn && !names.includes(o.expiringIn)) names.push(o.expiringIn)
  for (const name of names) {
    if (hosts.nameOf(io.findSession(name) ?? {}) !== o.host) continue
    const idle = await io.idleSeconds(name)
    if (idle === null || idle < MIN_IDLE_S) continue
    const tail = await io.capturePaneTail(name, PANE_LINES)
    if (tail !== null && (o.login.onLoginScreen(tail) || o.login.readyForKeys(tail))) return { name, tail }
  }
  return null
}

/**
 * Renew an engine's login on `host` (the first open outage's when no login is named) from one session and drive it to success;
 * then recover the others. False when it did not finish.
 */
export async function renewLogin(login?: LoginRenewal, host: HostName = LOCAL_HOST): Promise<boolean> {
  const o = login ? outages.get(outageKey(login, host)) : [...outages.values()].find(o => !o.apiKey)
  if (!o || o.renewing) return false
  const L = o.login
  o.renewing = '…'   // held while the target is chosen, so a second "login" does not start another
  o.typedKeys = false
  const target = await pickTarget(o)
  if (!target) return await failed(o, `No stopped session has been idle at its prompt to type \`${L.keys[0]}\` into.`)
  const { name, tail: first } = target
  o.renewing = name
  o.oauthUrl = null
  o.note = null
  try {
    if (!L.onLoginScreen(first)) {
      if (!(await io.sendKeys(name, ...L.keys))) return await failed(o, `Could not type \`${L.keys[0]}\` into **${name}**.`)
      o.typedKeys = true
    }
    await postOrEdit(o)
    let pickedMethod = false
    // Counted in polls, not by the clock, so a stalled clock cannot hold the loop open.
    for (let polls = 0; polls < RENEW_TIMEOUT_MS / RENEW_POLL_MS; polls++) {
      await io.sleep(RENEW_POLL_MS)
      const tail = await io.capturePaneTail(name, PANE_LINES)
      if (tail === null) return await failed(o, `**${name}**'s screen went away.`)
      if (L.succeeded(tail)) {
        await io.sendKeys(name, 'Enter')
        await finish(o, name)
        return true
      }
      // Enter takes the highlighted method (for Claude, the first: a Claude subscription account, unless it was moved).
      if (!pickedMethod && L.methodMenu(tail)) { pickedMethod = true; await io.sendKeys(name, 'Enter') }
      const url = L.signInUrl(tail)
      if (url && url !== o.oauthUrl) { o.oauthUrl = url; await postOrEdit(o) }
    }
    return await failed(o, `Sign-in did not finish within ${RENEW_TIMEOUT_MS / 60_000} minutes.`)
  } catch (err) {
    process.stderr.write(`daemon: login-outage: renew failed: ${err}\n`)
    return await failed(o, `Renewing failed: ${err instanceof Error ? err.message : String(err)}.`)
  }
}

async function failed(o: Outage, why: string): Promise<false> {
  // Back out of a renewal left half-done, but only one hydra started, and only while its screen is still showing.
  const name = o.renewing && o.renewing !== '…' && o.typedKeys ? o.renewing : null
  const tail = name ? await io.capturePaneTail(name, PANE_LINES) : null
  if (name && tail && o.login.onLoginScreen(tail) && !o.login.succeeded(tail)) await io.sendKeys(name, 'Escape')
  o.renewing = null
  o.typedKeys = false
  o.oauthUrl = null
  o.note = `❌ ${why} Reply \`${LOGIN_WORD}\` to try again, or run \`${o.login.keys[0]}\` in any session.`
  await postOrEdit(o)
  return false
}

// ---------------------------------------------------------------------------
// Recovery
// ---------------------------------------------------------------------------

type Recovered = 'resent' | 'told' | 'running' | 'stuck'

/** What a paused session hears when its lost message cannot safely be delivered again. */
export const continueNotice = (engine: string) => `[system] ${engine}'s login was renewed. Your last turn stopped on an expired login before it finished; continue where you left off. If you no longer know what was asked, say so where you were asked.`

// The lost message, when it can be delivered again: the failed turn ran no tool (nothing can run twice) and it is the
// message hydra delivered. Otherwise null, and the session is told to continue instead.
function resendable(p: PausedSession): Delivery | null {
  const lost = io.loginFailedTurn(p)
  const delivery = lastDelivery.get(p.sessionId)
  return lost && !lost.didWork && lost.messageId && delivery?.meta.message_id === lost.messageId ? delivery : null
}

// Its lost message again, or a notice in the session itself. Either way the session is not left waiting for someone to type.
function deliverLost(p: PausedSession): 'resent' | 'told' {
  const delivery = resendable(p)
  if (delivery) {
    io.redeliver(p.sessionId, delivery)
    return 'resent'
  }
  io.notify(p.sessionId, p.threadId, continueNotice(p.login.name))
  return 'told'
}

// ---------------------------------------------------------------------------
// The fallback sign-in
// ---------------------------------------------------------------------------

/** A session moved to the fallback that stops on the login again within this is not moved again. */
export const FALLBACK_REPEAT_MS = 30 * 60_000
/** Moves within this of the note's last edit are added to it; later ones start a new note. */
const FALLBACK_NOTE_MS = 30 * 60_000
/** How long a remote session's screen may still show the failure it was moved for. Shorter than the probe's NOTIFY_COOLDOWN_MS. */
export const REMOTE_SETTLE_MS = 5 * 60_000
const moved = new Map<string, number>()   // threadId → when it was last moved
const moving = new Set<string>()          // threadIds being relaunched: the probe sees them stopped until the relaunch ends them
const notReturned = new Set<string>()     // sessionIds a move back to the login refused for good (gone from its thread): not tried again
let returning = false
type FallbackNote = { id: string | null; at: number; by: Map<string, string> }
const fallbackNotes = new Map<string, FallbackNote>()   // by outageKey

/** What a session relaunched on the fallback is told when its lost message cannot be delivered again. */
export const fallbackNotice = (engine: string, goesWithout: string) => `[system] ${engine}'s login lapsed, so this session was relaunched on its fallback sign-in: ${goesWithout} are off until the login is renewed. Your last turn stopped before it finished; continue where you left off. If you no longer know what was asked, say so where you were asked.`

const TIER_LABEL: Record<Extract<SignInRelaunch, { ok: true }>['method'], string> = {
  resumed: 'resumed', forked: 'resumed from a fork', respawned: 'fresh: its conversation could not be resumed, it reads the thread',
}

function fallbackNoteText(p: PausedSession, f: LoginFallback, n: FallbackNote): string {
  const on = onHost(p)
  const moves = [...n.by].map(([name, how]) => `**${name}** (${how})`).join(', ')
  return `> 🔑 ${p.login.name} login${on} lapsed · moved to the fallback sign-in: ${moves}\n> ${f.goesWithout} are off for them. Run \`${p.login.keys[0]}\` in any session${on} to sign in again; once the login is back, hydra moves them back onto it.`
}

/** Relaunches a stopped session onto the fallback and re-sends its lost turn; a relaunch that fails puts it in the alert. */
async function moveToFallback(p: PausedSession, f: LoginFallback): Promise<void> {
  // Read before the relaunch ends the session whose record says what was lost.
  const delivery = resendable(p)
  const failure = failureId(p)
  // A remote machine that cannot be told leaves the session in the alert, as a relaunch that fails does.
  const r = await f.loginLapsed().then(() => io.relaunch(p, 'fallback')).catch((err): SignInRelaunch => ({ ok: false, kind: 'not-started', reason: err instanceof Error ? err.message : String(err) }))
  if (!r.ok) {
    process.stderr.write(`daemon: login-outage: ${p.tmuxName} not moved to the fallback sign-in: ${r.reason}\n`)
    await pauseInAlert(p, `**${p.tmuxName}** could not be relaunched on the fallback sign-in: ${r.reason}.`)
    return
  }
  process.stderr.write(`daemon: login-outage: ${p.tmuxName} moved to the fallback sign-in as ${r.tmuxName} (${r.method})\n`)
  moved.set(p.threadId, io.now())
  // A continued conversation still ends on the failure it was moved for: that one is handled, and only a new one is a new stop.
  // Not when the failure has no record to name it (any later stop would read as handled) nor for a fresh start (its own transcript).
  if (failure !== null && r.method !== 'respawned') handledFailures.set(paneKey(r.tmuxName, p.host), failure)
  // A fresh start reads its thread, the lost message with it; a continued conversation gets the message again, or is told to go on.
  if (r.method !== 'respawned') {
    if (delivery) io.redeliver(r.sessionId, delivery)
    else io.notify(r.sessionId, p.threadId, fallbackNotice(p.login.name, f.goesWithout))
  }
  const prior = fallbackNotes.get(outageKey(p.login, p.host))
  const n = prior && io.now() - prior.at < FALLBACK_NOTE_MS ? prior : { id: null, at: 0, by: new Map<string, string>() }
  fallbackNotes.set(outageKey(p.login, p.host), n)
  n.at = io.now()
  n.by.set(r.tmuxName, TIER_LABEL[r.method])
  await chained(async () => {
    const channel = io.defaultChannel()
    if (!channel) return
    const text = fallbackNoteText(p, f, n)
    if (n.id) await io.edit(channel, n.id, text).catch(err => process.stderr.write(`daemon: login-outage: fallback note edit failed: ${err}\n`))
    else n.id = (await io.send(channel, text).catch(() => [] as string[]))[0] ?? null
  })
}

/**
 * Once the login is back (the engine says a launch takes it again), relaunches every session on the fallback onto it, through the
 * same revive: those moved there and those launched there (a spawn, a successor, a revive while the login was out). One in a turn
 * or owing a reply is left for a later call; one the relaunch refuses for good is not tried again. One line in main names those
 * moved back. daemon.ts calls this after each probe pass; it does nothing while no session is on the fallback.
 */
export async function returnToLogin(): Promise<void> {
  if (returning) return
  const on = io.onFallback().filter(s => !moving.has(s.threadId) && !notReturned.has(s.sessionId))
  if (!on.length) return
  returning = true
  try {
    // Both by outageKey: each login is asked once a pass.
    const back = new Map<string, boolean>()
    const byLogin = new Map<string, { label: string; names: string[] }>()
    for (const s of on) {
      const key = outageKey(s.login, s.host)
      if (!back.has(key)) back.set(key, await s.fallback.loginBack().catch(() => false))
      if (!back.get(key)) continue
      const r = await io.relaunch(s, 'login').catch((err): SignInRelaunch => ({ ok: false, kind: 'not-started', reason: err instanceof Error ? err.message : String(err) }))
      if (!r.ok && r.kind === 'busy') continue
      moved.delete(s.threadId)
      if (!r.ok) { notReturned.add(s.sessionId); process.stderr.write(`daemon: login-outage: ${s.tmuxName} not moved back to the login: ${r.reason}\n`); continue }
      process.stderr.write(`daemon: login-outage: ${s.tmuxName} moved back to the login as ${r.tmuxName} (${r.method})\n`)
      leaveAlert(s.tmuxName, s.host)
      const line = byLogin.get(key) ?? { label: `${s.login.name} login${onHost(s)}`, names: [] }
      line.names.push(`**${r.tmuxName}** (${TIER_LABEL[r.method]})`)
      byLogin.set(key, line)
    }
    const channel = io.defaultChannel()
    for (const { label, names } of byLogin.values()) {
      if (channel) await chained(() => io.send(channel, `> 🔑 ${label} is back · relaunched on it: ${names.join(', ')}`).then(() => {}, () => {}))
    }
  } finally { returning = false }
}

// A session relaunched onto the login is no longer paused (one whose fallback failed waits in an alert): it leaves the alert, and an
// alert left with none closes, keeping its last note. One a renewal is driving is the renewal's to finish.
function leaveAlert(tmuxName: string, host: HostName = LOCAL_HOST): void {
  for (const o of outages.values()) if (!o.renewing && o.host === host) leave(o, tmuxName)
}
function leave(o: Outage, tmuxName: string): void {
  if (!o.paused.delete(tmuxName)) return
  if (o.paused.size) { void postOrEdit(o); return }
  outages.delete(keyOf(o))
  void postOrEdit(o, [`> ✅ ${o.login.name}${onHost(o)}: ${o.apiKey ? 'no session is stopped on the API key now' : 'every paused session was relaunched on the login'}`, ...(o.note && !o.apiKey ? [`> ${o.note}`] : [])].join('\n'))
}

// Ended since, or its name taken on another machine: its pane is not this session's to read or type into.
function gone(o: Outage, p: PausedSession): boolean {
  if (p.isMain) return false
  const s = io.findSession(p.tmuxName)
  return !s || hosts.nameOf(s) !== o.host
}

/** A paused session other than the one renewed in, once the login is back. */
async function recover(o: Outage, p: PausedSession): Promise<Recovered> {
  if (gone(o, p)) return 'running'
  // A session stopped on an older login screen (the method menu) is backed out of it first; one that stays there
  // needs a hand.
  const tail = await io.capturePaneTail(p.tmuxName, PANE_LINES)
  if (tail !== null && o.login.onLoginScreen(tail)) {
    await io.sendKeys(p.tmuxName, 'Escape')
    const after = await io.capturePaneTail(p.tmuxName, PANE_LINES)
    if (after === null || o.login.onLoginScreen(after)) return 'stuck'
  }
  return deliverLost(p)
}

// The session renewed in retries its own failed turn (seen with Claude). Checked, not assumed: while it is still on
// that failure once it has gone quiet, it is recovered like the others. Busy means it is retrying.
async function confirmRetried(o: Outage, p: PausedSession, failure: string | null): Promise<Recovered> {
  for (let i = 0; i < RETRY_CHECKS; i++) {
    await io.sleep(RETRY_CHECK_MS)
    if (gone(o, p)) return 'running'
    const lost = io.loginFailedTurn(p)
    if (!lost || lost.id !== failure) return 'running'
    const idle = await io.idleSeconds(p.tmuxName)
    if (idle !== null && idle >= MIN_IDLE_S) return deliverLost(p)
  }
  return 'running'
}

function summary(o: Outage, renewedIn: string, by: Map<string, Recovered>): string {
  const of = (r: Recovered) => [...by].filter(([, v]) => v === r).map(([n]) => n)
  const parts = [`> ✅ ${o.login.name} login${onHost(o)} renewed (in **${renewedIn}**)`]
  if (of('resent').length) parts.push(`re-sent to ${bold(of('resent'))}`)
  if (of('told').length) parts.push(`told ${bold(of('told'))} to continue`)
  const stuck = of('stuck')
  if (stuck.length) parts.push(`still on the login screen, needs a hand: ${bold(stuck)} (\`${attachCommand(o, stuck[0]!)}\`)`)
  return parts.join(' · ')
}

async function finish(o: Outage, renewedIn: string): Promise<void> {
  if (outages.get(keyOf(o)) !== o) return
  outages.delete(keyOf(o))
  const by = new Map<string, Recovered>()
  // Every stopped session is marked handled before the first await, so a probe in between cannot open a new alert.
  for (const p of o.paused.values()) handledFailures.set(paneKey(p.tmuxName, o.host), failureId(p))
  for (const p of o.paused.values()) {
    if (p.tmuxName === renewedIn) continue
    // A recovery that failed part-way still tells the session, so none is left waiting.
    by.set(p.tmuxName, await recover(o, p).catch(() => { io.notify(p.sessionId, p.threadId, continueNotice(o.login.name)); return 'told' as const }))
  }
  process.stderr.write(`daemon: login-outage: ${o.login.name}${onHost(o)} renewed in ${renewedIn}; ${[...by].map(([n, r]) => `${n}=${r}`).join(' ')}\n`)
  await postOrEdit(o, summary(o, renewedIn, by))
  const self = o.paused.get(renewedIn)
  if (!self) return
  void confirmRetried(o, self, handledFailures.get(paneKey(renewedIn, o.host)) ?? null).then(async r => {
    if (r === 'running') return
    by.set(renewedIn, r)
    process.stderr.write(`daemon: login-outage: ${renewedIn} did not retry its turn; ${r}\n`)
    await postOrEdit(o, summary(o, renewedIn, by))
  })
}

export const _openOutagesForTesting = (): number => outages.size

export function _resetLoginOutageForTesting(): void {
  outages.clear()
  warnedAt.clear()
  lastDelivery.clear()
  handledFailures.clear()
  moved.clear()
  moving.clear()
  notReturned.clear()
  returning = false
  fallbackNotes.clear()
  alertChain = Promise.resolve()
}
