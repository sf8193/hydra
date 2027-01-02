import { registry, sessionItemsOf, type AutoHandoffMarks, type SessionInfo } from '../sessions/registry.js'
import { isToolAllowed } from '../sessions/tool-surface.js'
import { autoHandoffOn, envPercent } from '../infra/config.js'
import { hosts } from '../infra/host/pool.js'
import type { Host } from '../shared/host-protocol.js'
import { transport } from '../sessions/bridge-transport.js'
import { isSessionWorking } from '../sessions/session-activity.js'
import { getProtocolContext } from './protocol-runner.js'
import { pendingPermissions } from './permission.js'
import { FINISHED_SESSION_ESCAPE, handoffSubjectOf, requestHandoff } from './session-lifecycle.js'
import { abandonPendingHandoff, recordHandoffAsked, recordHandoffFailed, recordHandoffFinished } from '../infra/handoff-log.js'
import { readHandoffTemplate } from './handoff-templates.js'
import { currentHydraConfig } from '../infra/hydra-config.js'
import { declaredSpecialist, handoffProtocolOf, type HandoffProtocol } from '../config/types.js'
import { specialistOf } from '../sessions/specialists.js'
import { killAndRespawn, NotReplaced } from './specialist-deliver.js'
import { safeSend } from '../infra/util.js'
import { openNeed } from '../infra/home-status.js'
import { speaksItems, withoutReplaced } from './thread-board.js'
import { CACHE_HANDOFF_LINE, FULL_HANDOFF_DEFAULT_LINE } from '../shared/context-lines.js'
import { isCompletePhase } from '../shared/phases.js'
import { openItems } from '../shared/items.js'
import { engineProfile } from '../shared/engines/index.js'
import { nowMs } from '../shared/clock.js'

// Cache handoff, opt-in with AUTO_HANDOFF_CACHE=1: a Claude session at 50%+ context that nobody has touched for 50 minutes
// hands off while its 1-hour prompt cache is still warm (the 5-minute poll lands the request 50-55 minutes after the last touch).
const CACHE_HANDOFF_IDLE_MS = 50 * 60_000
// An automatic request is repeated once if, this long after, the session is still the same one, has written no letter and is idle again.
const HANDOFF_RETRY_MS = 3 * 60_000
// lastActive moves only on chat messages and hydra tool calls, not on a session's own Bash or Edit work, so the idle clock also
// counts from the first poll at 50%+ that saw the session not working (cleared when a poll sees it working or context drops below 50%).
const idleSince = new Map<string, number>()

// Per-climb markers (convergeTold, fullAsked, cacheAsked) live on `info.autoHandoff` (persisted in
// sessions.json) so daemon restarts and crash resumes do not re-nudge or re-ask a session already past a line.
// An automatic handoff ask made at or above the converge line also sets `convergeTold`, so no redundant converge
// nudge fires afterward (including across restarts), and dropping below the converge line clears it again.
type AutoHandoffMark = keyof AutoHandoffMarks

const hasMark = (info: SessionInfo, mark: AutoHandoffMark): boolean => info.autoHandoff?.[mark] === true

function setMarks(info: SessionInfo, ...marks: AutoHandoffMark[]): void {
  for (const mark of marks) {
    if (info.autoHandoff?.[mark]) continue
    info.autoHandoff ??= {}
    info.autoHandoff[mark] = true
  }
}

function clearMarks(info: SessionInfo, ...marks: AutoHandoffMark[]): void {
  if (!info.autoHandoff) return
  for (const mark of marks) delete info.autoHandoff[mark]
  if (Object.keys(info.autoHandoff).length === 0) delete info.autoHandoff
}

/** The declared specialist a session fills, read the way every other per-specialist setting is (its stored policy's specialist, else the one it fills). */
function declaredOf(info: SessionInfo) {
  const id = info.policy?.specialist ?? specialistOf(info)
  return id !== undefined ? declaredSpecialist(currentHydraConfig(), id) : undefined
}

/**
 * Where this session's full handoff line is, and whether it is on: its specialist's `handoff_at_pct` (hydra.toml as loaded now, so an edit
 * reaches running sessions on the next poll), else AUTO_HANDOFF_FULL_PCT (default 85), on only with AUTO_HANDOFF_FULL=1.
 */
function fullHandoffLine(info: SessionInfo): { pct: number; on: boolean } {
  const own = declaredOf(info)?.handoffAtPct
  return own !== undefined ? { pct: own, on: true } : { pct: envPercent('AUTO_HANDOFF_FULL_PCT', FULL_HANDOFF_DEFAULT_LINE), on: autoHandoffOn('FULL') }
}

/** When a message from a person or another session last reached this session (excludes hydra's own notices: PR watches, bindings, reactions). */
const lastWorkAt = (info: SessionInfo): number => Math.max(info.lastWorkAt ?? 0, info.lastUserMessageAt ?? 0)

/**
 * Whether this session's own progress says its work is complete: every phase track is `complete`, `needs_you` is empty,
 * it owes no parent report, and no message from a person or another session has reached it since that progress was set
 * (new work counts even when the session only replies with `progress: null`; hydra's own notices do not).
 * One that speaks by items is complete when it does nothing now and every open item is complete and not the operator's, or, with none open, when the last to end was its own done or complete.
 */
export function isSessionComplete(info: SessionInfo): boolean {
  if (info.reportOwedSince !== undefined) return false
  if (speaksItems(info)) {
    if (info.now !== undefined || openNeed(withoutReplaced(info)) || lastWorkAt(info) > (info.itemsSaidAt ?? 0)) return false
    const items = sessionItemsOf(info), open = openItems(items)
    if (open.length) return open.every(i => i.on.kind !== 'operator' && isCompletePhase(i.phase))
    const last = items.toSorted((a, b) => b.updatedAt - a.updatedAt)[0]
    return !!last && (isCompletePhase(last.phase) || (last.life.state === 'closed' && last.life.how === 'done'))
  }
  const p = info.progress
  return !!p && isCompletePhase(p.phase) && p.needsYou.length === 0 && lastWorkAt(info) <= p.at
}

/** For the context alert: what hydra will do on its own for this session, as one sentence, or '' when nothing automatic is on. */
export function automaticHandoffSentence(info: SessionInfo): string {
  const line = fullHandoffLine(info)
  const protocol = handoffProtocolFor(info)
  if (!line.on || !canBeReplaced(info, protocol)) return ''
  if (protocol === 'letter' && isSessionComplete(info)) return ''
  return protocol === 'kill_and_respawn'
    ? `At ${line.pct}% hydra restarts it fresh once it is idle (no letter, the conversation is not continued).`
    : `At ${line.pct}% hydra asks it to hand off once it is idle.`
}

/** What replaces this session at its line: its specialist's `handoff_protocol` (hydra.toml as loaded now), else a letter. */
export function handoffProtocolFor(info: SessionInfo): HandoffProtocol {
  return handoffProtocolOf(declaredOf(info))
}

/** Test seam: the kill_and_respawn step (the real one kills a session and starts its specialist's next). */
export const autoHandoffIO = { killAndRespawn: (info: SessionInfo): Promise<unknown> => killAndRespawn(info) }

/**
 * kill_and_respawn at a line: no ask and no letter. The thread is told when it is done (an ephemeral session's kill posts nothing), and
 * when it fails after the kill; a refusal before anything ended (already being replaced) is only logged: the session is untouched.
 */
function restartFresh(info: SessionInfo, pct: number, line: 'full' | 'cache'): void {
  process.stderr.write(`daemon: ${line} handoff: ${info.tmuxName} at ${pct}%, restarting fresh (handoff_protocol = "kill_and_respawn")\n`)
  const name = info.tmuxName
  const handoffId = recordHandoffAsked({ ...handoffSubjectOf(info, pct), protocol: 'kill_and_respawn', trigger: line === 'cache' ? 'auto-cache' : 'auto-full', startedNow: true })
  void autoHandoffIO.killAndRespawn(info).then(
    () => {
      recordHandoffFinished(handoffId)
      return safeSend(info.threadId, `🔄 \`${name}\` restarted fresh from its kickoff at ${pct}% context (handoff_protocol = "kill_and_respawn"): no letter, and its old conversation is not continued.`)
    },
    (err: unknown) => {
      const why = err instanceof Error ? err.message : String(err)
      process.stderr.write(`daemon: kill_and_respawn of ${name} ${err instanceof NotReplaced ? 'not started' : 'failed'}: ${why}\n`)
      recordHandoffFailed(handoffId, err)
      if (err instanceof NotReplaced) return
      return safeSend(info.threadId, `⚠️ restarting \`${name}\` fresh failed: ${why}\nThe next message to it starts it again, fresh.`)
    },
  ).catch(() => {})
}

async function shouldSkipRemoteRetry(host: Host, letter: string): Promise<boolean> {
  try {
    const res = await host.runTask({ kind: 'stat', path: letter })
    // Skip retry when the letter already has bytes, or when the host refused / could not stat (avoid spamming).
    return !res.ok || (res.exists && res.size > 0)
  } catch {
    return true
  }
}

function askHandoff(info: SessionInfo, pct: number, line: 'full' | 'cache'): void {
  const trigger = line === 'cache' ? 'auto-cache' : 'auto-full'
  const ask = (retry = false) => requestHandoff(info, { channelId: info.threadId, threadId: info.threadId, trigger, contextPct: pct, retry })
  const askedAt = nowMs()
  const letter = ask(false)
  const at = envPercent('AUTO_CONVERGE_PCT')
  if (at !== undefined && pct >= at) setMarks(info, 'convergeTold')  // already asked to hand off at/above the converge line
  setTimeout(() => {
    // A handed-off session has left the registry; a newer request (a manual `handoff`) owns the session now; a session that wrote its letter is already on its way;
    // one that marked itself complete has nothing to hand off; one that was messaged or called a hydra tool since the ask is not ignoring it.
    const stillEligible = () => registry.get(info.sessionId) === info && info.handoffArtifact === letter && info.lastActive <= askedAt && !isSessionComplete(info) && canAskHandoff(info)
    const retry = () => {
      try { ask(true) } catch (err) { process.stderr.write(`daemon: auto-handoff retry failed for ${info.tmuxName}: ${err}\n`) }
    }
    if (!stillEligible()) return
    const host = hosts.of(info)
    // Keep the local check synchronous so retry timing does not gain an extra microtask.
    if (host === hosts.local) {
      if (Bun.file(letter).size > 0) return
      retry()
      return
    }
    void shouldSkipRemoteRetry(host, letter).then(skip => {
      if (!skip && stillEligible()) retry()
    })
  }, HANDOFF_RETRY_MS)
}

/**
 * Whether this session can hand off: it holds the `handoff` tool, the tool gate's own answer. A restricted or write-confined session, a guest
 * and an orchestrator do not, so none is asked or nudged to do what it cannot.
 */
export const canHandOff = (info: SessionInfo): boolean => isToolAllowed(info.sessionId, 'handoff')

/**
 * Whether this session can be replaced at its line: under a letter, it must hold the handoff tool to write one; under kill_and_respawn hydra
 * does the replacing, so any of the specialist's own sessions can be (a guest is never the specialist's).
 */
const canBeReplaced = (info: SessionInfo, protocol: HandoffProtocol): boolean =>
  protocol === 'kill_and_respawn' ? info.sessionType !== 'thread_guest' : canHandOff(info)

/** A live session that can be replaced and that nobody is waiting on: safe to interrupt with a handoff request, or to restart fresh. */
export function canAskHandoff(info: SessionInfo, protocol: HandoffProtocol = handoffProtocolFor(info)): boolean {
  if (!canBeReplaced(info, protocol) || !transport.has(info.sessionId)) return false
  if (isSessionWorking(info) || getProtocolContext(info.sessionId)) return false
  return ![...pendingPermissions.values()].some(p => p.sessionId === info.sessionId)
}

/** Replace a session that is safe to interrupt, by its protocol: ask for a letter, or restart it fresh. */
function replace(info: SessionInfo, protocol: HandoffProtocol, pct: number, line: 'full' | 'cache'): void {
  if (protocol === 'kill_and_respawn') restartFresh(info, pct, line)
  else askHandoff(info, pct, line)
}

function cacheHandoff(info: SessionInfo, pct: number, now: number): void {
  if (!autoHandoffOn('CACHE')) {
    if (hasMark(info, 'cacheAsked')) abandonPendingHandoff(info.sessionId, 'auto-cache')
    clearMarks(info, 'cacheAsked'); idleSince.delete(info.sessionId); return
  }
  if (Number.isNaN(pct)) return
  const protocol = handoffProtocolFor(info)
  // Below the threshold, or finished under a letter protocol: re-arm and close any pending automatic cache ask so a later handoff cannot claim it.
  if (pct < CACHE_HANDOFF_LINE || (protocol === 'letter' && isSessionComplete(info))) {
    if (hasMark(info, 'cacheAsked')) abandonPendingHandoff(info.sessionId, 'auto-cache')
    clearMarks(info, 'cacheAsked'); idleSince.delete(info.sessionId); return
  }
  if (hasMark(info, 'cacheAsked') || !engineProfile(info.engine).hasHourPromptCache) return
  if (isSessionWorking(info)) { idleSince.delete(info.sessionId); return }
  const since = idleSince.get(info.sessionId) ?? idleSince.set(info.sessionId, now).get(info.sessionId)!
  const idleMs = now - Math.max(info.lastActive, since)
  if (idleMs < CACHE_HANDOFF_IDLE_MS || !canAskHandoff(info, protocol)) return  // the cheap clock first: canAskHandoff can run a tmux call
  process.stderr.write(`daemon: cache handoff: ${info.tmuxName} at ${pct}%, idle ${Math.round(idleMs / 60_000)}m\n`)
  replace(info, protocol, pct, 'cache')
  // Marked once the request went out: one that threw (disk) is tried again on the next poll.
  const full = fullHandoffLine(info)
  setMarks(info, 'cacheAsked', ...(full.on && pct >= full.pct ? ['fullAsked' as const] : []))  // this request already answers the full-context case
}

function fullHandoff(info: SessionInfo, pct: number): void {
  const line = fullHandoffLine(info)
  if (!line.on) {
    if (hasMark(info, 'fullAsked')) abandonPendingHandoff(info.sessionId, 'auto-full')
    clearMarks(info, 'fullAsked'); return
  }
  if (Number.isNaN(pct)) return
  const protocol = handoffProtocolFor(info)
  if (pct < line.pct || (protocol === 'letter' && isSessionComplete(info))) {
    if (hasMark(info, 'fullAsked')) abandonPendingHandoff(info.sessionId, 'auto-full')
    clearMarks(info, 'fullAsked'); return
  }
  if (hasMark(info, 'fullAsked') || !canAskHandoff(info, protocol)) return
  if (protocol === 'letter') process.stderr.write(`daemon: full handoff: ${info.tmuxName} at ${pct}%\n`)
  replace(info, protocol, pct, 'full')
  setMarks(info, 'fullAsked', ...(autoHandoffOn('CACHE') && pct >= CACHE_HANDOFF_LINE ? ['cacheAsked' as const] : []))  // this request already answers the cold-cache case
}

/** The nudge's last sentence, for the built-in text and a local converge.md's {{then}}: when the handoff comes, and whether hydra will ask. */
function convergeThen(info: SessionInfo, pct: number, line: { pct: number; on: boolean }): string {
  if (!line.on) return 'Hand off at the next natural break.'
  const full = line.pct
  if (pct < full) return `At ${full}% hydra asks you to hand off.`
  return hasMark(info, 'fullAsked') ? 'Hydra has already asked you to hand off: do it at the next natural break.' : 'Hydra asks you to hand off the next time you are idle.'
}

function convergeNudge(info: SessionInfo, pct: number, now: number): void {
  const at = envPercent('AUTO_CONVERGE_PCT')
  if (at === undefined) { clearMarks(info, 'convergeTold'); return }
  if (Number.isNaN(pct)) return
  if (pct < at || isSessionComplete(info)) { clearMarks(info, 'convergeTold'); return }
  if (hasMark(info, 'convergeTold')) return
  // Only a session that writes a letter has anything to converge toward: a kill_and_respawn successor reads no letter.
  if (!canHandOff(info) || handoffProtocolFor(info) !== 'letter' || !transport.has(info.sessionId) || getProtocolContext(info.sessionId)) return
  const line = fullHandoffLine(info)
  const then = convergeThen(info, pct, line)
  process.stderr.write(`daemon: converge nudge: ${info.tmuxName} at ${pct}%\n`)
  const body = readHandoffTemplate('converge', { pct: String(pct), full: line.on ? String(line.pct) : '', then, session: info.tmuxName })
    ?? `[system] You are at ${pct}% context. Start converging toward a handoff: finish or park side work, and write what you've learned where your successor will read it. ${then}`
  transport.sendOrQueue(info.sessionId, {
    type: 'notification',
    content: `${body}\n${FINISHED_SESSION_ESCAPE}`,
    meta: { chat_id: info.threadId, message_id: '', user: 'system', user_id: 'system', ts: new Date(now).toISOString() },
  })
  setMarks(info, 'convergeTold')
}

/** The converge nudge and both automatic handoffs for one session; called by the session-health poll with the session's context percent. */
export function autoHandoff(info: SessionInfo, pct: number, now: number): void {
  const before = JSON.stringify(info.autoHandoff)
  try {
    cacheHandoff(info, pct, now)
    fullHandoff(info, pct)
    convergeNudge(info, pct, now)  // last, so a nudge that throws can't stop a handoff
  } finally {
    if (JSON.stringify(info.autoHandoff) !== before) registry.persist()
  }
}
