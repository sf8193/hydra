// Pane probe: detect CC sessions stuck on interactive prompts (plan mode,
// login required) by periodically capturing tmux pane text and pattern
// matching against the pane TAIL (where the active prompt renders).
//
// CC-specific — coupled to Claude Code's terminal UI strings. When a
// second harness arrives, introduce a HarnessProbe interface.
//
// Injectable seams: capturePaneTail, getWindowActivity, sendKeys, readFile
// are replaceable for testing.

import { occupancy } from '../sessions/session-reachability.js'
import { type Occupancy } from '../sessions/occupancy.js'
import { readFileSync } from 'fs'
import { join } from 'path'
import { registry } from '../sessions/registry.js'
import { hosts } from '../infra/host/pool.js'
import type { HostName } from '../shared/host-protocol.js'
import { tmuxAsync } from '../infra/tmux.js'
import { exactTarget } from '../infra/tmux-target.js'
import type { SessionInfo } from '../sessions/registry.js'
import { gateway, PLATFORM, DEFAULT_SESSION_CHANNEL } from '../infra/config.js'
import { operatorIds } from '../sessions/access.js'
import { safeEdit, safeSend } from '../infra/util.js'
import { transport } from '../sessions/bridge-transport.js'
import { byteTmuxName, claudeConfigDir } from '../shared/constants.js'
import type { BlockingKind, BlockingState, LoginFailedTurn, LoginFallback, LoginRenewal, SignInVia } from '../engines/engine-adapter.js'
import { CLAUDE_LOGIN, detectBlockingState, LOGIN_EXPIRED_RE, OAUTH_URL_RE, PLAN_OPTION_A, PLAN_OPTION_B, PLAN_OPTION_C, USAGE_LIMIT_NAME_RE, USAGE_RESUME_AT_RE, isResumePromptOnScreen, isUsageLimitOnScreen } from '../engines/claude-blocking.js'
import { blockedReason, readClaudeStatus, type ClaudeLiveStatus } from '../engines/claude-status.js'
import { reportUsage, type UsageReading } from './usage-alerts.js'
import { sessionTranscriptPath } from '../infra/usage.js'
import { _resetLoginOutageForTesting, type ProbeSeams, isRenewing, noteLoginClear, noteLoginExpiring, noteLoginLost, noteLoginRenewedElsewhere, renewLogin } from './login-outage.js'
import { claudeEngine } from '../sessions/engine-instances.js'
import { mainSignInVia, mainSubject } from '../sessions/main.js'
import { nowMs } from '../shared/clock.js'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type ProbeEntry = {
  tmuxName: string
  threadId: string
  isMain: boolean
  firstSeen: number
  consecutive: number
  state: BlockingState
  onScreen: boolean
  notifiedAt: number | null
  notifyCount: number
  notifying: boolean // in-flight guard for notifications and Home tab key presses
}

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

const CONFIRM_PROBES = 2
const NOTIFY_COOLDOWN_MS = 10 * 60_000
const MAX_NOTIFICATIONS = 3
const PANE_TAIL_LINES = 8
const MIN_IDLE_BEFORE_PROBE_S = 30
const INTERCEPT_GRACE_MS = 5 * 60_000

// ---------------------------------------------------------------------------
// Injectable seams (tests replace these)
// ---------------------------------------------------------------------------

export type PaneProbeIO = {
  capturePaneTail: (tmuxName: string, lines: number) => Promise<string | null>
  getWindowActivity: (tmuxName: string) => Promise<number | null>
  sendKeys: (tmuxName: string, ...keys: string[]) => Promise<boolean>
  readFile: (path: string) => string | null
  // Text of the latest assistant turn in a Claude session's transcript; null until there is one.
  lastAssistantText: (info: SessionInfo) => string | null
  // Paste text into the pane's input box and submit it.
  pastePrompt: (tmuxName: string, text: string) => Promise<boolean>
  now: () => number
  safeSend: (channelId: string, text: string) => Promise<string[]>
  react: (channelId: string, messageId: string, emoji: string) => Promise<void>
  getSessions: () => Iterable<SessionInfo>
  transportHas: (sessionId: string) => boolean
  occupancy: (info: SessionInfo) => Occupancy
  transportSendOrQueue: (sessionId: string, msg: Record<string, unknown>) => void
  platform: string
  defaultChannel: string
  // Hands a usage reading to the alert owner; optional so tests need not fake it.
  reportUsage?: (reading: UsageReading) => void
  // Claude's own status for a session (its status file); optional so tests need not fake it.
  claudeStatus?: (tmuxName: string) => ClaudeLiveStatus | null
  // Link to a sent message, '' when the platform has none; optional so tests need not fake it.
  getMessageUrl?: (channelId: string, messageId: string) => string
  // Edit a sent message; optional so tests need not fake it (the login alert grows by edits).
  editMessage?: (channelId: string, messageId: string, text: string) => Promise<void>
  // Main's engine, read through its record as main-handoff reads it; optional: tests without it read main's pane alone.
  main?: { detect: (tail: string) => BlockingState | null; login: LoginRenewal; lostTurn: () => LoginFailedTurn | null; signInVia?: SignInVia }
}

const hostOfTmux = (t: string) => { const s = findSession(t); return s ? hosts.of(s) : hosts.local }

const defaultIO: PaneProbeIO = {
  async capturePaneTail(tmuxName, lines) {
    try { return (await hostOfTmux(tmuxName).screen({ tmuxName }, { lines, joinWrapped: true })).trimEnd() } catch { return null }
  },

  async getWindowActivity(tmuxName) {
    const host = hostOfTmux(tmuxName)
    if (host !== hosts.local) return host.cachedSnapshot()?.claudeStatus?.[tmuxName]?.windowActivitySec ?? null
    try { return parseInt((await tmuxAsync(['display-message', '-t', exactTarget(tmuxName), '-p', '#{window_activity}'], 2000)).trim(), 10) || null } catch { return null }
  },

  async sendKeys(tmuxName, ...keys) {
    try { await hostOfTmux(tmuxName).interact({ tmuxName }, { kind: 'keys', keys }); return true } catch { return false }
  },

  readFile(path) {
    try { return readFileSync(path, 'utf8') } catch { return null }
  },

  lastAssistantText(info) {
    const path = sessionTranscriptPath(info.claudeSessionId, info.host)
    const raw = path ? this.readFile(path) : null
    const line = raw?.split('\n').findLast(l => l.includes('"type":"assistant"'))
    if (!line) return null
    const content = (JSON.parse(line) as { message?: { content?: unknown } } | null)?.message?.content
    if (!Array.isArray(content)) return ''
    const textBlock = content.find((c): c is { type: 'text'; text?: unknown } =>
      typeof c === 'object' && c !== null && (c as { type?: unknown }).type === 'text')
    return typeof textBlock?.text === 'string' ? textBlock.text : ''
  },

  async pastePrompt(tmuxName, text) {
    try {
      const host = hostOfTmux(tmuxName)
      await host.interact({ tmuxName }, { kind: 'paste', text })
      await host.interact({ tmuxName }, { kind: 'keys', keys: ['Enter'] })
      return true
    } catch { return false }
  },

  now: () => nowMs(),
  safeSend: (channelId, text) => safeSend(channelId, text),
  react: (channelId, messageId, emoji) => gateway.react(channelId, messageId, emoji).catch(() => {}),
  getSessions: () => registry.values(),
  transportHas: (sessionId) => transport.has(sessionId),
  occupancy: (info) => occupancy(info),
  transportSendOrQueue: (sessionId, msg) => transport.sendOrQueue(sessionId, msg),
  platform: PLATFORM,
  claudeStatus: (tmuxName) => {
    const host = hostOfTmux(tmuxName)
    return host === hosts.local ? readClaudeStatus(tmuxName) : (host.cachedSnapshot()?.claudeStatus?.[tmuxName]?.status ?? null)
  },
  getMessageUrl: (channelId, messageId) => gateway.getMessageUrl(channelId, messageId),
  get defaultChannel() { return DEFAULT_SESSION_CHANNEL },
  main: { detect: (tail) => claudeEngine.detectBlockingState(mainSubject(), tail), login: claudeEngine.login, lostTurn: () => claudeEngine.loginFailedTurn(mainSubject()), get signInVia() { return mainSignInVia() } },
}
const mainEngine = () => io.main ?? { detect: (tail: string) => detectBlockingState(tail), login: CLAUDE_LOGIN, lostTurn: () => null }
// The session's engine renewal and the host whose login it is, lost-turn reader, fallback sign-in (none for main: only its next start chooses again) and the sign-in its launch took; null for an engine whose login hydra does not renew.
function loginOf(entry: ProbeEntry): { login: LoginRenewal; host: HostName; lostTurn: () => LoginFailedTurn | null; fallback?: LoginFallback; signInVia?: SignInVia } | null {
  if (entry.isMain) return { ...mainEngine(), host: hosts.localName }
  const info = findSession(entry.tmuxName)
  return info?.adapter.login ? { login: info.adapter.login, host: hosts.nameOf(info), lostTurn: () => info.adapter.loginFailedTurn?.(info) ?? null, fallback: info.adapter.loginFallback?.(info) ?? undefined, signInVia: info.signInVia } : null
}

let io: PaneProbeIO = defaultIO

export function _setIO(custom: PaneProbeIO): void { io = custom }
export function _resetIO(): void { io = defaultIO }

// The login outage reads and types through these seams (bound at daemon start: login-outage cannot import this module,
// which reaches it back through the reply guard), so a probe test's fakes cover it too.
export const paneProbeSeams: ProbeSeams = {
  capturePaneTail: (name, lines) => io.capturePaneTail(name, lines), sendKeys: (name, ...keys) => press(name, ...keys),
  idleSeconds: async (name) => { const at = await io.getWindowActivity(name); return at === null ? null : Math.floor(io.now() / 1000) - at },
  send: (channelId, text) => io.safeSend(channelId, text), edit: (channelId, messageId, text) => io.editMessage ? io.editMessage(channelId, messageId, text) : safeEdit(channelId, messageId, text).then(() => {}),
  findSession: (name) => findSession(name), defaultChannel: () => io.defaultChannel, now: () => io.now(),
}

// A permission/confirmation dialog the blocking-state table does not name still
// says "Esc to cancel" or asks "Do you want to ..." in the tail. Typed input
// would answer it by accident, so treat either as not-an-input-box.
const OPEN_DIALOG_RE = /Esc to cancel|Do you want to /

/**
 * Type `text` into a Claude session's input box as if the user had typed it, then
 * submit. Returns false — caller must use another delivery path — when the pane
 * cannot be read, shows a dialog or other non-input state, or tmux fails.
 */
export async function pasteTypedInput(info: SessionInfo, text: string): Promise<boolean> {
  const tail = await io.capturePaneTail(info.tmuxName, PANE_TAIL_LINES)
  if (tail === null) return false
  if (info.adapter.detectBlockingState(info, tail) || OPEN_DIALOG_RE.test(tail)) return false
  return io.pastePrompt(info.tmuxName, text)
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

const probeEntries = new Map<string, ProbeEntry>()

// Each session's health verdict, from the latest probe: active (in use), clean (idle, nothing blocking), stuck on a
// named prompt, or unprobeable (not a pane this probe can read). Never persisted, so "no verdict" is the honest
// answer after a daemon start; a verdict older than VERDICT_MAX_AGE_MS reads as none (a probe loop that stopped).
export type SessionVerdict = { verdict: 'clean' | 'active' | 'unprobeable' } | { verdict: 'stuck'; kind: BlockingKind }
export type VerdictReading = { verdict: SessionVerdict | null; since: number }
const verdicts = new Map<string, { v: SessionVerdict; at: number }>()
const VERDICT_MAX_AGE_MS = 3 * 60_000
// When each session last had a verdict, kept when a verdict is dropped: how long it has been silent is this record,
// not whenever someone happened to ask.
const lastVerdictAt = new Map<string, number>()
let probingSince: number | null = null

/**
 * A session's verdict and since when it holds. With no verdict, `since` is when the silence began: its last verdict,
 * else when probing started (or when the session was created, if later).
 */
export function sessionVerdict(tmuxName: string, createdAt: number, now: number = io.now()): VerdictReading {
  const e = verdicts.get(tmuxName)
  if (e && now - e.at <= VERDICT_MAX_AGE_MS) return { verdict: e.v, since: e.at }
  return { verdict: null, since: lastVerdictAt.get(tmuxName) ?? Math.max(createdAt, probingSince ?? now) }
}

function setVerdict(key: string, v: SessionVerdict, at: number): void {
  verdicts.set(key, { v, at })
  lastVerdictAt.set(key, at)
}

const homeUsageAlerts = new Map<string, { key: string; at: number }>()
const findSession = (tmuxName: string) => [...io.getSessions()].find(s => s.tmuxName === tmuxName && io.occupancy(s) !== 'dead')

const threadIntercepts = new Map<string, {
  tmuxName: string
  kind: BlockingKind
  handler: (content: string, channelId: string, messageId: string) => Promise<void>
}>()

const isLoginNotice = (s: BlockingState) => s.kind === 'login_required' && (s.loginStage === 'success' || s.loginStage === 'expiring')

async function press(tmuxName: string, ...keys: string[]): Promise<boolean> {
  const sent = await io.sendKeys(tmuxName, ...keys)
  const entry = probeEntries.get(tmuxName)
  if (sent && entry) entry.onScreen = false
  return sent
}

export function confirmedStuckState(tmuxName: string): BlockingState | null {
  const entry = probeEntries.get(tmuxName)
  if (!entry?.onScreen || entry.consecutive < CONFIRM_PROBES || isLoginNotice(entry.state)) return null
  return entry.state
}

// How an alert names a stuck session's state to the operator.
const STUCK_PHRASE: Record<BlockingKind, string> = {
  plan_mode: 'stuck waiting for plan approval',
  login_required: 'stuck on a login screen',
  resume_prompt: 'stuck on a resume prompt',
  usage_limit: 'stuck on the usage-limit dialog',
  unknown_dialog: 'stuck on a dialog',
}

/**
 * What main is confirmed stuck on, in words ("stuck on a login screen"), or null when it can act. The same reading as
 * sessionVerdict, so a probe loop that stopped reads as not stuck rather than as a standing claim. The probe can still
 * lag, so a caller still delivers to main.
 */
export function mainStuckCause(now: number = io.now()): string | null {
  const { verdict } = sessionVerdict(probeByteTmuxName(), 0, now)
  return verdict?.verdict === 'stuck' ? STUCK_PHRASE[verdict.kind] : null
}

const HOME_ACTIONS: Record<BlockingKind, { keys: string[]; done: string }> = {
  plan_mode: { keys: ['Enter'], done: 'plan approved, resuming' },
  resume_prompt: { keys: ['Enter'], done: 'resumed from the summary' },
  usage_limit: { keys: ['Escape'], done: 'dismissed the usage-limit dialog. If the limit is still active it will come back' },
  login_required: { keys: ['/login', 'Enter'], done: 'sent /login' },
  unknown_dialog: { keys: ['Escape'], done: 'pressed Esc on the dialog. It was cancelled, not approved' },
}

export function isBlockingKind(value: string): value is BlockingKind {
  return Object.hasOwn(HOME_ACTIONS, value)
}

export function homeActionable(state: BlockingState): boolean {
  if (state.kind === 'login_required') return state.loginStage === 'login-blocked'
  if (state.kind === 'unknown_dialog') return !state.escEndsSession
  return true
}

// A click on the Home tab is a person answering, so HYDRA_AUTO_LOGIN does not gate it.
export async function resolveStuckFromHome(tmuxName: string, kind: BlockingKind): Promise<string | undefined> {   // why nothing was pressed
  const entry = probeEntries.get(tmuxName)
  const shown = confirmedStuckState(tmuxName)
  if (!entry || shown?.kind !== kind || !homeActionable(shown) || entry.notifying) {
    process.stderr.write(`daemon: pane-probe: ${tmuxName} home action ${kind} skipped\n`)
    return 'the screen has changed since the page showed it'
  }
  entry.notifying = true
  try {
    const tail = await io.capturePaneTail(tmuxName, PANE_TAIL_LINES)
    const now = tail ? detectBlockingState(tail) : null
    const ok = now?.kind === kind && homeActionable(now) && await press(tmuxName, ...HOME_ACTIONS[kind].keys)
    if (ok && kind === 'plan_mode') dropEntry(entry)
    process.stderr.write(`daemon: pane-probe: ${tmuxName} home action ${kind}, ok=${ok}\n`)
    const channelId = entry.isMain ? io.defaultChannel : entry.threadId
    const ids = channelId
      ? await io.safeSend(channelId, ok
        ? `> ▶️ **${tmuxName}** — ${HOME_ACTIONS[kind].done} (from the Home tab).`
        : `> ❌ **${tmuxName}** — that screen is gone, so the Home tab click pressed nothing.`)
      : []
    if (ok && kind === 'unknown_dialog') tellSessionDialogDismissed(entry, ids[0] ?? '', tail ?? '', 'home')
    return ok ? undefined : 'that screen is gone, so nothing was pressed'
  } finally {
    entry.notifying = false
  }
}

function dropEntry(entry: ProbeEntry): void {
  threadIntercepts.delete(entry.threadId)
  probeEntries.delete(entry.tmuxName)
}

export function getThreadIntercept(threadId: string) {
  return threadIntercepts.get(threadId)
}

export function clearInterceptsForSession(tmuxName: string): void {
  const entry = probeEntries.get(tmuxName)
  if (entry) dropEntry(entry)
  // Also scan by tmuxName in case the entry was already removed
  for (const [threadId, intercept] of threadIntercepts) {
    if (intercept.tmuxName === tmuxName) threadIntercepts.delete(threadId)
  }
}

// ---------------------------------------------------------------------------
// Plan file reading
// ---------------------------------------------------------------------------

function readPlanSummary(planPath: string | null): string | null {
  if (!planPath) return null
  if (planPath.includes('..')) return null
  const root = join(claudeConfigDir(), 'plans')
  const fullPath = join(root, planPath)
  if (!fullPath.startsWith(root + '/')) return null
  const content = io.readFile(fullPath)
  if (!content) return null
  const titleMatch = content.match(/^#\s+(.+)/m)
  const title = titleMatch?.[1] ?? planPath
  const body = content.replace(/^#\s+.+\n+/, '').trim()
  const preview = body.length > 500 ? body.slice(0, 497) + '...' : body
  return `**${title}**\n${preview}`
}

// ---------------------------------------------------------------------------
// Remediation — re-confirms prompt is still on screen before sending keys
// ---------------------------------------------------------------------------

function isPlanModeOnScreen(tail: string): boolean {
  return [PLAN_OPTION_A, PLAN_OPTION_B, PLAN_OPTION_C]
    .filter(re => re.test(tail)).length >= 2
}

async function confirmAndApprovePlan(tmuxName: string): Promise<boolean> {
  const tail = await io.capturePaneTail(tmuxName, PANE_TAIL_LINES)
  if (!tail || !isPlanModeOnScreen(tail)) return false
  return press(tmuxName, 'Enter')
}

async function confirmAndRejectPlan(tmuxName: string): Promise<boolean> {
  const tail = await io.capturePaneTail(tmuxName, PANE_TAIL_LINES)
  if (!tail || !isPlanModeOnScreen(tail)) return false
  return press(tmuxName, 'Down', 'Down', 'Enter')
}

function autoLoginEnabled(): boolean {
  const v = process.env.HYDRA_AUTO_LOGIN?.trim().toLowerCase()
  return v === '1' || v === 'true' || v === 'claude'
}

async function confirmAndDismissLoginSuccess(tmuxName: string): Promise<boolean> {
  const tail = autoLoginEnabled() ? await io.capturePaneTail(tmuxName, PANE_TAIL_LINES) : null
  return !!tail && CLAUDE_LOGIN.succeeded(tail) && press(tmuxName, 'Enter')
}

function describeUsageLimit(tail: string): { limit: string; resetsAt: string | null } {
  return {
    limit: tail.match(USAGE_LIMIT_NAME_RE)?.[1]?.trim() || 'usage limit',
    resetsAt: tail.match(USAGE_RESUME_AT_RE)?.[1]?.trim() || null,
  }
}

async function confirmAndDismissResumePrompt(tmuxName: string): Promise<boolean> {
  if (!autoLoginEnabled()) return false
  const tail = await io.capturePaneTail(tmuxName, PANE_TAIL_LINES)
  if (!tail || !isResumePromptOnScreen(tail)) return false
  // CC pre-selects option 1 ("Resume from summary"). Enter confirms it.
  return press(tmuxName, 'Enter')
}

// Esc cancels the dialog without choosing (no funds added); if the limit is
// still active the dialog returns and the probe re-notifies under its cooldown.
// Not gated on HYDRA_AUTO_LOGIN: dismissing spends nothing and a stale dialog
// silently blocks every message (byte sat on one for two weeks).
async function notifyUsageLimit(entry: ProbeEntry, now: number): Promise<void> {
  if (entry.notifying) return
  entry.notifying = true
  try {
    const name = entry.tmuxName
    const channelId = entry.isMain ? io.defaultChannel : entry.threadId
    const tail = await io.capturePaneTail(name, PANE_TAIL_LINES)
    const dismissed = !!tail && isUsageLimitOnScreen(tail) && await press(name, 'Escape')
    entry.notifiedAt = now
    entry.notifyCount++
    process.stderr.write(`daemon: pane-probe: ${name} usage-limit dialog, dismissed=${dismissed}\n`)
    const { limit, resetsAt } = describeUsageLimit(tail ?? '')
    const what = `hit your ${limit}${resetsAt ? ` (resets ${resetsAt})` : ''}`
    const ids = channelId
      ? await io.safeSend(channelId, dismissed
        ? `> ⏸️ **${name}** ${what}, so hydra dismissed the usage-limit dialog and it is idle. If the limit is still active it will come back.`
        : `> ⏸️ **${name}** ${what} and is stuck on the usage-limit dialog. Run: \`tmux attach -t ${name}\` and press Esc.`)
      : []
    if (!entry.isMain) await alertHomeUsageLimit(entry, ids[0] ?? '', what, resetsAt, dismissed, now)
  } finally {
    entry.notifying = false
  }
}

const HOME_USAGE_ALERT_TTL_MS = 24 * 60 * 60_000

// Outlives the probe entry, which Esc clears, so retries against the same limit alert home once.
async function alertHomeUsageLimit(entry: ProbeEntry, messageId: string, what: string, resetsAt: string | null, dismissed: boolean, now: number): Promise<void> {
  const name = entry.tmuxName
  const key = `${resetsAt}|${dismissed}`
  const slot = `${entry.threadId}|${name}`
  const last = homeUsageAlerts.get(slot)
  if (resetsAt && last?.key === key && now - last.at < HOME_USAGE_ALERT_TTL_MS) return
  const url = (messageId ? io.getMessageUrl?.(entry.threadId, messageId) : '') || findSession(name)?.threadUrl || ''
  const thread = url ? `[its thread](${url})` : 'its thread'
  const next = dismissed
    ? `Its work is stopped. Once the limit is raised or resets, say "continue" in ${thread}.`
    : `Its dialog is still open: \`tmux attach -t ${name}\`. Details in ${thread}.`
  const sent = await io.safeSend(io.defaultChannel, `> 🛑 **${name}** ${what}. ${next}`)
  if (sent.length) homeUsageAlerts.set(slot, { key, at: now })
}

// Claude Code's footer shows "You've used 91% of your weekly limit · resets …" once usage
// gets high. The limit is account-wide, so byte's pane is enough. A fallback reading: the
// alert owner (usage-alerts.ts) dedupes it with the mod's report_usage figures.
const WEEKLY_USAGE_RE = /You've used (\d+)% of your weekly limit(?: · resets ([^\n]*?))?\s*$/m

function checkWeeklyUsage(tail: string): void {
  const m = tail.match(WEEKLY_USAGE_RE)
  if (!m) return
  const resetsAt = m[2]?.trim()
  const report = io.reportUsage ?? reportUsage
  report({ kind: 'seven_day', percentUsed: Number(m[1]), source: 'pane', ...(resetsAt ? { resetsAt } : {}) })
}

// A dialog nobody is answering holds the whole session, so cancel it and tell the session.
// Esc never approves anything: the tool call is refused or the question goes unanswered.
// By now the pane has sat idle across two probes, so a person at the keyboard has had time to act.
async function dismissUnknownDialog(entry: ProbeEntry, now: number): Promise<void> {
  if (entry.notifying) return
  entry.notifying = true
  try {
    const name = entry.tmuxName
    const tail = (await io.capturePaneTail(name, PANE_TAIL_LINES)) ?? ''
    // Esc at a working session would interrupt its turn, so re-read the screen right before pressing.
    const shown = detectBlockingState(tail)
    if (shown?.kind !== 'unknown_dialog') return
    const dismissed = !shown.escEndsSession && await press(name, 'Escape')
    // Counted before anything below can fail, so a persistent dialog stays under the cooldown and cap.
    entry.notifiedAt = now
    entry.notifyCount++
    process.stderr.write(`daemon: pane-probe: ${name} unknown dialog, dismissed=${dismissed}\n`)

    const why = blockedReason(io.claudeStatus?.(name) ?? null)
    const whyClause = why ? ` (Claude says it is waiting on: \`${why}\`)` : ''
    const quoted = `\`\`\`\n${tail.trim()}\n\`\`\``
    const alert = dismissed
      ? `> ⏸️ **${name}** was stuck on a dialog${whyClause}. Pressed Esc and told the session.\n${quoted}`
      : `> ⏸️ **${name}** is stuck on a dialog${whyClause}. Run: \`tmux attach -t ${name}\`\n${quoted}`
    const canPost = !!entry.threadId
    // A failed alert must not stop the session hearing that its dialog was cancelled.
    const ids = canPost
      ? await io.safeSend(entry.threadId, alert).catch(err => {
        process.stderr.write(`daemon: pane-probe: ${name} dialog alert failed: ${err}\n`)
        return [] as string[]
      })
      : []
    if (dismissed) tellSessionDialogDismissed(entry, ids[0] ?? '', tail)
  } catch (err) {
    process.stderr.write(`daemon: pane-probe: ${entry.tmuxName} dialog handling failed: ${err}\n`)
  } finally {
    entry.notifying = false
  }
}

function tellSessionDialogDismissed(entry: ProbeEntry, messageId: string, tail: string, by: 'probe' | 'home' = 'probe'): void {
  const sessionId = entry.isMain ? 'main' : findSession(entry.tmuxName)?.sessionId
  if (!sessionId) return
  const url = messageId ? io.getMessageUrl?.(entry.threadId, messageId) : ''
  io.transportSendOrQueue(sessionId, {
    type: 'notification',
    content: [
      by === 'home'
        ? `A person cancelled a dialog that was blocking this session, from the Hydra Home tab${url ? ` (${url})` : ''}. It was cancelled, not approved.`
        : `Hydra pressed Esc on a dialog that was blocking this session, because nobody answered it${url ? ` (${url})` : ''}. It was cancelled, not approved.`,
      `It showed:\n${tail.trim()}`,
      by === 'home'
        ? `Do not retry that step without asking in the thread first.`
        : `Redo the step in a way that needs no answer from a person, or skip it and report that you skipped it. If it was a safety check, only use a rewrite that check would allow.`,
    ].join('\n\n'),
    meta: {
      chat_id: entry.threadId,
      message_id: messageId,
      user: 'pane-probe',
      user_id: 'system',
      ts: new Date(io.now()).toISOString(),
    },
  })
}

async function extractOauthUrl(tmuxName: string): Promise<string | null> {
  const tail = await io.capturePaneTail(tmuxName, PANE_TAIL_LINES * 4)
  if (!tail) return null
  const match = tail.match(OAUTH_URL_RE)
  return match?.[0] ?? null
}

// ---------------------------------------------------------------------------
// Notification + intercept registration
// ---------------------------------------------------------------------------

async function notifyPlanMode(entry: ProbeEntry, now: number): Promise<void> {
  if (entry.notifying) return
  entry.notifying = true

  try {
    const planSummary = (entry.isMain || (findSession(entry.tmuxName) && hostOfTmux(entry.tmuxName) === hosts.local)) ? readPlanSummary(entry.state.planPath) : null
    const name = entry.tmuxName
    const channelId = entry.threadId

    if (!channelId) {
      process.stderr.write(`daemon: pane-probe: ${name} in plan mode but no channel\n`)
      return
    }

    const lines = [
      `> ⏸️ **${name}** is waiting for plan approval.`,
    ]
    if (planSummary) {
      lines.push(`> ${planSummary.split('\n').join('\n> ')}`)
    }
    lines.push(`> Type **approve** to proceed or **reject** to cancel.`)

    await io.safeSend(channelId, lines.join('\n'))
    entry.notifiedAt = now
    entry.notifyCount++

    threadIntercepts.set(entry.threadId, {
      tmuxName: name,
      kind: 'plan_mode',
      handler: async (content, replyChannelId, messageId) => {
        const lower = content.trim().toLowerCase()
        if (lower === 'approve') {
          const ok = await confirmAndApprovePlan(name)
          void io.react(replyChannelId, messageId, ok ? '✅' : '❌')
          if (ok) {
            void io.safeSend(channelId, `> ▶️ **${name}** — plan approved, resuming.`)
            dropEntry(entry)
          } else {
            void io.safeSend(channelId, `> ❌ **${name}** — plan prompt no longer on screen. May have already resumed.`)
            threadIntercepts.delete(entry.threadId)
            // Keep probeEntry as a notifyCount tombstone — the intercept is gone so
            // no commands are swallowed, but the count survives so a re-detection
            // on the next probe cycle respects MAX_NOTIFICATIONS.
          }
        } else if (lower === 'reject') {
          const ok = await confirmAndRejectPlan(name)
          void io.react(replyChannelId, messageId, ok ? '✅' : '❌')
          if (ok) {
            void io.safeSend(channelId, `> ⏹️ **${name}** — plan rejected.`)
          }
          dropEntry(entry)
        }
      },
    })

    process.stderr.write(`daemon: pane-probe: ${name} in plan mode, notified in ${channelId}\n`)
  } finally {
    entry.notifying = false
  }
}

async function notifyLoginRequired(entry: ProbeEntry, now: number): Promise<void> {
  if (entry.notifying) return
  entry.notifying = true

  try {
    const name = entry.tmuxName
    const stage = entry.state.loginStage
    const adminUserId = operatorIds()[0]

    let channelId: string
    let mention = ''

    if (entry.isMain) {
      channelId = io.defaultChannel
      if (adminUserId) mention = `<@${adminUserId}> `
    } else {
      channelId = entry.threadId
    }

    if (!channelId) {
      process.stderr.write(`daemon: pane-probe: ${name} needs login but no channel\n`)
      return
    }

    let lines: string[]

    // The login outage owns a lost or expiring login (one alert in main for every session, and the renewal), and the
    // screens of a /login it is driving.
    if (isRenewing(name) || stage === 'login-blocked' || stage === 'expiring') {
      entry.notifiedAt = now
      entry.notifyCount++
      const engine = loginOf(entry)
      if (isRenewing(name) || !engine) return
      const sessionId = entry.isMain ? 'main' : findSession(name)?.sessionId
      if (stage === 'expiring') await noteLoginExpiring(name, engine.login, engine.host)
      else if (sessionId) await noteLoginLost({ tmuxName: name, sessionId, threadId: channelId, isMain: entry.isMain, ...engine })
      if (autoLoginEnabled()) void renewLogin(engine.login, engine.host)
      return
    }

    if (stage === 'success') {
      // A login finished by hand renews every session of the engine (this one retries its own turn).
      const engine = loginOf(entry)
      if (engine) await noteLoginRenewedElsewhere(name, engine.login, engine.host)
      const dismissed = await confirmAndDismissLoginSuccess(name)
      lines = [
        `> ✅ **${name}** — login successful.`,
        dismissed
          ? `> Dismissed automatically. Session resuming.`
          : `> Press Enter in the session to continue: \`tmux attach -t ${name}\``,
      ]
    } else if (stage === 'oauth_url') {
      // OAuth URL is showing — extract and post it
      const url = entry.state.oauthUrl ?? await extractOauthUrl(name)
      lines = [
        `> 🔗 ${mention}**${name}** — authenticate here:`,
        url ? `> ${url}` : `> _Could not extract URL. Run: \`tmux attach -t ${name}\`_`,
      ]
    } else {
      return
    }

    await io.safeSend(channelId, lines.join('\n'))
    entry.notifiedAt = now
    entry.notifyCount++

    process.stderr.write(`daemon: pane-probe: ${name} login stage=${stage}, notified\n`)
  } finally {
    entry.notifying = false
  }
}

async function notifyResumePrompt(entry: ProbeEntry, now: number): Promise<void> {
  if (entry.notifying) return
  entry.notifying = true

  try {
    const name = entry.tmuxName
    const channelId = entry.isMain ? io.defaultChannel : entry.threadId

    if (!channelId) {
      process.stderr.write(`daemon: pane-probe: ${name} stuck on resume prompt but no channel\n`)
      return
    }

    const dismissed = await confirmAndDismissResumePrompt(name)

    const lines = dismissed
      ? [
          `> ▶️ **${name}** — auto-dismissed resume prompt (resuming from summary).`,
        ]
      : [
          `> ⏸️ **${name}** is stuck on a resume prompt.`,
          `> Run: \`tmux attach -t ${name}\` and choose a resume option.`,
        ]

    await io.safeSend(channelId, lines.join('\n'))
    entry.notifiedAt = now
    entry.notifyCount++

    process.stderr.write(`daemon: pane-probe: ${name} resume prompt, dismissed=${dismissed}\n`)
  } finally {
    entry.notifying = false
  }
}

// ---------------------------------------------------------------------------
// Main probe loop — called from daemon.ts setInterval
// ---------------------------------------------------------------------------

export function probeByteTmuxName(): string {
  return byteTmuxName(io.platform)
}

// Heartbeat: periodic log so total silence is distinguishable from "nothing stuck"
let _probeCount = 0
let _detectCount = 0
let _lastHeartbeat = 0
let probeRunning = false
const HEARTBEAT_INTERVAL_MS = 6 * 60 * 60_000 // 6 hours

export async function probeAllSessions(now?: number): Promise<void> {
  if (probeRunning) return
  probeRunning = true
  try {
  const t = now ?? io.now()
  probingSince ??= t
  const nowSec = Math.floor(t / 1000)
  _probeCount++

  if (_lastHeartbeat === 0) _lastHeartbeat = t
  if (t - _lastHeartbeat >= HEARTBEAT_INTERVAL_MS) {
    process.stderr.write(`daemon: pane-probe heartbeat: ${_probeCount} probes, ${_detectCount} detections, ${probeEntries.size} active entries\n`)
    _probeCount = 0
    _detectCount = 0
    _lastHeartbeat = t
  }

  const targets: Array<{ tmuxName: string; threadId: string; isMain: boolean }> = []
  targets.push({ tmuxName: probeByteTmuxName(), threadId: io.defaultChannel, isMain: true })

  for (const info of io.getSessions()) {
    if (io.occupancy(info) === 'dead') continue
    // Probing is for bridge-channel sessions: its idle nudge is a bridge
    // notification and its abort notice is about a lost bridge. A provider on its
    // own engine channel (Codex) is never a target, so it spends no tmux reads
    // and no nudge budget. Checked before the target is added.
    if (info.adapter.channel !== 'bridge') { setVerdict(info.tmuxName, { verdict: 'unprobeable' }, t); continue }
    targets.push({ tmuxName: info.tmuxName, threadId: info.threadId, isMain: false })
  }

  const detectedKeys: { key: string; detected: BlockingState; onScreen: boolean }[] = []
  for (const target of targets) {
    const key = target.tmuxName

    // Idle gate: only probe sessions that have been idle for MIN_IDLE_BEFORE_PROBE_S.
    // Active sessions aren't stuck on a prompt — the scrollback may contain
    // historical plan-mode text but the session has moved on.
    const lastActivitySec = await io.getWindowActivity(target.tmuxName)
    if (lastActivitySec === null) {
      clearState(key, 0, 'gone') // tmux gone — force-clear, no grace
      verdicts.delete(key)
      continue
    }
    const idleSec = nowSec - lastActivitySec
    if (idleSec < MIN_IDLE_BEFORE_PROBE_S) {
      clearState(key, t, 'active') // active — pane not captured; preserve latch
      setVerdict(key, { verdict: 'active' }, t)
      continue
    }

    // Capture only the tail — where the active prompt renders
    const tailText = await io.capturePaneTail(target.tmuxName, PANE_TAIL_LINES)
    if (!tailText) {
      clearState(key, 0, 'gone') // capture failed — force-clear
      verdicts.delete(key)
      continue
    }

    if (target.isMain) checkWeeklyUsage(tailText)

    const sessionInfo = [...io.getSessions()].find(s => s.tmuxName === target.tmuxName && io.occupancy(s) !== 'dead')
    let detected = sessionInfo?.adapter
      ? sessionInfo.adapter.detectBlockingState(sessionInfo, tailText)
      : target.isMain ? mainEngine().detect(tailText) : detectBlockingState(tailText)
    const onScreen = !!detected

    // A spawn whose first turn was "Login expired" sits at a live prompt, so the pane gate above reads the banner as
    // stale. The transcript says it is not, until the session answers anything else (then its first turn has run).
    if (!detected && sessionInfo?.spawnPrompt) {
      const last = io.lastAssistantText(sessionInfo)
      if (last === null) { /* no turn yet */ }
      else if (LOGIN_EXPIRED_RE.test(last)) detected = { kind: 'login_required', planPath: null, loginStage: 'login-blocked', oauthUrl: null }
      else delete sessionInfo.spawnPrompt
    }

    if (!detected) {
      noteLoginClear(key, hosts.nameOf(sessionInfo ?? {}))
      clearState(key, t, 'cleared') // no detection — genuine leave; reset latch
      setVerdict(key, { verdict: 'clean' }, t)
      continue
    }
    _detectCount++
    detectedKeys.push({ key, detected, onScreen })

    const existing = probeEntries.get(key)
    if (existing && existing.state.kind === detected.kind) {
      existing.onScreen = onScreen
      // Login stage progression — notify immediately without debounce
      const stageChanged = detected.kind === 'login_required' &&
        existing.state.loginStage !== detected.loginStage
      if (stageChanged) {
        if (isLoginNotice(existing.state)) existing.consecutive = 1
        existing.state = detected
        existing.notifiedAt = null
        existing.notifyCount = 0
        void notifyLoginRequired(existing, t)
        continue
      }

      existing.state = detected
      existing.consecutive++

      if (existing.consecutive >= CONFIRM_PROBES) {
        const cooldownElapsed = !existing.notifiedAt || (t - existing.notifiedAt) >= NOTIFY_COOLDOWN_MS
        // success + expiring are one-shot per state-entry: the screen isn't a
        // hard block, so nagging it (up to MAX) is just spam. Genuinely stuck
        // states (plan/resume/blocked/oauth) keep the MAX re-notify budget.
        const oneShotStage = isLoginNotice(detected)
        const effectiveMax = oneShotStage ? 1 : MAX_NOTIFICATIONS
        const underLimit = existing.notifyCount < effectiveMax

        if (cooldownElapsed && underLimit) {
          if (detected.kind === 'plan_mode') {
            void notifyPlanMode(existing, t)
          } else if (detected.kind === 'resume_prompt') {
            void notifyResumePrompt(existing, t)
          } else if (detected.kind === 'usage_limit') {
            void notifyUsageLimit(existing, t)
          } else if (detected.kind === 'unknown_dialog') {
            void dismissUnknownDialog(existing, t)
          } else {
            void notifyLoginRequired(existing, t)
          }
        } else if (!underLimit && existing.notifyCount === effectiveMax) {
          existing.notifyCount++
          process.stderr.write(`daemon: pane-probe: ${key} still stuck after ${effectiveMax} notifications, giving up\n`)
        }
      }
    } else {
      // Evidence for moving detection onto the status file: what Claude's own status says the moment
      // this screen-scraped state is first seen (logged, not acted on).
      const st = io.claudeStatus?.(target.tmuxName)
      process.stderr.write(`daemon: pane-probe: ${target.tmuxName} first seen ${detected.kind}${detected.loginStage ? `/${detected.loginStage}` : ''}; status file: ${st ? `${st.status}${st.waitingFor ? ` (${st.waitingFor})` : ''}` : 'unreadable'}\n`)
      probeEntries.set(key, {
        tmuxName: target.tmuxName,
        threadId: target.threadId,
        isMain: target.isMain,
        firstSeen: t,
        consecutive: 1,
        state: detected,
        onScreen,
        notifiedAt: null,
        notifyCount: 0,
        notifying: false,
      })
      // A lost login is told at first sight: one alert covers all sessions, and waiting lets the reply guard relay it.
      if (detected.kind === 'login_required' && detected.loginStage === 'login-blocked') void notifyLoginRequired(probeEntries.get(key)!, t)
    }
  }
  // A detection is stuck once confirmed. Two never confirm, by design, and must still read as something:
  // a transcript "Login expired" (not on screen) is stuck on login; an on-screen login notice (expiring, success)
  // doesn't block the session, so it is clean. Anything else unconfirmed has no verdict until the next probe.
  for (const { key, detected, onScreen } of detectedKeys) {
    const stuck = confirmedStuckState(key)
    if (stuck) setVerdict(key, { verdict: 'stuck', kind: stuck.kind }, t)
    else if (!onScreen && detected.kind === 'login_required') setVerdict(key, { verdict: 'stuck', kind: 'login_required' }, t)
    else if (onScreen && isLoginNotice(detected)) setVerdict(key, { verdict: 'clean' }, t)
    else verdicts.delete(key)
  }
  } finally {
    probeRunning = false
  }
}

type ClearReason = 'gone' | 'active' | 'cleared'

function clearState(key: string, now: number, reason: ClearReason = 'cleared'): void {
  const existing = probeEntries.get(key)
  if (!existing) return
  existing.onScreen = false

  // Active idle-gate clear: the pane was NOT captured, so we can't conclude a
  // persistent state (a "login expiring" footer, an undismissed success screen)
  // actually ended. Preserve a notified login/resume entry as a latch so its
  // notifyCount survives active⇄idle churn — otherwise the state re-notifies
  // every time the session briefly goes active. Only a confirmed no-detection
  // probe ('cleared') or death ('gone') resets the latch. Intercept-bearing
  // entries (plan mode) fall through to the existing grace logic below.
  if (reason === 'active' && existing.notifiedAt && !threadIntercepts.has(existing.threadId)) return

  // If we notified the user and registered an intercept, keep it alive for
  // INTERCEPT_GRACE_MS after detection clears — the user may not have typed
  // "approve" yet. Force-clear (now=0) skips the grace period.
  if (now > 0 && existing.notifiedAt && threadIntercepts.has(existing.threadId)) {
    const elapsed = now - existing.notifiedAt
    if (elapsed < INTERCEPT_GRACE_MS) return
  }

  threadIntercepts.delete(existing.threadId)
  probeEntries.delete(key)
  if (existing.notifyCount > 0) {
    process.stderr.write(`daemon: pane-probe: ${key} cleared\n`)
  }
}

// ---------------------------------------------------------------------------
// Testing
// ---------------------------------------------------------------------------

export function _resetForTesting(): void {
  probeEntries.clear()
  verdicts.clear()
  lastVerdictAt.clear()
  probingSince = null
  threadIntercepts.clear()
  homeUsageAlerts.clear()
  _resetLoginOutageForTesting()
}

export const _CONFIRM_PROBES = CONFIRM_PROBES
export const _NOTIFY_COOLDOWN_MS = NOTIFY_COOLDOWN_MS
export const _MAX_NOTIFICATIONS = MAX_NOTIFICATIONS
export const _MIN_IDLE_BEFORE_PROBE_S = MIN_IDLE_BEFORE_PROBE_S
export const _PANE_TAIL_LINES = PANE_TAIL_LINES
export const _INTERCEPT_GRACE_MS = INTERCEPT_GRACE_MS
