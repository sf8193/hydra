// A relaunch: a session ended and started again in its thread by resume (else fork, else fresh), so the new launch loads its engine's
// tools and sign-in afresh while the conversation, worktree and thread stay. Three ask for it:
// - the sign-in move (login-fallback.ts) and `hydra relaunch <name>`: said in the thread and to the parent, at once or at the next quiet moment;
// - a boot whose tool definitions changed, for an engine whose sessions keep the tools they loaded (EngineAdapter.toolsFixedAtLaunch): it only
//   marks its live sessions due, and each is relaunched when a message next reaches it, silently (relaunchOnUse).

import { createHash } from 'crypto'
import { existsSync, readFileSync } from 'fs'
import { join } from 'path'
import { STATE_DIR } from '../infra/config.js'
import { atomicWriteFileSync } from '../infra/atomic-write.js'
import { safeSend } from '../infra/util.js'
import { registry, threadRegistry, type SessionInfo } from '../sessions/registry.js'
import { getSpecialist, targetKeyForThread, withTargetLock } from '../sessions/specialists.js'
import { awaitingReply, busyFrom } from '../sessions/idle-limit.js'
import { sessionLiveAsync } from '../sessions/session-activity.js'
import { occupancy } from '../sessions/session-reachability.js'
import { occupied } from '../sessions/occupancy.js'
import { isProtocolParticipant } from '../sessions/protocol-registry.js'
import { refreshSessionVisual } from '../sessions/anchor-state.js'
import { UNIVERSAL_TOOLS } from '../shared/tool-definitions.js'
import { nowMs } from '../shared/clock.js'
import { reviveThread } from './recovery.js'
import { sessionsWithPendingReplies } from './reply-guard.js'
import type { SessionRef, SignInRelaunch } from './login-outage.js'

/** What a relaunch did: which tier ran and the session it started, or why it could not (busy: not quiet, so later). */
export type Relaunched = SignInRelaunch

/**
 * When a relaunch may run. `now`: whatever the session is doing. `quiet`: not in a turn, blocked on a person, running background work, or
 * owing a reply. `on-use`: a message is about to reach it (relaunchOnUse): quiet as above and not in a protocol run (whose participant
 * entries name this session), and silent.
 */
export type RelaunchWhen = 'now' | 'quiet' | 'on-use'

/** Whether the session is not quiet enough for `when`. On use, the message on its way has already marked the session as owing a reply
 *  (the router marks it before delivering), so an owed reply is read from the reply guard, which arms only once a message has landed. */
async function busyFor(when: RelaunchWhen, info: SessionInfo): Promise<boolean> {
  if (when === 'now') return false
  const owes = when === 'quiet' ? awaitingReply(info) : sessionsWithPendingReplies().has(info.tmuxName) || isProtocolParticipant(info.sessionId)
  return owes || busyFrom(await sessionLiveAsync(info))
}

/**
 * Relaunch `p` in its thread. Under the lock a delivery's fill takes, so a message arriving between the kill and the new start cannot fill a
 * second session. The new launch keeps the phase budget's time left and a quiet-ending session's idle limit.
 */
export async function relaunchInThread(p: SessionRef, reason: string, when: RelaunchWhen): Promise<Relaunched> {
  // The lock a delivery's fill takes (recovery.ts recoverLocked): a specialist's own session's is the specialist's, else the thread's.
  const key = getSpecialist(p.tmuxName) ? p.tmuxName : targetKeyForThread(p.threadId)
  return withTargetLock(key, async () => {
    const info = registry.get(p.sessionId)
    const thread = threadRegistry.get(p.threadId)
    // Ended or moved while it waited for the lock: nothing of it to relaunch here.
    if (!info || !thread || registry.getByThread(p.threadId) !== p.sessionId) return { ok: false, reason: 'the session was no longer in its thread' }
    if (await busyFor(when, info)) return { ok: false, reason: 'busy', busy: true }
    const budgetLeft = info.budgetDeadline !== undefined ? info.budgetDeadline - nowMs() : 0
    const out = await reviveThread({
      // Hydra ends it on purpose, to start it again: its parent hears "killed by hydra", not a crash (on use, nothing).
      thread, orphan: { info, reason, ended: 'killed by hydra' },
      // Not a person asking, but not a crash loop either: each relaunch is asked for once.
      backoffKey: key, ignoreBackoff: true,
      ...(when === 'on-use' && { silent: true as const }),
      ...(budgetLeft > 0 && { phaseBudgetMs: budgetLeft }),
      ...(info.ephemeral && info.idleTtlMs && { idleMs: info.idleTtlMs }),
    })
    if (!out.ok) return { ok: false, reason: out.reason, ...(out.tornDown && { tornDown: true as const }) }
    // Any relaunch loads the tools served now: a session due one on use is not due any more.
    if (due.delete(p.sessionId)) saveServed(toolsHash())
    return { ok: true, method: out.method, sessionId: out.result.sessionId, tmuxName: out.result.name }
  })
}

/** The relaunches asked for and not yet done (sign-in, `hydra relaunch`), by session id: each waits for its session's quiet moment (relaunchWaiting). */
const waiting = new Map<string, { ref: SessionRef; reason: string }>()
const refOf = (info: SessionInfo): SessionRef => ({ tmuxName: info.tmuxName, sessionId: info.sessionId, threadId: info.threadId })

/** Ask a relaunch of `info` at its next quiet moment. */
export function askRelaunch(info: SessionInfo, reason: string): void { waiting.set(info.sessionId, { ref: refOf(info), reason }) }
/** Whether a relaunch of the session waits. */
export const relaunchWaits = (sessionId: string): boolean => waiting.has(sessionId)

let draining = false
/**
 * Relaunches each asked session that is quiet now; one that is not waits for a later call. One that ended or that the relaunch refuses for
 * good is dropped, with a line in the log. daemon.ts calls this after each probe pass.
 */
export async function relaunchWaiting(): Promise<void> {
  if (draining || !waiting.size) return
  draining = true
  try {
    for (const [id, w] of [...waiting]) {
      const r = await relaunchInThread(w.ref, w.reason, 'quiet').catch((err): Relaunched => ({ ok: false, reason: err instanceof Error ? err.message : String(err) }))
      if (!r.ok && r.busy) continue
      waiting.delete(id)
      process.stderr.write(r.ok ? `daemon: relaunch: ${w.ref.tmuxName} relaunched as ${r.tmuxName} (${r.method})\n` : `daemon: relaunch: ${w.ref.tmuxName} not relaunched: ${r.reason}\n`)
    }
  } finally { draining = false }
}

// ---------------------------------------------------------------------------
// A tools change: due, and relaunched on use
// ---------------------------------------------------------------------------

/** The sessions a tools change left due a relaunch, by session id: each is relaunched when a message next reaches it while it is quiet. */
const due = new Set<string>()
/** Where the tool definitions' hash of the last boot is kept, with the sessions still due (`relaunch`), so a restart keeps the marks. */
const TOOLS_FILE = () => join(STATE_DIR, 'tools-served.json')
export type ToolsServed = { hash: string; relaunch: string[] }
/** The hash of the tool definitions this build serves: what a session loads at launch. */
export const toolsHash = (): string => createHash('sha256').update(JSON.stringify(UNIVERSAL_TOOLS)).digest('hex')
const saveServed = (hash: string): void => atomicWriteFileSync(TOOLS_FILE(), `${JSON.stringify({ hash, relaunch: [...due].filter(id => registry.get(id)) } satisfies ToolsServed)}\n`)
/** Whether a tools change left the session due a relaunch. */
export const relaunchDue = (sessionId: string): boolean => due.has(sessionId)

/** Why a session is relaunched on use: the daemon log says it, and nothing else does. */
export const TOOLS_CHANGED = "hydra's tools changed since it launched"
/** What the message that caused a relaunch on use carries (its `relaunched` attribute): the new launch keeps crons but not a pending wakeup. */
export const RELAUNCHED_NOTE = "to load hydra's new tools; a pending ScheduleWakeup is gone, set it again if you still need it"

/**
 * At boot: when the tool definitions served differ from the last boot's, every live session whose engine keeps the tools it loaded
 * (toolsFixedAtLaunch) is marked due; nothing is relaunched now. The marks are stored beside the hash, so a restart keeps them. A boot with
 * no stored hash (the first of a build that keeps it) cannot tell what its sessions loaded, so it marks them all.
 */
export function markToolsDue(sessions: readonly SessionInfo[], hash: string = toolsHash()): string[] {
  let last: ToolsServed | undefined
  try { last = existsSync(TOOLS_FILE()) ? JSON.parse(readFileSync(TOOLS_FILE(), 'utf8')) as ToolsServed : undefined } catch { last = undefined }
  const live = sessions.filter(s => occupied(occupancy(s)))
  const ids = new Set(toolsRelaunchDue(last, hash, live.map(s => ({ sessionId: s.sessionId, fixed: s.adapter.toolsFixedAtLaunch === true }))))
  const marked = live.filter(s => ids.has(s.sessionId))
  for (const s of marked) due.add(s.sessionId)
  saveServed(hash)
  return marked.map(s => s.tmuxName)
}

/**
 * Which live sessions a boot marks due, of those whose engine keeps the tools it loaded: with another hash, or none stored (a boot that
 * cannot tell what they loaded), every one; with the same hash, those still due when the daemon last stopped.
 */
export function toolsRelaunchDue(last: ToolsServed | undefined, hash: string, live: readonly { sessionId: string; fixed: boolean }[]): string[] {
  const fixed = live.filter(s => s.fixed)
  return (!last || last.hash !== hash ? fixed : fixed.filter(s => last.relaunch.includes(s.sessionId))).map(s => s.sessionId)
}

/** The relaunch on use in flight, by thread: every message to a session of that thread waits for it, so they land in the order they came. */
const inFlight = new Map<string, InFlight>()
/** Each relaunch on use, by the id of the session it ended: a message sent to that id after its record went follows it to the new launch. */
const byOld = new Map<string, InFlight>()
type InFlight = { old: SessionInfo; run: Promise<Relaunched> }
/** Whether the relaunch ended the session it was asked for: a refusal before anything was torn down leaves it running. */
const ended = (r: Relaunched): boolean => r.ok || r.tornDown === true

/**
 * Before a message reaches a session (bridge-transport.ts deliverToAdapter; daemon.ts sets it), by the id it was sent to and its record:
 * undefined, deliver now. Else the session to deliver to once settled. A due session that is quiet is relaunched first, silently, and the
 * message goes to the new launch; one that is not quiet gets it as it is and stays due. A message to a thread whose relaunch is in flight
 * waits for it, whichever session of the thread it names. The message that caused it carries `relaunched` (RELAUNCHED_NOTE). A relaunch that ended the session and could not start it again is said in the
 * thread, and the message is refused with why, so its sender is told.
 */
export function relaunchOnUse(sessionId: string, info: SessionInfo | undefined): Promise<SessionInfo | { to: SessionInfo; meta: Record<string, string> } | string> | undefined {
  const known = byOld.get(sessionId)
  if (known) return known.run.then(r => settled(known.old, r, known.old))
  if (!info) return undefined
  const run = inFlight.get(info.threadId)
  if (run) return run.run.then(r => settled(info, r, run.old))
  if (!due.has(info.sessionId)) return undefined
  const started: Promise<Relaunched> = relaunchInThread(refOf(info), TOOLS_CHANGED, 'on-use')
    .catch((err): Relaunched => ({ ok: false, reason: err instanceof Error ? err.message : String(err) }))
    .then(r => { reportOnUse(info, r); return r })
  // Set before anything awaits: a second message in the same tick waits for this relaunch, not a second one.
  const entry: InFlight = { old: info, run: started }
  inFlight.set(info.threadId, entry)
  byOld.set(info.sessionId, entry)
  void started.then(r => {
    if (inFlight.get(info.threadId) === entry) inFlight.delete(info.threadId)
    // Not relaunched (busy, or refused before it was ended): the id still names a running session, which takes its messages as addressed.
    if (!ended(r)) byOld.delete(info.sessionId)
  })
  // Only the message that caused it says so: the others that waited land as they are, with the new id.
  return started.then(r => {
    const to = settled(info, r, info)
    return typeof to === 'string' || to === info ? to : { to, meta: { relaunched: RELAUNCHED_NOTE } }
  })
}

/** Where a message to `to` goes once the relaunch of `old` in its thread settled: as addressed, unless the relaunch ended `to`. */
function settled(to: SessionInfo, r: Relaunched, old: SessionInfo): SessionInfo | string {
  if (to.sessionId !== old.sessionId || !ended(r)) return to
  const next = r.ok ? registry.get(r.sessionId) : undefined
  if (next) {
    // The router marked the message as one to answer on the record it chose, the one now ended: the new launch owes the answer.
    if ((to.lastUserMessageAt ?? 0) > (next.lastUserMessageAt ?? 0)) next.lastUserMessageAt = to.lastUserMessageAt
    return next
  }
  if (r.ok) return `${to.tmuxName} was relaunched and its new launch is gone`
  return `${to.tmuxName} was stopped to load hydra's new tools and did not start again: ${r.reason}`
}

/** The one log line of a relaunch on use; and, when it ended the session and could not start it again, a line in its thread. */
function reportOnUse(info: SessionInfo, r: Relaunched): void {
  if (r.ok) { process.stderr.write(`daemon: relaunch on use: ${info.tmuxName} relaunched as ${r.tmuxName} (${r.method}): ${TOOLS_CHANGED}\n`); return }
  if (r.busy) return
  due.delete(info.sessionId)
  saveServed(toolsHash())
  process.stderr.write(`daemon: relaunch on use: ${info.tmuxName} not relaunched: ${r.reason}\n`)
  // Refused before anything was torn down: it runs on, and gets the message as it is.
  if (!r.tornDown) return
  void safeSend(info.threadId, `⚠️ **${info.tmuxName}** was stopped to load hydra's new tools and did not start again: ${r.reason}. A message sent to it meanwhile was not delivered. Say \`resume\` here to bring it back.`)
  refreshSessionVisual(info.threadId, { state: 'crashed' })
}
