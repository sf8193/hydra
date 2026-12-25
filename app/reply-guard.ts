// Reply guard: a session that receives a user-authored channel message but
// never calls the `reply` tool leaves the sender staring at silence — the
// model answered in-transcript, which the sender cannot see.
//
// No nudge message — a nudge used to give the session a chance to call
// `reply` itself, but handleSilenceEvent only fires once tmux has ALREADY
// gone quiet for the configured interval, meaning normal completion+reply
// already didn't happen; if the session is stuck (blocked on a tool/
// approval), a queued chat message doesn't unstick that either. Escalation
// itself prefers relaying the session's own real text (transcript for
// Claude, last message event for Codex) over a screenshot whenever it's
// available and passes the freshness/completeness checks.
//
// Removing the nudge message does NOT mean removing the grace period it
// happened to provide, though — those are separate concerns (round-1-of-
// round-2 review caught this coupling). ESCALATION_GRACE_MS below is a
// silent wait, no message sent, before the FIRST user-visible escalation —
// restoring the old nudge-cooldown's magnitude so a session mid-tool-call
// still gets real working time before anything lands in the user's chat.
// Skipped entirely when the caller already has certainty (turnOutcome's
// confirmedComplete) — codex-runtime.ts's turnCompleted handler calls handleSilenceEvent
// directly, and by then there's no ambiguity left to wait out (round-2-of-
// round-2 review caught this one).
//
// The daemon polls tmux's window_activity timestamp every 20s to detect
// idle sessions. No monitor-silence/activity options needed.
//
// The same guard holds a spawned session to its spawner (the report guard, below handleSilenceEvent's chat loop).
// A session spawned or forked by another owes it a report (send_to_thread, type result or question): from its
// spawn prompt, and again from each question or result the parent sends it. A turn that ends without one relays
// the session's last message to the parent session and posts one line in the session's thread.
import { occupancy } from '../sessions/session-reachability.js'
import { type Occupancy } from '../sessions/occupancy.js'
import { writeFileSync, unlinkSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { transport } from '../sessions/bridge-transport.js'
import { resolveEngine } from '../sessions/engine-instances.js'
import { registry } from '../sessions/registry.js'
import type { SessionInfo } from '../sessions/registry.js'
import { gateway } from '../infra/config.js'
import type { ChatGateway } from '../gateways/gateway.js'
import { on } from '../infra/event-bus.js'
import type { LiveState, TurnOutcome } from '../engines/engine-adapter.js'
import { safeSend } from '../infra/util.js'
import { hasFreeze, renderPaneScreenshot, tmuxWindowActivity } from '../infra/tmux.js'
import { hosts } from '../infra/host/pool.js'
import { probeByteTmuxName } from './pane-probe.js'
import { blockedReason, readClaudeStatus } from '../engines/claude-status.js'
import { markAttention } from '../infra/home-status.js'
import { engineProfile } from '../shared/engines/index.js'
import { isParentOf, parentSessionOf } from '../sessions/registry.js'
import { confinedToWorkdir } from '../sessions/tool-surface.js'
import { routeThreadId } from '../sessions/thread-route.js'
import { BOT_TAGGED, boundReport } from '../shared/constants.js'
import { REACTION_META } from './reactions.js'
import { isSessionWorking } from '../sessions/session-activity.js'
import { nowMs } from '../shared/clock.js'

export type ReplyGuardDeps = {
  registryGet: (sessionId: string) => SessionInfo | undefined
  registryValues: () => Iterable<SessionInfo>
  transportHas: (sessionId: string) => boolean
  occupancy: (info: SessionInfo) => Occupancy
  transportSendOrQueue: (sessionId: string, msg: Record<string, unknown>) => void
  gatewaySend: (channelId: string, text: string, opts?: Parameters<ChatGateway['send']>[2]) => Promise<unknown>
  // Chunks over-length text into multiple messages instead of Discord rejecting
  // the whole send at 2000 chars (BASE_TYPE_MAX_LENGTH) — the relay/text-fallback
  // paths below carry unbounded session text and must not silently no-op on length.
  safeSend: typeof safeSend
  capturePaneScreenshot: (tmuxName: string) => Promise<string | null>
  capturePaneText: (tmuxName: string, lines?: number) => Promise<string | null>
  // The adapter's turn: `live` says, where the engine knows, that the session is at its prompt ('idle'), even after a turn with no text.
  // The report guard also reads activityAt (epoch seconds) and backgroundWork, where the engine gives them.
  turnOutcome: (info: SessionInfo, sinceMs: number) => TurnOutcome & { readonly live?: LiveState | null; readonly activityAt?: number | null; readonly backgroundWork?: boolean }
  // Whether the session is working now: isSessionWorking, the one answer every reader uses. Optional so tests need not fake it.
  isWorking?: (info: SessionInfo) => boolean
  // Why Claude says the session is stuck (its status file's waitingFor), or null. Optional so tests need not fake it.
  blockedReason?: (tmuxName: string) => string | null
  persist?: () => void
  // The session a report is owed to (its parent, which a handoff repoints to the successor), or undefined. Optional so tests need not fake it.
  parentOf?: (info: SessionInfo) => SessionInfo | undefined
  // The thread the session is reached through (its own, or the one it reports to). Optional so tests need not fake it.
  threadOf?: (info: SessionInfo) => string | undefined
}

/** The adapter's answer. */
export function defaultTurnOutcome(info: SessionInfo, sinceMs: number): ReturnType<ReplyGuardDeps['turnOutcome']> {
  return info.adapter.turn(info, sinceMs)
}

const defaultDeps: ReplyGuardDeps = {
  registryGet: (id) => registry.get(id),
  registryValues: () => registry.values(),
  transportHas: (id) => transport.has(id),
  occupancy: (info) => occupancy(info),
  transportSendOrQueue: (id, msg) => transport.sendOrQueue(id, msg),
  gatewaySend: (ch, text, opts) => gateway.send(ch, text, opts),
  safeSend: (ch, text, opts) => safeSend(ch, text, opts),
  capturePaneScreenshot: (tmuxName) => capturePaneScreenshot(tmuxName),
  capturePaneText: (tmuxName, lines) => capturePaneText(tmuxName, lines),
  turnOutcome: (info, sinceMs) => defaultTurnOutcome(info, sinceMs),
  isWorking: (info) => isSessionWorking(info),
  blockedReason: (tmuxName) => blockedReason(readClaudeStatus(tmuxName)),
  persist: () => registry.debouncedPersist(),
  parentOf: (info) => parentSessionOf(info),
  threadOf: (info) => routeThreadId(info),
}

let deps: ReplyGuardDeps = defaultDeps

export function _setDeps(custom: ReplyGuardDeps): void { deps = custom }
export function _resetDeps(): void { deps = defaultDeps }

type PendingReply = {
  sessionId: string
  chatId: string
  messageId: string
  user: string
  ts: string // sender-side ISO timestamp — orders interleaved deliveries
  deliveredAt: number
  activitySeenAfterDelivery: boolean
  operatorMessageId?: string // the operator's message still unanswered in this chat, which a later message from someone else leaves open
  fromOperator: boolean // the operator wrote it (the router marks meta.operator): only then does the session owe the operator an answer (owesReply)
}

// Keyed per session+chat: one live expectation per conversation. A newer
// message in the same chat resets the clock — one reply plausibly covers both.
const pending = new Map<string, PendingReply>()
const keyOf = (sessionId: string, chatId: string) => `${sessionId}:${chatId}`

// First time a pending key is seen silent — a silent wait, no message sent,
// before the FIRST escalation. Same lifecycle as the old nudgedKeys map,
// repurposed: cleared on a fresh pending message, on settle, and on death.
const silenceFirstSeenAt = new Map<string, number>()

const ACTIVITY_BACKSTOP_MS = 5 * 60_000
const ESCALATION_GRACE_MS = 2 * 60_000

/** Arm the guard for a user-authored channel message delivered to a session. */
export function notePendingReply(sessionId: string, meta: Record<string, string>, now: number = nowMs()): void {
  const chatId = meta.chat_id
  const messageId = meta.message_id
  if (!chatId || !messageId) return
  // FYI notifications never demand replies — no nag loops.
  if (meta.user === 'system' || meta.user_id === 'system') return
  // Heard in a chat it is only bound to, without a tag: nobody asked it anything (bind_session).
  if (meta[BOT_TAGGED.key] === BOT_TAGGED.no) return
  // A person's reaction (app/reaction-delivery.ts) asks nothing either, also when it waited in the queue for the session to connect.
  if (meta[REACTION_META]) return
  // Deliveries interleave (attachment downloads await before arming) — never
  // let an older message overwrite a newer expectation. ISO ts orders lexically.
  const ts = meta.ts ?? ''
  const key = keyOf(sessionId, chatId)
  const existing = pending.get(key)
  if (existing && ts && existing.ts > ts) return
  // One live expectation per chat: a later message from someone else does not take away that the operator's is still unanswered.
  pending.set(key, { sessionId, chatId, messageId, user: meta.user ?? '', ts, deliveredAt: now, activitySeenAfterDelivery: false, fromOperator: meta.operator === 'true' || !!existing?.fromOperator, ...(meta.operator === 'true' ? { operatorMessageId: messageId } : existing?.operatorMessageId ? { operatorMessageId: existing.operatorMessageId } : {}) })
  // New message resets the grace window — this is a fresh expectation.
  silenceFirstSeenAt.delete(key)
}

/** A successful reply to this chat settles the expectation. */
export function clearPendingReply(sessionId: string, chatId: string): void {
  const key = keyOf(sessionId, chatId)
  pending.delete(key)
  silenceFirstSeenAt.delete(key)
}

/** A reaction to the offending message is an acknowledgment — settle it. */
export function settlePendingOnReact(sessionId: string, chatId: string, messageId: string): void {
  const key = keyOf(sessionId, chatId)
  const p = pending.get(key)
  if (p && p.messageId === messageId) {
    pending.delete(key)
    silenceFirstSeenAt.delete(key)
  } else if (p?.operatorMessageId === messageId) {
    // The operator's message, with a later one from someone else after it: the reaction answers the operator, and the other message stays expected.
    p.fromOperator = false
    delete p.operatorMessageId
  }
}

/** The replies a session owes, taken off it: a relaunch for the tools takes them before the kill (which clears them) to restore them on the new launch. */
export function takePendingReplies(sessionId: string): PendingReply[] {
  const taken = [...pending].filter(([, p]) => p.sessionId === sessionId)
  for (const [key] of taken) { pending.delete(key); silenceFirstSeenAt.delete(key) }
  return taken.map(([, p]) => p)
}

/** Owed replies taken off a session (takePendingReplies), owed now by `sessionId`; a newer one it already owes in the same chat stays. */
export function restorePendingReplies(taken: readonly PendingReply[], sessionId: string): void {
  for (const p of taken) {
    const key = keyOf(sessionId, p.chatId)
    if (!pending.has(key)) pending.set(key, { ...p, sessionId })
  }
}

/** A relaunch put `newId` in the place of `oldId`: the replies the old launch owed are the new one's (its queue moved with them). */
export function movePendingReplies(oldId: string, newId: string): void {
  for (const [key, p] of [...pending]) {
    if (p.sessionId !== oldId) continue
    pending.delete(key); silenceFirstSeenAt.delete(key)
    const moved = keyOf(newId, p.chatId)
    if (!pending.has(moved)) pending.set(moved, { ...p, sessionId: newId })
  }
}

/** Re-arm from queued notifications at flush time (bridge register).
 *  Queues persist across daemon restarts; this map does not. */
export function notePendingFromQueue(sessionId: string, queued: Array<Record<string, unknown>> | undefined, now: number = nowMs()): void {
  if (!queued) return
  for (const m of queued) {
    if (m.type === 'notification' && m.meta) notePendingReply(sessionId, m.meta as Record<string, string>, now)
  }
}

/**
 * Handle a tmux silence event for a session. Called when monitor-silence
 * fires (the session's tmux pane has been quiet for the configured interval).
 * No nudge sent (see file header) — after a silent ESCALATION_GRACE_MS wait
 * from the first silence event, escalates with a capture (real text,
 * preferred, or a pane screenshot as fallback), for either engine.
 *
 * Returns the number of escalations sent (0 or 1+ across all pending chats
 * for this session).
 */
export function handleSilenceEvent(tmuxName: string, now: number = nowMs(), onlyConfirmed = false): number {
  // Resolve tmuxName → sessionId. 'main' is the control session and never
  // appears in the registry, but it can have pending replies.
  let sessionId: string | undefined
  if (tmuxName === 'main') {
    sessionId = 'main'
  } else {
    for (const info of deps.registryValues()) {
      if (info.tmuxName === tmuxName) {
        sessionId = info.sessionId
        break
      }
    }
  }
  if (!sessionId) return 0

  let acted = 0
  for (const [key, p] of pending) {
    if (p.sessionId !== sessionId) continue

    // Session gone (killed/crashed) — nobody left to check on.
    const info = p.sessionId === 'main' ? undefined : deps.registryGet(p.sessionId)
    if (p.sessionId !== 'main') {
      if (!info || deps.occupancy(info) === 'dead') {
        pending.delete(key)
        silenceFirstSeenAt.delete(key)
        continue
      }
    }

    // Bridge offline: the message is queued and unseen — skip, will be
    // re-armed from queue on reconnect.
    if (!deps.transportHas(p.sessionId)) continue

    // Activity gate: only act if the session showed activity after delivery
    // (meaning it processed the message but didn't reply). 5-minute
    // wall-clock backstop: if no activity has been seen but enough time has
    // passed, treat it as if activity was seen — prevents the guard from
    // being permanently disarmed.
    const timeSinceDelivery = now - p.deliveredAt
    const activityGateOpen = p.activitySeenAfterDelivery || timeSinceDelivery >= ACTIVITY_BACKSTOP_MS
    if (!activityGateOpen) continue

    // Grace window: no message sent, just a silent wait before the FIRST
    // escalation — restores the working-time budget the old nudge cooldown
    // happened to provide, without reintroducing the nudge message itself.
    // Skipped entirely when the caller already has certainty the turn is
    // over (codex-runtime.ts's turnCompleted handler calls
    // handleSilenceEvent directly and synchronously — an entry only
    // survives to see that call if `reply()` was never made during the now-
    // finished turn, so there's no remaining ambiguity left to wait out;
    // per round-2-of-round-2 review, waiting anyway just reintroduces the
    // exact pointless-delay problem the nudge removal was fixing, for the
    // one signal that never needed it).
    // 'main' has no record: grace, and no relay (the codex flag is only ever
    // written for registry records).
    const outcome = info ? deps.turnOutcome(info, p.deliveredAt) : undefined
    // Early call (turn just ended, pane not yet silent): act only on a
    // confirmed turn; don't start the grace clock for an unconfirmed one.
    // Claude's status file says it's waiting on the user: deterministic, no idle/grace wait needed.
    const blocked = info ? deps.blockedReason?.(info.tmuxName) : null
    const certain = outcome?.confirmedComplete || !!blocked
    if (onlyConfirmed && !certain) continue
    if (!certain) {
      const firstSeen = silenceFirstSeenAt.get(key)
      if (firstSeen === undefined) {
        silenceFirstSeenAt.set(key, now)
        continue
      }
      if (now - firstSeen < ESCALATION_GRACE_MS) continue
    }

    const mins = Math.max(1, Math.round((now - p.deliveredAt) / 60_000))
    const name = info?.tmuxName ?? p.sessionId

    process.stderr.write(`daemon: reply guard: ${name} silent on message ${p.messageId} in ${p.chatId}, escalating\n`)
    // Into the session's own thread, the escalation tells the operator: it waits on them until they write or the session replies.
    if (info && markAttention(info, p.chatId, now)) deps.persist?.()
    void escalateWithCapture(name, p.chatId, p.user, p.messageId, mins, outcome, !!info && !!resolveEngine(info.engine).chat)
    pending.delete(key)
    silenceFirstSeenAt.delete(key)
    acted++
  }
  const owed = reports.get(sessionId)
  if (owed) acted += handleReportSilence(owed, now, onlyConfirmed)
  return acted
}

/**
 * Note that activity was observed for a session. Sets `activitySeenAfterDelivery`
 * on any pending entries for that session WHERE the activity timestamp is after
 * `deliveredAt`. Called from handleActivityEvent below.
 */
export function noteActivityForSession(tmuxName: string, now: number = nowMs(), activityAt: number = now): void {
  let sessionId: string | undefined
  if (tmuxName === 'main') {
    sessionId = 'main'
  } else {
    for (const info of deps.registryValues()) {
      if (info.tmuxName === tmuxName) {
        sessionId = info.sessionId
        break
      }
    }
  }
  if (!sessionId) return

  for (const p of pending.values()) {
    if (p.sessionId !== sessionId) continue
    // Only mark activity if it occurred after the message was delivered
    if (now >= p.deliveredAt) {
      p.activitySeenAfterDelivery = true
    }
  }
  // The report guard reads idle as a turn end only after activity it knows came after the ask: the activity's own time, not the poll's.
  const owed = reports.get(sessionId)
  if (owed && activityAt >= owed.owedSince) { owed.activitySeenAfterDelivery = true; owed.activeAt = activityAt }
  // The screen moved after a silence began: that silence is over, and the next one waits out its own grace.
  if (owed?.silentSince !== undefined && activityAt > owed.silentSince) delete owed.silentSince
}

/**
 * Handle a tmux activity event for a session. Called when monitor-activity
 * fires (the session's tmux pane produced output after being silent).
 *
 * Sets the activity gate on pending reply entries so the silence event
 * knows the session saw the message.
 */
export function handleActivityEvent(tmuxName: string): void {
  noteActivityForSession(tmuxName)
}

/**
 * Whether a message from the operator that expects the session's reply is still unanswered: armed by notePendingReply, ended by the reply tool, a reaction
 * to the message, the escalation (which tells the operator instead) or the session's end. The turn a board reads (effectiveTurn).
 * Held in memory like the guard itself: a daemon restart forgets what was pending until a queued message re-arms it.
 */
export const owesReply = (sessionId: string): boolean => [...pending.values()].some(p => p.sessionId === sessionId && p.fromOperator)

/** A chat reply still owed, whoever asked: the guard relays the turn's text for it. A report owed to a spawner is not one. */
export const owesChatReply = (sessionId: string): boolean => [...pending.values()].some(p => p.sessionId === sessionId)

/** Return tmux names of sessions with pending replies. */
export function sessionsWithPendingReplies(): Set<string> {
  const names = new Set<string>()
  for (const p of pending.values()) {
    if (p.sessionId === 'main') {
      names.add('main')
    } else {
      const info = deps.registryGet(p.sessionId)
      if (info && deps.occupancy(info) !== 'dead') names.add(info.tmuxName)
    }
  }
  for (const r of reports.values()) {
    const info = deps.registryGet(r.sessionId)
    if (info && deps.occupancy(info) !== 'dead') names.add(info.tmuxName)
  }
  return names
}

// ---------------------------------------------------------------------------
// Escalation: capture the pane and send it directly to the user's chat.
// Tries `freeze` for a styled screenshot, falls back to a text code block.
// ---------------------------------------------------------------------------

async function capturePaneText(tmuxName: string, lines = 80): Promise<string | null> {
  try {
    return (await hosts.local.screen({ tmuxName }, { lines })).trimEnd()
  } catch { return null }
}

async function capturePaneScreenshot(tmuxName: string): Promise<string | null> {
  if (!hasFreeze()) return null
  const outPath = join(tmpdir(), `hydra-pane-${tmuxName}-${nowMs()}.png`)
  try {
    renderPaneScreenshot(await hosts.local.screen({ tmuxName }, { ansi: true }), outPath)
    return outPath
  } catch {
    return null
  }
}

async function escalateWithCapture(
  tmuxName: string, chatId: string, user: string, messageId: string, mins: number,
  outcome?: TurnOutcome, logged?: boolean,   // whether hydra reads this engine's chats from its logs
): Promise<void> {
  const why = deps.blockedReason?.(tmuxName)
  const header = why
    ? `⚠️ **${tmuxName}** has been silent for ~${mins}m on a message from ${user}. Claude says it is waiting on: \`${why}\`. Here's what the session looks like:`
    : `⚠️ **${tmuxName}** has been silent for ~${mins}m on a message from ${user}. It may have answered in-transcript only. Here's what the session looks like:`

  // Prefer the session's own clean text over a raw terminal capture. Claude:
  // pulled straight from its transcript. Codex: no transcript file, so from
  // the last 'message' event the daemon already saw. Either way, no reliance
  // on the `reply` tool ever having been called — but two things can make
  // this text a lie rather than a diagnostic aid, so both are gated on:
  //  - staleness: text from BEFORE this pending message arrived would relay
  //    an answer to something else entirely, claiming "it answered" when it
  //    hasn't seen this message at all.
  //  - incompleteness: a text block emitted mid-turn, right before a tool
  //    call the session is still waiting on, isn't the actual answer yet.
  const lastText = outcome?.answer() ?? null
  if (lastText && lastText.trim()) {
    try {
      await deps.safeSend(chatId, `⚠️ **${tmuxName}** has been silent for ~${mins}m on a message from ${user}. It answered in-transcript only — relaying its last response:\n\n${lastText}`, logged ? { author: 'in-log' } : undefined)
      return
    } catch (err) {
      process.stderr.write(`daemon: reply guard escalation transcript-text send failed: ${err}\n`)
    }
  }

  const screenshot = await deps.capturePaneScreenshot(tmuxName)
  if (screenshot) {
    try {
      await deps.gatewaySend(chatId, header, { files: [screenshot] })
      try { unlinkSync(screenshot) } catch {}
      return
    } catch (err) {
      process.stderr.write(`daemon: reply guard escalation screenshot send failed: ${err}\n`)
      try { unlinkSync(screenshot) } catch {}
    }
  }

  // Fallback: send as text
  const text = await deps.capturePaneText(tmuxName, 50)
  if (text) {
    try {
      await deps.safeSend(chatId, `${header}\n\`\`\`\n${text.slice(-1800)}\n\`\`\``)
    } catch (err) {
      process.stderr.write(`daemon: reply guard escalation text send failed: ${err}\n`)
    }
  }
}

// ---------------------------------------------------------------------------
// Report guard: a spawned session owes its parent a report.
// ---------------------------------------------------------------------------

// The runtime side of a report owed (the record's reportOwedSince is the persisted fact; noteReportOwed and
// clearReportOwed write both). One per session: a newer ask replaces the older, since one report answers both.
type ReportOwed = {
  sessionId: string
  owedSince: number         // the record's reportOwedSince: the ask the report answers
  activitySeenAfterDelivery: boolean
  // Armed by an ask this daemon saw. A carried or boot-re-armed debt never reads idle as a turn end: a resumed session's
  // status may still be its predecessor's.
  idleTrusted: boolean
  activeAt?: number         // the latest activity known to come after the ask (its own time)
  idleSince?: number        // first look that found the session idle after that activity: idle must hold to a later look
  heldSince?: number        // first look that found work it started still running: how long background work has held the turn
  holdNoticeSent?: true     // the parent was told of this hold (BACKGROUND_HOLD_MS); cleared when the hold ends
  silentSince?: number      // first silence with the turn not known to be over: starts the grace wait
  parentGoneSince?: number  // first due relay that found no live parent
  waitNoticeSent?: true     // the parent was told what holds the session up (a dialog, or a hang); the relay at turn end is still owed
}
const reports = new Map<string, ReportOwed>()

// A report due while the parent has no live record (a handoff between its kill and its successor's start) waits
// this long for one, then is dropped with a line in the session's thread.
const PARENT_GONE_HOLD_MS = 5 * 60_000
// A turn that ends unreported while work it started still runs is held this long, then the parent is told once (the report stays
// owed): work that never ends (a hung watch, a stuck subagent) must not leave the parent hearing nothing.
const BACKGROUND_HOLD_MS = 20 * 60_000
// Idle read as a turn end must still be idle this much later (one poll), so a status that has not yet caught up with
// a message just taken in is not read as the turn's end.
const IDLE_CONFIRM_MS = 15_000

/**
 * Whether a session may owe a report: not a restricted or write-confined one. Neither can send its own send_to_thread to a
 * parent (restricted sends go through sends-to.ts; a confined session has none), so a debt would relay every turn's text
 * raw into the parent: for a restricted session, text from the people it serves, out of the restricted layer.
 */
const mayOweReport = (info: SessionInfo): boolean =>
  !confinedToWorkdir(info)

/**
 * Owe the parent a report since `since`. 'asked': its spawn prompt, or the parent's question or result to it, now. 'carried':
 * a successor continuing a session that owed one (or a failed report put back). Persisted on the record. Every arming path
 * comes through here, so a session that may not owe one (mayOweReport) never does, and a carried debt is dropped.
 * Returns whether a report is now owed: a spawn that owes none keeps the first-reply guard instead.
 */
export function noteReportOwed(info: SessionInfo, since: number = nowMs(), how: 'asked' | 'carried' = 'asked'): boolean {
  if (!mayOweReport(info)) { clearReportOwed(info); return false }
  info.reportOwedSince = since
  reports.set(info.sessionId, { sessionId: info.sessionId, owedSince: since, activitySeenAfterDelivery: false, idleTrusted: how === 'asked' })
  deps.persist?.()
  return true
}

/** The session reported to its parent: nothing is owed. */
export function clearReportOwed(info: SessionInfo): void {
  reports.delete(info.sessionId)
  if (info.reportOwedSince === undefined) return
  delete info.reportOwedSince
  deps.persist?.()
}

// A send between a session and its parent (send_to_thread, app/bridge-dispatch.ts). A child's result or question to its
// parent is its report: settled when sent, before the outcome is known, so a slow delivery is not relayed a second time;
// a send that fails or may not have landed puts the debt back. A parent's question or result to its child owes a report
// once the child took it; a parent's progress does not, so two sessions cannot keep waking each other.
const isReport = (msgType: string) => msgType === 'result' || msgType === 'question'

/** Run a send from `caller` to `target`; if it is the caller's report to its parent, settle the debt, and put it back if the send throws. */
export async function reportSent<T>(caller: SessionInfo | undefined, target: SessionInfo, msgType: string, send: () => Promise<T>): Promise<T> {
  const owed = caller && isReport(msgType) && isParentOf(target, caller) ? caller.reportOwedSince : undefined
  if (caller && owed !== undefined) clearReportOwed(caller)
  try { return await send() } catch (err) {
    if (caller && owed !== undefined && caller.reportOwedSince === undefined && isParentOf(target, caller)) noteReportOwed(caller, owed, 'carried')
    throw err
  }
}

/** A message `target` took from `caller`: a parent's question or result owes it a report. */
export function oweReport(caller: SessionInfo | undefined, target: SessionInfo, msgType: string): void {
  if (caller && isReport(msgType) && target.sessionType !== 'thread_guest' && isParentOf(caller, target)) noteReportOwed(target)
}

/** At boot: the reports live records owed when the daemon stopped. The activity gate's backstop covers the activity not seen meanwhile. */
export function rearmReportsOwed(): void {
  for (const info of deps.registryValues()) {
    if (info.reportOwedSince !== undefined && deps.occupancy(info) !== 'dead') {
      if (mayOweReport(info)) reports.set(info.sessionId, { sessionId: info.sessionId, owedSince: info.reportOwedSince, activitySeenAfterDelivery: false, idleTrusted: false })
    }
  }
}

/** What to tell the parent at turn end: the session's last message, or that it left none. */
export type Relay = { kind: 'last message'; text: string } | { kind: 'no text' }

/**
 * The turn as the report guard reads it. `background`: work the session started still runs (a background shell: CI, a reviewer).
 * `hung`: nothing says it works, sits at its prompt, waits on a dialog or on its own work. `stillMs`: how long its screen has not
 * changed, or null when unknown.
 */
export type ReportTurn = { over: boolean; text: string | null; waitingOn: string | null; background: boolean; hung: boolean; stillMs: number | null }

/**
 * What the report guard does now: wait (starting a clock or not), tell the parent what the session waits on or that it has gone
 * still mid-turn (the report stays owed), relay at turn end, or drop a relay whose parent stayed gone. Decides only;
 * handleReportSilence acts.
 */
export type ReportStep =
  | { act: 'wait'; start?: 'silence' | 'parent gone' }
  | { act: 'tell waiting'; waitingOn: string; to: SessionInfo }
  | { act: 'tell still'; stillMs: number | null; to?: SessionInfo }
  | { act: 'tell held'; relay: Relay; heldMs: number; to?: SessionInfo }
  | { act: 'relay'; relay: Relay; to: SessionInfo }
  | { act: 'drop' }

export function decideReport(r: Readonly<ReportOwed>, turn: ReportTurn, parent: SessionInfo | undefined, now: number, onlyConfirmed: boolean): ReportStep {
  const certain = turn.over || !!turn.waitingOn
  if (onlyConfirmed && !certain) return { act: 'wait' }
  // Without certainty, the chat guard's grace: a silent pane may be a long tool call.
  if (!certain) {
    if (r.silentSince === undefined) return { act: 'wait', start: 'silence' }
    if (now - r.silentSince < ESCALATION_GRACE_MS) return { act: 'wait' }
    // Past the grace, no message and hung: told once, as a dialog is; with no live parent, only its thread is told.
    if (!turn.text && turn.hung) return r.waitNoticeSent ? { act: 'wait' } : { act: 'tell still', stillMs: turn.stillMs, ...(parent && { to: parent }) }
  }
  if (turn.waitingOn) return r.waitNoticeSent || !parent ? { act: 'wait' } : { act: 'tell waiting', waitingOn: turn.waitingOn, to: parent }
  // A model reads the relay as the session's word, so it needs a finished message or a known turn end: never a pane capture.
  const relay: Relay | undefined = turn.text ? { kind: 'last message', text: turn.text } : turn.over ? { kind: 'no text' } : undefined
  // Work it started still runs: a turn that ends waiting on it (CI, a reviewer) is not its last word. Held until the work ends,
  // then decided as usual; held past BACKGROUND_HOLD_MS, the parent is told once, and the report stays owed. Background work is
  // between turns, so the turn has ended: with no message, it left none.
  if (turn.background) {
    const heldMs = now - (r.heldSince ?? now)
    if (r.holdNoticeSent || heldMs < BACKGROUND_HOLD_MS) return { act: 'wait' }
    return { act: 'tell held', relay: relay ?? { kind: 'no text' }, heldMs, ...(parent && { to: parent }) }
  }
  if (!relay) return { act: 'wait' }
  if (parent) return { act: 'relay', relay, to: parent }
  if (r.parentGoneSince === undefined) return { act: 'wait', start: 'parent gone' }
  return now - r.parentGoneSince < PARENT_GONE_HOLD_MS ? { act: 'wait' } : { act: 'drop' }
}

function handleReportSilence(r: ReportOwed, now: number, onlyConfirmed: boolean): number {
  const info = deps.registryGet(r.sessionId)
  if (!info || deps.occupancy(info) === 'dead') { reports.delete(r.sessionId); return 0 }
  // Bridge offline: what it owes waits for it to come back, as a chat message does.
  if (!deps.transportHas(r.sessionId)) return 0
  // Checked again now its bridge is up: a record without a policy (one that lost it) may still declare itself restricted or confined.
  // A spawn cannot: its record's policy, set before the guards arm, is the one its bridge declares.
  if (!mayOweReport(info)) { clearReportOwed(info); return 0 }
  if (!r.activitySeenAfterDelivery && now - r.owedSince < ACTIVITY_BACKSTOP_MS) return 0
  const outcome = deps.turnOutcome(info, r.owedSince)
  const waitingOn = deps.blockedReason?.(info.tmuxName) ?? null
  const text = waitingOn ? null : outcome.answer()?.trim() ? outcome.answer() : null
  const parent = deps.parentOf?.(info)
  const live = parent && deps.occupancy(parent) !== 'dead' ? parent : undefined
  // Idle ends the turn (Claude ends one with no text this way) only after activity known to follow the ask, and only if it holds.
  const idleNow = r.idleTrusted && r.activeAt !== undefined && outcome.live === 'idle'
  if (!idleNow) delete r.idleSince
  else r.idleSince ??= now
  const idleHeld = idleNow && now - r.idleSince! >= IDLE_CONFIRM_MS
  const background = !!outcome.backgroundWork
  // The hold's clock: from the first look that found background work; it and its notice end when the work does (or a new turn starts).
  if (!background) { delete r.heldSince; delete r.holdNoticeSent }
  else r.heldSince ??= now
  // Hung: not working by isSessionWorking (a busy Claude holds until its pane has been still past its engine's limit), and not at
  // its prompt, on a dialog or waiting on its own work. Idle that cannot end the turn (a carried debt) is not a hang either.
  const hung = !background && outcome.live !== 'idle' && outcome.live !== 'blocked' && !waitingOn && !(deps.isWorking?.(info) ?? false)
  const activityAt = outcome.activityAt
  const stillMs = activityAt == null ? null : Math.max(0, now - activityAt * 1000)
  const step = decideReport(r, { over: outcome.confirmedComplete || idleHeld, text, waitingOn, background, hung, stillMs }, live, now, onlyConfirmed)
  const name = info.tmuxName
  switch (step.act) {
    case 'wait':
      if (step.start === 'silence') r.silentSince = now
      if (step.start === 'parent gone') r.parentGoneSince = now
      return 0
    case 'tell waiting':
      r.waitNoticeSent = true
      process.stderr.write(`daemon: report guard: ${name} waits on ${step.waitingOn} without reporting to ${step.to.tmuxName}; telling it\n`)
      tellParent(info, step.to, `[hydra] ${name} has not reported to you and is waiting on: \`${step.waitingOn}\`. peek_session(name="${name}") shows it. Its last message at turn end will still reach you if it does not report.`, now)
      threadLine(info, `↪ ${name} is waiting on \`${step.waitingOn}\` and has not reported to its spawner ${step.to.tmuxName}; hydra told ${step.to.tmuxName}.`)
      return 1
    case 'tell still': {
      r.waitNoticeSent = true
      // Counted from the screen's last change; left out when that is unknown.
      const still = step.stillMs === null ? '' : ` for ~${Math.max(1, Math.round(step.stillMs / 60_000))}m`
      if (!step.to) {
        process.stderr.write(`daemon: report guard: ${name} has gone still mid-turn and its spawner has no live session; telling its thread\n`)
        threadLine(info, `↪ ${name} has gone still mid-turn${still} (no message, no dialog) without reporting, and its spawner has no live session to tell.`)
        return 1
      }
      process.stderr.write(`daemon: report guard: ${name} has gone still mid-turn without reporting to ${step.to.tmuxName}; telling it\n`)
      tellParent(info, step.to, `[hydra] ${name} has not reported to you, and its screen has not changed${still} mid-turn: no finished message and no dialog. It may be hung. peek_session(name="${name}") shows it. Its last message at turn end will still reach you if it does not report.`, now)
      threadLine(info, `↪ ${name} has gone still mid-turn without reporting to its spawner ${step.to.tmuxName}; hydra told ${step.to.tmuxName}.`)
      return 1
    }
    case 'tell held': {
      r.holdNoticeSent = true
      const mins = Math.max(1, Math.round(step.heldMs / 60_000))
      if (!step.to) {
        process.stderr.write(`daemon: report guard: ${name} has waited on its own background work ~${mins}m without reporting, and its spawner has no live session; telling its thread\n`)
        threadLine(info, `↪ ${name} ended its turn ~${mins}m ago without reporting and is still waiting on its own background work; its spawner has no live session to tell.`)
        return 1
      }
      process.stderr.write(`daemon: report guard: ${name} has waited on its own background work ~${mins}m without reporting to ${step.to.tmuxName}; telling it\n`)
      tellParent(info, step.to, parentNotice(name, step.relay, mins), now)
      threadLine(info, `↪ ${name} ended its turn ~${mins}m ago without reporting to its spawner ${step.to.tmuxName} and is still waiting on its own background work; hydra told ${step.to.tmuxName}.`)
      return 1
    }
    case 'relay':
      process.stderr.write(`daemon: report guard: ${name} ended its turn without reporting to ${step.to.tmuxName}; relaying (${step.relay.kind})\n`)
      tellParent(info, step.to, parentNotice(name, step.relay), now)
      threadLine(info, step.relay.kind === 'last message'
        ? `↪ ${name} ended its turn without reporting to its spawner ${step.to.tmuxName}; hydra relayed its last message there.`
        : `↪ ${name} ended its turn without reporting to its spawner ${step.to.tmuxName}, and left no text; hydra told ${step.to.tmuxName}.`)
      clearReportOwed(info)
      return 1
    case 'drop':
      process.stderr.write(`daemon: report guard: ${name} did not report and its spawner has no live session; nothing relayed\n`)
      threadLine(info, `↪ ${name} ended its turn without reporting to its spawner, which has no live session; nothing was relayed.`)
      clearReportOwed(info)
      return 1
  }
}

/** The parent's notification for a relay at turn end; with `heldMin`, for a turn that background work has held that many minutes. */
export function parentNotice(worker: string, relay: Relay, heldMin?: number): string {
  const ended = heldMin === undefined
    ? 'ended its turn without send_to_thread to you'
    : `ended its turn ~${heldMin} min ago without send_to_thread to you and is still waiting on its own background work`
  if (relay.kind === 'no text') return `[hydra] ${worker} ${ended}, and left no text. peek_session(name="${worker}") shows it.`
  return `[last message from ${worker}, relayed by hydra: it ${ended}, so it may not be finished] ${boundReport(relay.text, 'relayed message')}\n\nTo answer it: send_to_thread(target="${worker}").`
}

// The parent's own reply guard does not arm on it: it is not routed through notePendingReply, and a queued copy re-armed at
// reconnect (notePendingFromQueue) carries no message_id, which notePendingReply ignores. A refused or uncertain delivery is
// reported in the parent's thread by the transport (delivery:failed), as for every sender.
function tellParent(worker: SessionInfo, parent: SessionInfo, content: string, now: number): void {
  deps.transportSendOrQueue(parent.sessionId, {
    type: 'notification', content,
    meta: { chat_id: parent.threadId, message_id: '', user: worker.tmuxName, user_id: 'session', ts: new Date(now).toISOString() },
  })
}

function threadLine(worker: SessionInfo, line: string): void {
  const thread = deps.threadOf ? deps.threadOf(worker) : worker.threadId
  if (!thread) { process.stderr.write(`daemon: report guard: ${worker.tmuxName} has no thread to post in: ${line}\n`); return }
  void deps.safeSend(thread, line, { subtext: true }).catch(err => process.stderr.write(`daemon: report guard: line in ${worker.tmuxName}'s thread failed: ${err}\n`))
}

// Clean up pending state for a session when it dies.
// Without this, entries for crashed sessions accumulate until the
// next silence event fires for that session — which may never happen.
export function bindReplyGuardCleanup(): void {
  on('session:death', ({ sessionId }: { sessionId: string }) => {
    for (const [key, p] of pending) {
      if (p.sessionId === sessionId) {
        pending.delete(key)
        silenceFirstSeenAt.delete(key)
      }
    }
    reports.delete(sessionId)
  }, 'reply-guard:cleanup')
}

export function _resetReplyGuardForTesting(): void {
  pending.clear()
  silenceFirstSeenAt.clear()
  reports.clear()
}

export const _ACTIVITY_BACKSTOP_MS = ACTIVITY_BACKSTOP_MS
export const _ESCALATION_GRACE_MS = ESCALATION_GRACE_MS
export const _PARENT_GONE_HOLD_MS = PARENT_GONE_HOLD_MS
export const _BACKGROUND_HOLD_MS = BACKGROUND_HOLD_MS

export function _reportsForTesting(): ReadonlyMap<string, Readonly<ReportOwed>> {
  return reports
}

export function _pendingForTesting(): ReadonlyMap<string, PendingReply> {
  return pending
}

// ---------------------------------------------------------------------------
// Activity poller (driven by daemon.ts every 20s)
// ---------------------------------------------------------------------------
// Only checks sessions with pending replies — O(pending) not O(sessions).
//
// Pane activity here only drives reply-guard's own activity gate (and the early Claude relay).
// "Has the turn actually finished" is the adapter's turn().confirmedComplete; protocol timeouts
// ask isSessionWorking. 45s of no terminal repaint (a long tool, a stalled call) is neither.
const MIN_IDLE_BEFORE_SILENCE_S = 45

export type PollActivityDeps = {
  // Records without an adapter ('main', or a name not in the registry): epoch
  // seconds of the target's tmux window activity; throws when it can't be read.
  windowActivity: (target: string) => number
  findByName: (tmuxName: string) => SessionInfo | undefined
}

const defaultPollDeps: PollActivityDeps = {
  windowActivity: tmuxWindowActivity,
  findByName: (name) => registry.findByName(name),
}

export function pollActivityOnce(nowSec: number, pollDeps: PollActivityDeps = defaultPollDeps): void {
  const pendingNames = sessionsWithPendingReplies()
  if (pendingNames.size === 0) return
  for (const tmuxName of pendingNames) {
    const info = tmuxName === 'main' ? undefined : pollDeps.findByName(tmuxName)
    // 'main' is a logical name — its real tmux window is probeByteTmuxName() (e.g. slack-byte).
    // Query the real window, but keep passing logical 'main' to the guard so its mapping is unchanged.
    const queryTarget = tmuxName === 'main' ? probeByteTmuxName() : tmuxName
    let lastActivitySec: number | null
    if (info?.adapter) {
      lastActivitySec = info.adapter.turn(info, 0).activityAt
    } else {
      try { lastActivitySec = pollDeps.windowActivity(queryTarget) } catch { continue }
    }
    if (lastActivitySec === null) continue
    const secSinceActivity = nowSec - lastActivitySec
    if (secSinceActivity < MIN_IDLE_BEFORE_SILENCE_S) {
      // Rounded up to the second: activity in the second the ask arrived counts as after it.
      noteActivityForSession(tmuxName, nowMs(), (lastActivitySec + 1) * 1000)
      // Claude's own status says the turn is over: relay now instead of waiting for pane silence.
      // Only an engine that reportsTurnEnd: Codex's confirmedComplete is a flag that can be stale between turns
      // (PINNED R15 in observability.test.ts), so it must not act while the pane is active.
      if (info && engineProfile(info.engine).reportsTurnEnd) handleSilenceEvent(tmuxName, nowMs(), true)
    } else {
      handleSilenceEvent(tmuxName)
    }
  }
}
