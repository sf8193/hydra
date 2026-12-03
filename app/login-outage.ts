// Login outage: Claude's login is one credential for every session (the shared keychain), so when it expires
// every Claude session that starts a turn stops on the same failure. This module turns those into one alert in the
// operator's main channel, renews the login from one session when the operator answers it, and then recovers the
// sessions whose turns were lost.
//
//   pane-probe ──lost(session)──▶ one alert (edited as sessions are added)
//   operator says "login" in main ──▶ /login in one paused session ──▶ browser sign-in ──▶ Enter on "Login successful"
//                                 ──▶ each other paused session: its lost message re-sent, or told in-session to continue
//
// Why one /login is enough: Claude reads the credential from the keychain it shares with every session under the same
// config dir. A session that never ran /login answered its next turn after another session's /login (2026-12-03).
// The session that runs /login retries its own failed turn as soon as the login succeeds, so it is never re-sent.
//
// State is in memory. After a daemon restart the probe finds the paused sessions again from their transcripts; their
// lost messages are no longer known, so those sessions are told to continue instead.

import { operatorIds } from '../sessions/access.js'
import { gateway, DEFAULT_SESSION_CHANNEL } from '../infra/config.js'
import { safeSend } from '../infra/util.js'
import { transport } from '../sessions/bridge-transport.js'
import { registry, type SessionInfo } from '../sessions/registry.js'
import { occupancy } from '../sessions/session-reachability.js'
import { LOGIN_SUCCESS_RE, OAUTH_URL_RE, hasLiveReplPrompt } from '../engines/claude-blocking.js'
import type { LoginFailedTurn } from '../engines/engine-adapter.js'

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
  loginFailedTurn: (info: SessionInfo) => LoginFailedTurn | null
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
  edit: async (ch, id, text) => { if (probe?.edit) await probe.edit(ch, id, text); else await gateway.edit(ch, id, text) },
  findSession: (tmuxName) => probe ? probe.findSession(tmuxName) : [...registry.values()].find(s => s.tmuxName === tmuxName && live(s)),
  loginFailedTurn: (info) => info.adapter.loginFailedTurn?.(info) ?? null,
  notify: (sessionId, chatId, text) => transport.sendOrQueue(sessionId, {
    type: 'notification', content: text, deferUntilTurnComplete: true,
    meta: { chat_id: chatId, message_id: '', user: 'system', user_id: 'system', ts: new Date().toISOString() },
  }),
  redeliver: (sessionId, d) => {
    transport.sendOrQueue(sessionId, { type: 'notification', content: d.content, allowPiggyback: true, deferUntilTurnComplete: true, meta: d.meta })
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

/** A session whose turn the login stopped. `sessionId` is 'main' for the main session. */
export type PausedSession = { tmuxName: string; sessionId: string; threadId: string; isMain: boolean }

type Outage = {
  paused: Map<string, PausedSession>
  alertId: string | null
  reason: 'expired' | 'expiring'
  expiringIn?: string      // the session that showed the expiry footer
  renewing: string | null  // tmuxName /login was sent to
  oauthUrl: string | null
  note: string | null      // the alert's last line while renewing or after a failed try
}

let outage: Outage | null = null
let expiringAlertAt: number | null = null
const lastDelivery = new Map<string, Delivery>()
// Sessions a renewal already handled, with the failure it handled (null when there is no transcript to name it). Until
// the probe sees one clear, its old failure is not a new outage: a session told to continue still ends on that failure.
const handledFailures = new Map<string, string | null>()
const failureId = (p: PausedSession): string | null => {
  const info = p.isMain ? undefined : io.findSession(p.tmuxName)
  return info ? io.loginFailedTurn(info)?.id ?? null : null
}

const EXPIRING_REALERT_MS = 24 * 60 * 60_000
const RENEW_POLL_MS = 2_000
const RENEW_TIMEOUT_MS = 10 * 60_000
const PANE_LINES = 40
const LOGIN_MENU_RE = /Select login method:/
// A pane already inside /login: the method menu, the sign-in URL and code box, or the success screen.
const IN_LOGIN_FLOW_RE = /Select login method:|Browser didn't open|Paste code here|Login successful\.? Press Enter/
// A dialog that typed keys would answer by accident.
const OPEN_DIALOG_RE = /Esc to cancel|Do you want to /
// The probe's own idle gate: a pane quiet this long is not mid-turn.
const MIN_IDLE_S = 30
export const LOGIN_WORD = 'login'

/** The router records each user message it delivers; only the latest per session is kept. */
export function noteDelivered(sessionId: string, delivery: Delivery): void {
  lastDelivery.set(sessionId, delivery)
}

/** Whether hydra is driving /login in this pane: the probe leaves its login screens to the renewal. */
export function isRenewing(tmuxName: string): boolean {
  return outage?.renewing === tmuxName
}

export function outageOpen(): boolean {
  return outage !== null
}

// ---------------------------------------------------------------------------
// The alert
// ---------------------------------------------------------------------------

const names = (o: Outage) => [...o.paused.values()].map(p => `**${p.tmuxName}**`).join(', ')

function alertText(o: Outage): string {
  const mention = io.operator() ? `<@${io.operator()}> ` : ''
  const head = o.reason === 'expired'
    ? `> 🔑 ${mention}Claude login expired · paused: ${names(o)}`
    : `> 🔑 ${mention}Claude login expires soon (seen in **${o.expiringIn}**) · renew now so it does not stop a session mid-work`
  const lines = [head]
  if (o.renewing) {
    lines.push(`> Sent \`/login\` to **${o.renewing}**. Sign in with the browser that opened on hydra's machine.`)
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
function postOrEdit(o: Outage, text?: string): Promise<void> {
  const run = alertChain.then(() => writeAlert(o, text ?? alertText(o)))
  alertChain = run.catch(() => {})
  return run
}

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

/** A session's turn stopped on the login. The first one opens the alert; later ones are added to it. */
export async function noteLoginLost(p: PausedSession): Promise<void> {
  if (outage?.paused.has(p.tmuxName)) return
  if (handledFailures.has(p.tmuxName)) {
    const handled = handledFailures.get(p.tmuxName)
    const id = failureId(p)
    if (handled === null || id === null || id === handled) return
    handledFailures.delete(p.tmuxName)
  }
  // The alert stands in for the reply guard's relay of the error line.
  io.clearPendingReply(p.sessionId, p.threadId)
  // Changed in place: a renewal already running holds this object and must see what it becomes.
  if (!outage) outage = { paused: new Map(), alertId: null, reason: 'expired', renewing: null, oauthUrl: null, note: null }
  else outage.reason = 'expired'
  outage.paused.set(p.tmuxName, p)
  process.stderr.write(`daemon: login-outage: ${p.tmuxName} paused on login (${outage.paused.size} paused)\n`)
  await postOrEdit(outage)
}

/** Claude's footer says the login expires soon: one alert a day, so it is renewed before it stops a turn. */
export async function noteLoginExpiring(tmuxName: string): Promise<void> {
  if (outage || (expiringAlertAt !== null && io.now() - expiringAlertAt < EXPIRING_REALERT_MS)) return
  expiringAlertAt = io.now()
  outage = { paused: new Map(), alertId: null, reason: 'expiring', expiringIn: tmuxName, renewing: null, oauthUrl: null, note: null }
  await postOrEdit(outage)
}

/**
 * The probe found the session clear of any login screen or failure: a later failure there is a new one. A stopped
 * session that answered again means the login is back (renewed where hydra did not see it), so the rest recover.
 */
export function noteLoginClear(tmuxName: string): void {
  handledFailures.delete(tmuxName)
  if (outage?.reason === 'expired' && !outage.renewing && outage.paused.has(tmuxName)) void finish(tmuxName)
}

/** A login finished in a pane hydra was not driving (someone ran /login by hand): the credential is back for every session. */
export async function noteLoginRenewedElsewhere(tmuxName: string): Promise<void> {
  if (!outage || outage.renewing) return
  await finish(tmuxName)
}

// ---------------------------------------------------------------------------
// The operator's one action
// ---------------------------------------------------------------------------

/**
 * The operator's answer in main: "login" while an alert is open renews the login. Returns true when the message was
 * that answer (the caller then does not deliver it anywhere).
 */
export function takeLoginWord(channelId: string, content: string, react: (emoji: string) => void): boolean {
  if (!outage || channelId !== io.defaultChannel() || content.trim().toLowerCase() !== LOGIN_WORD) return false
  void renewLogin().then(ok => react(ok ? '✅' : '❌'))
  return true
}

// Main first (its own turn retries, and hydra cannot judge main's lost turn), then the paused sessions, then the one
// that showed the expiry footer: the first that is already inside /login, or idle at its prompt with no dialog open.
// Keys never go into a session that is working.
/** The session to type /login into, with the screen it was chosen on. */
async function pickTarget(o: Outage): Promise<{ name: string; tail: string } | null> {
  const paused = [...o.paused.values()]
  const names = [...paused.filter(p => p.isMain), ...paused.filter(p => !p.isMain)].map(p => p.tmuxName)
  if (o.expiringIn && !names.includes(o.expiringIn)) names.push(o.expiringIn)
  for (const name of names) {
    const tail = await io.capturePaneTail(name, PANE_LINES)
    if (tail === null) continue
    if (IN_LOGIN_FLOW_RE.test(tail)) return { name, tail }
    const idle = await io.idleSeconds(name)
    if (hasLiveReplPrompt(tail) && !OPEN_DIALOG_RE.test(tail.split('\n').slice(-8).join('\n')) && idle !== null && idle >= MIN_IDLE_S) return { name, tail }
  }
  return null
}

/** Send /login to one session and drive it to "Login successful"; then recover the others. False when it did not finish. */
export async function renewLogin(): Promise<boolean> {
  const o = outage
  if (!o || o.renewing) return false
  o.renewing = '…'   // held while the target is chosen, so a second "login" does not start another
  const target = await pickTarget(o)
  if (!target) return await failed(o, 'No stopped session is idle at its prompt to type `/login` into.')
  const { name, tail: first } = target
  o.renewing = name
  o.oauthUrl = null
  o.note = null
  try {
    if (!IN_LOGIN_FLOW_RE.test(first) && !(await io.sendKeys(name, '/login', 'Enter'))) {
      return await failed(o, `Could not type \`/login\` into **${name}**.`)
    }
    await postOrEdit(o)
    let pickedMethod = false
    // Counted in polls, not by the clock, so a stalled clock cannot hold the loop open.
    for (let polls = 0; polls < RENEW_TIMEOUT_MS / RENEW_POLL_MS; polls++) {
      await io.sleep(RENEW_POLL_MS)
      const tail = await io.capturePaneTail(name, PANE_LINES)
      if (tail === null) return await failed(o, `**${name}**'s screen went away.`)
      if (LOGIN_SUCCESS_RE.test(tail) && !hasLiveReplPrompt(tail)) {
        await io.sendKeys(name, 'Enter')
        await finish(name)
        return true
      }
      // Enter takes the highlighted method: the first, a Claude subscription account, unless it was moved.
      if (!pickedMethod && LOGIN_MENU_RE.test(tail)) { pickedMethod = true; await io.sendKeys(name, 'Enter') }
      const url = tail.match(OAUTH_URL_RE)?.[0]
      if (url && url !== o.oauthUrl) { o.oauthUrl = url; await postOrEdit(o) }
    }
    return await failed(o, `Sign-in did not finish within ${RENEW_TIMEOUT_MS / 60_000} minutes.`)
  } catch (err) {
    process.stderr.write(`daemon: login-outage: renew failed: ${err}\n`)
    return await failed(o, `Renewing failed: ${err instanceof Error ? err.message : String(err)}.`)
  }
}

async function failed(o: Outage, why: string): Promise<false> {
  // Back out of a /login left half-done, so the session is not left on the login screen; re-read first.
  const name = o.renewing && o.renewing !== '…' ? o.renewing : null
  const tail = name ? await io.capturePaneTail(name, PANE_LINES) : null
  if (name && tail && IN_LOGIN_FLOW_RE.test(tail) && !LOGIN_SUCCESS_RE.test(tail)) await io.sendKeys(name, 'Escape')
  o.renewing = null
  o.oauthUrl = null
  o.note = `❌ ${why} Reply \`${LOGIN_WORD}\` to try again, or run \`/login\` in any session.`
  await postOrEdit(o)
  return false
}

// ---------------------------------------------------------------------------
// Recovery
// ---------------------------------------------------------------------------

type Recovered = 'resent' | 'told' | 'running'

/** What a paused session hears when its lost message cannot safely be delivered again. */
export const CONTINUE_NOTICE = "[system] Claude's login was renewed. Your last turn stopped on an expired login before it finished; continue where you left off. If you no longer know what was asked, say so where you were asked."

/**
 * A paused session after the login is back. The session that ran /login retries its own turn. Another one gets its
 * lost message again when the failed turn ran no tool (nothing can run twice) and the message is the one hydra
 * delivered; otherwise it is told, in-session, to continue. No paused session is left waiting for someone to type.
 */
async function recover(p: PausedSession, loggedIn: string): Promise<Recovered> {
  if (p.tmuxName === loggedIn) return 'running'
  // Main has no transcript hydra reads, so its lost turn cannot be judged: told to continue.
  if (p.isMain) { io.notify(p.sessionId, p.threadId, CONTINUE_NOTICE); return 'told' }
  const info = io.findSession(p.tmuxName)
  if (!info) return 'running'
  const lost = io.loginFailedTurn(info)
  if (!lost) return 'running'
  const delivery = lastDelivery.get(p.sessionId)
  if (!lost.didWork && lost.messageId && delivery?.meta.message_id === lost.messageId) {
    io.redeliver(p.sessionId, delivery)
    return 'resent'
  }
  io.notify(p.sessionId, p.threadId, CONTINUE_NOTICE)
  return 'told'
}

async function finish(loggedIn: string): Promise<void> {
  const o = outage
  if (!o) return
  outage = null
  const resent: string[] = []
  const told: string[] = []
  // Every stopped session is marked handled before the first await, so a probe in between cannot open a new alert.
  for (const p of o.paused.values()) handledFailures.set(p.tmuxName, failureId(p))
  for (const p of o.paused.values()) {
    // A recovery that failed part-way still tells the session, so none is left waiting.
    const r = await recover(p, loggedIn).catch(() => { io.notify(p.sessionId, p.threadId, CONTINUE_NOTICE); return 'told' as const })
    if (r === 'resent') resent.push(p.tmuxName)
    else if (r === 'told') told.push(p.tmuxName)
  }
  const parts = [`> ✅ Claude login renewed (in **${loggedIn}**)`]
  if (resent.length) parts.push(`re-sent to ${resent.map(n => `**${n}**`).join(', ')}`)
  if (told.length) parts.push(`told ${told.map(n => `**${n}**`).join(', ')} to continue`)
  process.stderr.write(`daemon: login-outage: renewed in ${loggedIn}; resent=[${resent}] told=[${told}]\n`)
  await postOrEdit(o, parts.join(' · '))
}

export function _resetLoginOutageForTesting(): void {
  outage = null
  expiringAlertAt = null
  lastDelivery.clear()
  handledFailures.clear()
  alertChain = Promise.resolve()
}
