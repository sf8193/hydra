// Login outage: an engine's login is one credential for every session of that engine, so when it lapses every session
// that starts a turn stops on the same failure. This module turns those into one alert per engine in the operator's
// main channel, renews the login from one session when the operator answers it, and then recovers the sessions whose
// turns were lost. It knows no engine: each supplies its LoginRenewal (engine-adapter), and engines without one are
// never part of an outage.
//
//   pane-probe ──lost(session)──▶ one alert per engine (edited as sessions are added)
//   operator says "login" in main ──▶ the engine's renew keys in one idle session ──▶ browser sign-in ──▶ Enter on success
//                                 ──▶ each other paused session: its lost message re-sent, or told in-session to continue
//
// Why one renewal is enough (Claude, 2026-12-03): a session that never ran /login answered its next turn after another
// session's /login. The session that ran it retried its own failed turn; hydra checks that it did.
//
// State is in memory. After a daemon restart the probe finds the paused sessions again from their transcripts; their
// lost messages are no longer known, so those sessions are told to continue instead.

import { operatorIds } from '../sessions/access.js'
import { DEFAULT_SESSION_CHANNEL } from '../infra/config.js'
import { safeEdit, safeSend } from '../infra/util.js'
import { transport } from '../sessions/bridge-transport.js'
import { registry, type SessionInfo } from '../sessions/registry.js'
import { occupancy } from '../sessions/session-reachability.js'
import type { LoginFailedTurn, LoginRenewal } from '../engines/engine-adapter.js'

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
}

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
    meta: { chat_id: chatId, message_id: '', user: 'system', user_id: 'system', ts: new Date().toISOString() },
  }),
  redeliver: (sessionId, d) => {
    transport.sendOrQueue(sessionId, { type: 'notification', again: true, content: d.content, allowPiggyback: true, deferUntilTurnComplete: true, meta: d.meta })
    replyGuard?.notePendingReply(sessionId, d.meta)
  },
  clearPendingReply: (sessionId, chatId) => replyGuard?.clearPendingReply(sessionId, chatId),
  operator: () => operatorIds()[0],
  defaultChannel: () => probe ? probe.defaultChannel() : DEFAULT_SESSION_CHANNEL,
  sleep: (ms) => new Promise(r => setTimeout(r, ms)),
  now: () => probe ? probe.now() : Date.now(),
}

let io: LoginOutageIO = defaultIO
export function _setLoginOutageIO(custom: Partial<LoginOutageIO>): void { io = { ...defaultIO, ...custom } }
export function _resetLoginOutageIO(): void { io = defaultIO }

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

/**
 * A session whose turn the login stopped. `sessionId` is 'main' for the main session. `login` is its engine's renewal,
 * which keys the outage it joins; `lostTurn` reads its last turn's login failure from the engine's record (whether or
 * not the login has come back since).
 */
export type PausedSession = {
  tmuxName: string; sessionId: string; threadId: string; isMain: boolean
  login: LoginRenewal
  lostTurn: () => LoginFailedTurn | null
}

// One per engine credential. 'expiring' is the early warning (the engine says the login lapses soon); it closes when
// the warning goes away, and a real lapse always opens with a new post, so it pings.
type Outage = {
  login: LoginRenewal
  paused: Map<string, PausedSession>
  alertId: string | null
  reason: 'expired' | 'expiring'
  expiringIn?: string      // the session that showed the warning
  renewing: string | null  // the session the renew keys went to ('…' while one is chosen)
  typedKeys: boolean       // hydra itself put that session on the login screen (only then does it back out of it)
  oauthUrl: string | null
  note: string | null      // the alert's last line while renewing or after a failed try
}

const outages = new Map<LoginRenewal, Outage>()
const warnedAt = new Map<LoginRenewal, number>()
const lastDelivery = new Map<string, Delivery>()
// Sessions a renewal already handled, with the failure it handled (null when there is no record to name it). Until
// the probe sees one clear, its old failure is not a new outage: a session told to continue still ends on that failure.
const handledFailures = new Map<string, string | null>()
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

function alertText(o: Outage): string {
  const mention = io.operator() ? `<@${io.operator()}> ` : ''
  const name = o.login.name
  const head = o.reason === 'expired'
    ? `> 🔑 ${mention}${name} login expired · paused: ${bold(o.paused.keys())}`
    : `> 🔑 ${mention}${name} login expires soon (seen in **${o.expiringIn}**) · renew now so it does not stop a session mid-work`
  const lines = [head]
  if (o.renewing) {
    lines.push(`> Typed \`${o.login.keys[0]}\` into **${o.renewing}**. Sign in with the browser that opened on hydra's machine.`)
    if (o.oauthUrl) lines.push(`> Browser didn't open? ${o.oauthUrl} (if it shows a code, paste it in: \`tmux attach -t ${o.renewing}\`)`)
  } else {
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
  let o = outages.get(p.login)
  if (o?.paused.has(p.tmuxName)) return
  if (handledFailures.has(p.tmuxName)) {
    const handled = handledFailures.get(p.tmuxName)
    const id = failureId(p)
    if (handled === null || id === null || id === handled) return
    handledFailures.delete(p.tmuxName)
  }
  // The alert stands in for the reply guard's relay of the error line.
  io.clearPendingReply(p.sessionId, p.threadId)
  if (!o) {
    o = { login: p.login, paused: new Map(), alertId: null, reason: 'expired', renewing: null, typedKeys: false, oauthUrl: null, note: null }
    outages.set(p.login, o)
  } else if (o.reason === 'expiring') {
    // The lapse gets its own post, which pings; an edit to the warning far up the channel would notify no one. Changed
    // in place: a renewal already running holds this object and must see what it becomes.
    const warning = o.alertId
    o.alertId = null
    o.reason = 'expired'
    if (warning) void chained(() => io.edit(io.defaultChannel(), warning, `> ${o!.login.name} login expired: see below.`).catch(() => {}))
  }
  o.paused.set(p.tmuxName, p)
  process.stderr.write(`daemon: login-outage: ${p.tmuxName} paused on ${p.login.name} login (${o.paused.size} paused)\n`)
  await postOrEdit(o)
}

/** The engine warns that its login lapses soon: one early alert a day, while no outage of that engine is open. */
export async function noteLoginExpiring(tmuxName: string, login: LoginRenewal): Promise<void> {
  const at = warnedAt.get(login)
  if (outages.has(login) || (at !== undefined && io.now() - at < EXPIRING_REALERT_MS)) return
  warnedAt.set(login, io.now())
  const o: Outage = { login, paused: new Map(), alertId: null, reason: 'expiring', expiringIn: tmuxName, renewing: null, typedKeys: false, oauthUrl: null, note: null }
  outages.set(login, o)
  await postOrEdit(o)
}

/**
 * The probe found the session clear of any login screen, failure or warning: a later failure there is a new one. A
 * stopped session that reads clear means the login is back (renewed where hydra did not see it), so the rest recover;
 * a warning that is gone means the login was renewed, so the early alert closes.
 */
export function noteLoginClear(tmuxName: string): void {
  handledFailures.delete(tmuxName)
  for (const o of outages.values()) {
    if (o.renewing) continue
    if (o.reason === 'expired' && o.paused.has(tmuxName)) void finish(o, tmuxName)
    else if (o.reason === 'expiring' && o.expiringIn === tmuxName) {
      outages.delete(o.login)
      void postOrEdit(o, `> ✅ ${o.login.name} login renewed (the warning in **${tmuxName}** is gone)`)
    }
  }
}

/**
 * A login finished in a pane hydra was not driving (someone renewed it by hand): the credential is back for every
 * session of that engine. False when no outage of that engine was open.
 */
export async function noteLoginRenewedElsewhere(tmuxName: string, login: LoginRenewal): Promise<boolean> {
  const o = outages.get(login)
  if (!o) return false
  if (!o.renewing) await finish(o, tmuxName)
  return true
}

// ---------------------------------------------------------------------------
// The operator's one action
// ---------------------------------------------------------------------------

/**
 * The operator's answer in main: "login" while an alert is open renews every open one. Returns true when the message
 * was that answer (the caller then does not deliver it anywhere).
 */
export function takeLoginWord(channelId: string, content: string, react: (emoji: string) => void): boolean {
  if (!outages.size || channelId !== io.defaultChannel() || content.trim().toLowerCase() !== LOGIN_WORD) return false
  void Promise.all([...outages.keys()].map(l => renewLogin(l))).then(oks => react(oks.every(Boolean) ? '✅' : '❌'))
  return true
}

// Main first (the operator's own session, which then retries its own turn), then the paused sessions, then the one
// that showed the warning: the first that has been quiet MIN_IDLE_S and whose current screen is the login flow or a
// ready prompt. Keys never go into a session that is working, and scrollback never counts.
/** The session to renew in, with the screen it was chosen on. */
async function pickTarget(o: Outage): Promise<{ name: string; tail: string } | null> {
  const paused = [...o.paused.values()]
  const names = [...paused.filter(p => p.isMain), ...paused.filter(p => !p.isMain)].map(p => p.tmuxName)
  if (o.expiringIn && !names.includes(o.expiringIn)) names.push(o.expiringIn)
  for (const name of names) {
    const idle = await io.idleSeconds(name)
    if (idle === null || idle < MIN_IDLE_S) continue
    const tail = await io.capturePaneTail(name, PANE_LINES)
    if (tail !== null && (o.login.onLoginScreen(tail) || o.login.readyForKeys(tail))) return { name, tail }
  }
  return null
}

/**
 * Renew an engine's login (the first open outage's when none is named) from one session and drive it to success;
 * then recover the others. False when it did not finish.
 */
export async function renewLogin(login?: LoginRenewal): Promise<boolean> {
  const o = login ? outages.get(login) : outages.values().next().value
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

// Its lost message again when the failed turn ran no tool (nothing can run twice) and it is the message hydra
// delivered; otherwise a notice in the session itself. Either way the session is not left waiting for someone to type.
function deliverLost(p: PausedSession): 'resent' | 'told' {
  const lost = io.loginFailedTurn(p)
  const delivery = lastDelivery.get(p.sessionId)
  if (lost && !lost.didWork && lost.messageId && delivery?.meta.message_id === lost.messageId) {
    io.redeliver(p.sessionId, delivery)
    return 'resent'
  }
  io.notify(p.sessionId, p.threadId, continueNotice(p.login.name))
  return 'told'
}

/** A paused session other than the one renewed in, once the login is back. */
async function recover(o: Outage, p: PausedSession): Promise<Recovered> {
  if (!p.isMain && !io.findSession(p.tmuxName)) return 'running'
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
async function confirmRetried(p: PausedSession, failure: string | null): Promise<Recovered> {
  for (let i = 0; i < RETRY_CHECKS; i++) {
    await io.sleep(RETRY_CHECK_MS)
    const lost = io.loginFailedTurn(p)
    if (!lost || lost.id !== failure) return 'running'
    const idle = await io.idleSeconds(p.tmuxName)
    if (idle !== null && idle >= MIN_IDLE_S) return deliverLost(p)
  }
  return 'running'
}

function summary(o: Outage, renewedIn: string, by: Map<string, Recovered>): string {
  const of = (r: Recovered) => [...by].filter(([, v]) => v === r).map(([n]) => n)
  const parts = [`> ✅ ${o.login.name} login renewed (in **${renewedIn}**)`]
  if (of('resent').length) parts.push(`re-sent to ${bold(of('resent'))}`)
  if (of('told').length) parts.push(`told ${bold(of('told'))} to continue`)
  const stuck = of('stuck')
  if (stuck.length) parts.push(`still on the login screen, needs a hand: ${bold(stuck)} (\`tmux attach -t ${stuck[0]}\`)`)
  return parts.join(' · ')
}

async function finish(o: Outage, renewedIn: string): Promise<void> {
  if (outages.get(o.login) !== o) return
  outages.delete(o.login)
  const by = new Map<string, Recovered>()
  // Every stopped session is marked handled before the first await, so a probe in between cannot open a new alert.
  for (const p of o.paused.values()) handledFailures.set(p.tmuxName, failureId(p))
  for (const p of o.paused.values()) {
    if (p.tmuxName === renewedIn) continue
    // A recovery that failed part-way still tells the session, so none is left waiting.
    by.set(p.tmuxName, await recover(o, p).catch(() => { io.notify(p.sessionId, p.threadId, continueNotice(o.login.name)); return 'told' as const }))
  }
  process.stderr.write(`daemon: login-outage: ${o.login.name} renewed in ${renewedIn}; ${[...by].map(([n, r]) => `${n}=${r}`).join(' ')}\n`)
  await postOrEdit(o, summary(o, renewedIn, by))
  const self = o.paused.get(renewedIn)
  if (!self) return
  void confirmRetried(self, handledFailures.get(renewedIn) ?? null).then(async r => {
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
  alertChain = Promise.resolve()
}
