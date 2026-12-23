// A relaunch: a session ended and started again in its thread by resume (else fork, else fresh), so the new launch loads its engine's
// tools and sign-in afresh while the conversation, worktree and thread stay. Only at a quiet moment: never in a turn, never owing a reply.
// Three ask for it: the sign-in move (login-fallback.ts), `hydra relaunch <name>`, and a boot whose tool definitions changed (an
// engine whose sessions keep the tools they loaded: EngineAdapter.toolsFixedAtLaunch). The asked ones wait here until their session is quiet.

import { createHash } from 'crypto'
import { existsSync, readFileSync } from 'fs'
import { join } from 'path'
import { STATE_DIR } from '../infra/config.js'
import { atomicWriteFileSync } from '../infra/atomic-write.js'
import { registry, threadRegistry, type SessionInfo } from '../sessions/registry.js'
import { getSpecialist, targetKeyForThread, withTargetLock } from '../sessions/specialists.js'
import { awaitingReply, busyFrom } from '../sessions/idle-limit.js'
import { sessionLiveAsync } from '../sessions/session-activity.js'
import { occupancy } from '../sessions/session-reachability.js'
import { occupied } from '../sessions/occupancy.js'
import { UNIVERSAL_TOOLS } from '../shared/tool-definitions.js'
import { reviveThread } from './recovery.js'
import type { SessionRef, SignInRelaunch } from './login-outage.js'

/** What a relaunch did: which tier ran and the session it started, or why it could not (busy: in a turn or owing a reply, so later). */
export type Relaunched = SignInRelaunch

/**
 * Relaunch `p` in its thread now. `quietOnly`: a session in a turn, blocked on a person, or owing a reply is refused as busy, to try again
 * later. Under the lock a delivery's fill takes, so a message arriving between the kill and the new start cannot fill a second session.
 */
export async function relaunchInThread(p: SessionRef, reason: string, quietOnly: boolean): Promise<Relaunched> {
  // The lock a delivery's fill takes (recovery.ts recoverLocked): a specialist's own session's is the specialist's, else the thread's.
  const key = getSpecialist(p.tmuxName) ? p.tmuxName : targetKeyForThread(p.threadId)
  return withTargetLock(key, async () => {
    const info = registry.get(p.sessionId)
    const thread = threadRegistry.get(p.threadId)
    // Ended or moved while it waited for the lock: nothing of it to relaunch here.
    if (!info || !thread || registry.getByThread(p.threadId) !== p.sessionId) return { ok: false, reason: 'the session was no longer in its thread' }
    if (quietOnly && (awaitingReply(info) || busyFrom(await sessionLiveAsync(info)))) return { ok: false, reason: 'busy', busy: true }
    const out = await reviveThread({
      // Hydra ends it on purpose, to start it again: its parent hears "killed by hydra", not a crash.
      thread, orphan: { info, reason, ended: 'killed by hydra' },
      // Not a person asking, but not a crash loop either: each relaunch is asked for once.
      backoffKey: key, ignoreBackoff: true,
    })
    return out.ok
      ? { ok: true, method: out.method, sessionId: out.result.sessionId, tmuxName: out.result.name }
      : { ok: false, reason: out.reason }
  })
}

/** The relaunches asked for and not yet done, by session id: each waits for its session's quiet moment (relaunchWaiting). */
const waiting = new Map<string, { ref: SessionRef; reason: string }>()
const refOf = (info: SessionInfo): SessionRef => ({ tmuxName: info.tmuxName, sessionId: info.sessionId, threadId: info.threadId })

/** Where the tool definitions' hash of the last boot is kept, with the sessions a change of them still has to relaunch. */
const TOOLS_FILE = () => join(STATE_DIR, 'tools-served.json')
export type ToolsServed = { hash: string; relaunch: string[] }
/** The hash of the tool definitions this build serves: what a session loads at launch. */
export const toolsHash = (): string => createHash('sha256').update(JSON.stringify(UNIVERSAL_TOOLS)).digest('hex')
const saveServed = (hash: string): void => atomicWriteFileSync(TOOLS_FILE(), `${JSON.stringify({ hash, relaunch: [...waiting.entries()].filter(([, w]) => w.reason === TOOLS_CHANGED).map(([id]) => id) } satisfies ToolsServed)}\n`)

/** Why a session is relaunched when the tools changed: its parent and its thread read it. */
export const TOOLS_CHANGED = "hydra's tools changed in this restart — relaunching by resume to load them"

/**
 * At boot: when the tool definitions served differ from the last boot's, every live session whose engine keeps the tools it loaded
 * (toolsFixedAtLaunch) is asked a relaunch. The sessions still waiting are stored beside the hash, so a restart before they are done
 * asks them again, and only them. A boot with no stored hash (the first of a build that keeps it) cannot tell what its sessions loaded, so it relaunches them all.
 */
export function relaunchOnToolsChange(sessions: readonly SessionInfo[], hash: string = toolsHash()): string[] {
  let last: ToolsServed | undefined
  try { last = existsSync(TOOLS_FILE()) ? JSON.parse(readFileSync(TOOLS_FILE(), 'utf8')) as ToolsServed : undefined } catch { last = undefined }
  const live = sessions.filter(s => occupied(occupancy(s)))
  const ids = new Set(toolsRelaunchDue(last, hash, live.map(s => ({ sessionId: s.sessionId, fixed: s.adapter.toolsFixedAtLaunch === true }))))
  const asked = live.filter(s => ids.has(s.sessionId))
  for (const s of asked) waiting.set(s.sessionId, { ref: refOf(s), reason: TOOLS_CHANGED })
  saveServed(hash)
  return asked.map(s => s.tmuxName)
}

/**
 * Which live sessions a boot relaunches for its tools, of those whose engine keeps the tools it loaded: with another hash, or none stored (a boot that
 * cannot tell what they loaded), every one; with the same hash, those a change still had waiting when the daemon last stopped.
 */
export function toolsRelaunchDue(last: ToolsServed | undefined, hash: string, live: readonly { sessionId: string; fixed: boolean }[]): string[] {
  const fixed = live.filter(s => s.fixed)
  return (!last || last.hash !== hash ? fixed : fixed.filter(s => last.relaunch.includes(s.sessionId))).map(s => s.sessionId)
}

/** Ask a relaunch of `info` at its next quiet moment. */
export function askRelaunch(info: SessionInfo, reason: string): void { waiting.set(info.sessionId, { ref: refOf(info), reason }) }
/** Whether a relaunch of the session waits. */
export const relaunchWaits = (sessionId: string): boolean => waiting.has(sessionId)

let draining = false
/**
 * Relaunches each asked session that is quiet now; one in a turn or owing a reply waits for a later call. One that ended or that the
 * relaunch refuses for good is dropped, with a line in the log. daemon.ts calls this after each probe pass.
 */
export async function relaunchWaiting(): Promise<void> {
  if (draining || !waiting.size) return
  draining = true
  try {
    let toolsDone = false
    for (const [id, w] of [...waiting]) {
      const r = await relaunchInThread(w.ref, w.reason, true).catch((err): Relaunched => ({ ok: false, reason: err instanceof Error ? err.message : String(err) }))
      if (!r.ok && r.busy) continue
      waiting.delete(id)
      toolsDone ||= w.reason === TOOLS_CHANGED
      process.stderr.write(r.ok ? `daemon: relaunch: ${w.ref.tmuxName} relaunched as ${r.tmuxName} (${r.method})\n` : `daemon: relaunch: ${w.ref.tmuxName} not relaunched: ${r.reason}\n`)
    }
    if (toolsDone) saveServed(toolsHash())
  } finally { draining = false }
}
