// Slack's app configuration token, which reads and writes an app's settings: the operator makes one once (`hydra slack auto-enable-events`), and hydra
// renews it by itself. Only the refresh token is kept, on disk at mode 0600: each use renews it for an access token that lives in memory.
// The daemon and the CLI both use this file, so what writes is passed in.
import { existsSync, readFileSync } from 'fs'
import { join } from 'path'
import { redactSlackSecrets } from '../../shared/slack-secrets.js'

/** The subcommand of `hydra slack` that takes the token. */
export const AUTO_ENABLE_EVENTS = 'auto-enable-events'

/** Where an app's settings live. */
export const slackAppUrl = (appId: string): string => `https://api.slack.com/apps/${appId}`

const CALL_TIMEOUT_MS = 15_000

export type Fetch = (url: string, init: RequestInit) => Promise<Response>
/** `sure`: Slack answered no. Not sure: no answer came, or one that says to try later, so the call may have been carried out. `code`: Slack's own error, when it gave one. */
export type SlackRefusal = { ok: false; sure: boolean; error: string; code?: string }

/** Slack's own trouble, and its rate limit: said as an error, but not about the call. */
const TRY_LATER = /^(?:ratelimited|rate_limited|internal_error|fatal_error|service_unavailable|request_timeout)$/
/** The token itself is no good. Any other refusal of a renewal (an address or network Slack does not allow, a workspace being moved) says nothing against it. */
const TOKEN_DEAD = /^(?:invalid_refresh_token|token_revoked|token_expired|account_inactive)$/

/** One call to Slack's Web API with form fields. Never throws, and no secret is in its error. */
export async function callSlack<T>(fetch: Fetch, method: string, fields: Record<string, string>, bearer?: string): Promise<{ ok: true; body: T } | SlackRefusal> {
  const no = (sure: boolean, error: string, code?: string): SlackRefusal => ({ ok: false, sure, error: redactSlackSecrets(error, [bearer ?? '', fields.refresh_token ?? '']), ...(code && { code }) })
  try {
    const res = await fetch(`https://slack.com/api/${method}`, { method: 'POST', body: new URLSearchParams(fields), signal: AbortSignal.timeout(CALL_TIMEOUT_MS), ...(bearer && { headers: { Authorization: `Bearer ${bearer}` } }) })
    if (!res.ok) return no(false, `Slack answered HTTP ${res.status} to ${method}`)
    const body = await res.json() as { ok?: boolean; error?: string }
    if (body.ok) return { ok: true, body: body as T }
    const error = body.error ?? 'unknown error'
    return no(!TRY_LATER.test(error), `Slack answered "${error}" to ${method}`, error)
  } catch (err) { return no(false, `no answer from Slack to ${method} (${err instanceof Error ? err.message : err})`) }
}

/** What is kept: a refresh token and when it was last renewed, or that it no longer works. */
type Kept = { refreshToken: string; renewedAt: number } | { refused: true; renewedAt: number }
/** What may be shown of it. */
export type TokenHealth = { renewedAt: number; refused: boolean }
export type Renewed = { ok: true; accessToken: string } | { ok: false; why: 'none' | 'refused' } | { ok: false; why: 'later'; error: string }

export const configTokenPath = (stateDir: string): string => join(stateDir, 'slack-config-token.json')

export class SlackConfigToken {
  private renewing: Promise<Renewed> | null = null
  constructor(private readonly d: { file: () => string; write: (file: string, text: string, mode: number) => void; fetch: Fetch; now: () => number }) {}

  /** Read at each use, so a token the operator hands over needs no restart. A file edited by hand into something unreadable holds no working token. */
  private kept(): Kept | null {
    if (!existsSync(this.d.file())) return null
    try { return JSON.parse(readFileSync(this.d.file(), 'utf8')) as Kept } catch { return { refused: true, renewedAt: 0 } }
  }
  private keep(k: Kept): void { this.d.write(this.d.file(), JSON.stringify(k) + '\n', 0o600) }

  health(): TokenHealth | null { const k = this.kept(); return k && { renewedAt: k.renewedAt, refused: 'refused' in k } }

  /** An access token, by renewing the kept one. One renewal at a time: apps that ask together share its answer. */
  renew(): Promise<Renewed> { return this.renewing ??= this.renewKept().finally(() => { this.renewing = null }) }

  private async renewKept(): Promise<Renewed> {
    const k = this.kept()
    if (!k) return { ok: false, why: 'none' }
    if ('refused' in k) return { ok: false, why: 'refused' }
    const r = await this.exchange(k.refreshToken)
    const now = this.kept()
    if (!now) return { ok: false, why: 'none' }   // the operator turned this off meanwhile
    // They may have handed over a new one meanwhile: theirs stands, whatever became of this one.
    const replaced = !('refreshToken' in now) || now.refreshToken !== k.refreshToken
    if (r.ok) {
      if (!replaced) this.keep({ refreshToken: r.refreshToken, renewedAt: this.d.now() })   // before the access token is used: a crash later loses nothing
      return { ok: true, accessToken: r.accessToken }
    }
    if (replaced || !TOKEN_DEAD.test(r.code ?? '')) return { ok: false, why: 'later', error: r.error }
    this.keep({ refused: true, renewedAt: k.renewedAt })
    return { ok: false, why: 'refused' }
  }

  /** Takes a refresh token the operator made: renews it at once, so a wrong one is refused here and not at the next shutoff, and keeps what Slack gives back. */
  async take(refreshToken: string): Promise<{ ok: true } | SlackRefusal> {
    const r = await this.exchange(refreshToken)
    if (!r.ok) return r
    this.keep({ refreshToken: r.refreshToken, renewedAt: this.d.now() })
    return { ok: true }
  }

  private async exchange(refreshToken: string): Promise<{ ok: true; accessToken: string; refreshToken: string } | SlackRefusal> {
    const r = await callSlack<{ token: string; refresh_token: string }>(this.d.fetch, 'tooling.tokens.rotate', { refresh_token: refreshToken })
    return r.ok ? { ok: true, accessToken: r.body.token, refreshToken: r.body.refresh_token } : r
  }
}
