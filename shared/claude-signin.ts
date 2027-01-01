// Which sign-in a Claude launch uses (docs/claude-token.md). An ANTHROPIC_API_KEY comes first: Claude takes it ahead of every other
// sign-in, so no launch that has one is on the login. The rest matters when the operator has set a fallback token. The claude.ai
// login stays first, because a session on a token loses claude.ai connectors and Remote Control. The fallback token
// (`claude setup-token`, one year) is used only when the login is gone or about to end. Deciding lives here; reading
// the login's status and carrying out the choice live in infra/claude-signin.ts.

/** Where the operator keeps the fallback token: the state `.env`. Never the variable Claude reads, which would outrank the login on every launch. */
export const FALLBACK_TOKEN_VAR = 'HYDRA_FALLBACK_OAUTH_TOKEN'
/** The API key Claude reads. */
export const API_KEY_VAR = 'ANTHROPIC_API_KEY'

/** What `claude auth status --json` says of the login, read with no token in its environment. */
export type ClaudeLoginStatus = { loggedIn: boolean; authMethod: string | null; loginExpiresAt: string | null }

/** The status from `claude auth status --json`'s output; null when it is not that shape. */
export function parseLoginStatus(text: string): ClaudeLoginStatus | null {
  let raw: unknown
  try { raw = JSON.parse(text) } catch { return null }
  if (!raw || typeof raw !== 'object' || typeof (raw as Record<string, unknown>).loggedIn !== 'boolean') return null
  const r = raw as Record<string, unknown>
  return {
    loggedIn: r.loggedIn as boolean,
    authMethod: typeof r.authMethod === 'string' ? r.authMethod : null,
    loginExpiresAt: typeof r.loginExpiresAt === 'string' ? r.loginExpiresAt : null,
  }
}

/** A launch keeps the login only while it has at least this long left, so a session does not start on a login about to end. */
export const LOGIN_MARGIN_MS = 5 * 60_000

/** A launch's sign-in: the machine's API key, the claude.ai login (until when; null when not known), or the fallback token (why). */
export type ClaudeSignIn = { via: 'api-key' } | { via: 'login'; until: string | null } | { via: 'fallback'; why: string }

/**
 * The login when it is a claude.ai login that ends after now plus the margin; otherwise the fallback, and why.
 * `lapsedLogin` is the login seen stopping a session, as a status read then named it (its end time; null when that read failed):
 * while the status still shows that login, or cannot be read, it falls back. An unreadable status with no lapse seen takes the
 * login: if the login is gone the session stops on it and is moved to the fallback, which costs one relaunch, where a wrong
 * fallback would cost a session its connectors for its life.
 */
export function decideSignIn(status: ClaudeLoginStatus | null, now: number, lapsedLogin?: string | null): Exclude<ClaudeSignIn, { via: 'api-key' }> {
  if (!status) return lapsedLogin !== undefined ? { via: 'fallback', why: 'the login stopped a session and its status cannot be read' } : { via: 'login', until: null }
  if (lapsedLogin !== undefined && status.loginExpiresAt === lapsedLogin) return { via: 'fallback', why: 'the login stopped a session; it has not been renewed since' }
  if (!status.loggedIn || status.authMethod !== 'claude.ai') return { via: 'fallback', why: 'no claude.ai login' }
  const ends = status.loginExpiresAt ? Date.parse(status.loginExpiresAt) : NaN
  if (Number.isNaN(ends)) return { via: 'fallback', why: 'the login does not say when it ends' }
  if (ends <= now + LOGIN_MARGIN_MS) return { via: 'fallback', why: `the login ${ends <= now ? 'ended' : 'ends'} ${status.loginExpiresAt}` }
  return { via: 'login', until: status.loginExpiresAt! }
}
