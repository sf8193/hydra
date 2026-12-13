// The relaunch login-outage.ts asks for when a session's sign-in should change: onto the fallback when it stops on a lapsed
// login, and back onto the login once that is renewed. The session is ended and revived in its thread (resume, else fork,
// else fresh), and that launch takes the sign-in the engine now chooses (infra/claude-signin.ts). daemon.ts binds it at start.

import { registry, threadRegistry } from '../sessions/registry.js'
import { getSpecialist, targetKeyForThread, withTargetLock } from '../sessions/specialists.js'
import { awaitingReply, busyFrom } from '../sessions/idle-limit.js'
import { sessionLiveAsync } from '../sessions/session-activity.js'
import { reviveThread } from './recovery.js'
import type { SessionRef, SignInRelaunch } from './login-outage.js'

const REASON = {
  fallback: 'login lapsed — relaunching on the fallback sign-in',
  login: 'login renewed — relaunching on the login',
} as const

export async function relaunchForSignIn(p: SessionRef, onto: 'fallback' | 'login'): Promise<SignInRelaunch> {
  // The lock a delivery's fill takes (recovery.ts recoverLocked): a specialist's own session's is the specialist's, else the thread's.
  // Under another, a message arriving between the kill and the new start could fill a second session.
  const key = getSpecialist(p.tmuxName) ? p.tmuxName : targetKeyForThread(p.threadId)
  return withTargetLock(key, async () => {
    const info = registry.get(p.sessionId)
    const thread = threadRegistry.get(p.threadId)
    // Ended or moved while it waited for the lock: nothing of it to relaunch here.
    if (!info || !thread || registry.getByThread(p.threadId) !== p.sessionId) return { ok: false, reason: 'the session was no longer in its thread' }
    // Back to the login only between turns: a session working, blocked on a person, or owing a reply is left for a later try.
    if (onto === 'login' && (awaitingReply(info) || busyFrom(await sessionLiveAsync(info)))) return { ok: false, reason: 'busy', busy: true }
    const out = await reviveThread({
      // Hydra ends it on purpose, to start it again: its parent hears "killed by hydra", not a crash.
      thread, orphan: { info, reason: REASON[onto], ended: 'killed by hydra' },
      // Not a person asking, but not a crash loop either: one move per lapse, and login-outage moves a session once per FALLBACK_REPEAT_MS.
      backoffKey: key, ignoreBackoff: true,
    })
    return out.ok
      ? { ok: true, method: out.method, sessionId: out.result.sessionId, tmuxName: out.result.name }
      : { ok: false, reason: out.reason }
  })
}
