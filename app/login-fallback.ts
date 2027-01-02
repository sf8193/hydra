// The relaunch login-outage.ts asks for when a session's sign-in should change: onto the fallback when it stops on a lapsed
// login, and back onto the login once that is renewed. The session is ended and revived in its thread (relaunchInThread: resume,
// else fork, else fresh), and that launch takes the sign-in the engine now chooses (infra/claude-signin.ts). daemon.ts binds it at start.

import { relaunchInThread } from './relaunch.js'
import type { SessionRef, SignInRelaunch } from './login-outage.js'

const REASON = {
  fallback: 'login lapsed — relaunching on the fallback sign-in',
  login: 'login renewed — relaunching on the login',
} as const

// Onto the fallback at once: the session has already stopped. Back to the login only between turns: a session working, blocked on a
// person, or owing a reply is left for a later try.
export const relaunchForSignIn = async (p: SessionRef, onto: 'fallback' | 'login'): Promise<SignInRelaunch> => {
  const r = await relaunchInThread(p, REASON[onto], onto === 'login' ? 'quiet' : 'now')
  if (r.ok) return r
  return { ok: false, kind: r.kind === 'busy' ? 'busy' : 'failed', reason: r.reason }
}
