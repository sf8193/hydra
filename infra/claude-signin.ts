// Carrying out a Claude launch's sign-in (the choice is shared/claude-signin.ts decideSignIn). With no fallback token
// set, nothing here runs and a launch is what it always was. With one set, each launch reads the login's status, with no
// token in the probe's environment, and either unsets CLAUDE_CODE_OAUTH_TOKEN (the login; a token a tmux server was
// started with must not outrank it) or hands it the fallback, by a 0600 file, never on a command line. Main's launch
// (cli/main-signin.ts), every unconfined Claude session's (engines/claude-engine.ts) and an ask_predecessor fork's take the same choice.

import { execFile, execFileSync } from 'child_process'
import { promisify } from 'util'
import { CLAUDE_OAUTH_TOKEN_VAR } from '../shared/constants.js'
import { decideSignIn, FALLBACK_TOKEN_VAR, parseLoginStatus, type ClaudeLoginStatus, type ClaudeSignIn } from '../shared/claude-signin.js'
import { capturedSpawnVars, scrubbedSpawnEnv } from '../shared/spawn-env.js'
import { nowMs } from '../shared/clock.js'

const execFileAsync = promisify(execFile)
const STATUS_TIMEOUT_MS = 5_000
/** Launches in a burst (a boot recovery, a fill) share one read of the login. */
export const STATUS_TTL_MS = 60_000

/**
 * The fallback token, from the state `.env`. It is scrubbed from every spawn, so it is held in capturedSpawnVars: taken when this
 * process loaded the `.env` (the daemon at boot, the CLI at each run), so a changed value takes at the daemon's next start.
 */
export function fallbackToken(): string | undefined {
  return capturedSpawnVars()[FALLBACK_TOKEN_VAR]?.trim() || undefined
}

/** The probe's environment: this process's, scrubbed, for `configDir`, and with no token Claude would sign in with instead of the login. */
export function statusEnv(configDir: string, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...scrubbedSpawnEnv(base), CLAUDE_CONFIG_DIR: configDir }
  delete env[CLAUDE_OAUTH_TOKEN_VAR]
  return env
}

const ARGS = ['auth', 'status', '--json']
// A logged-out login still prints its status; use it when the command exits non-zero with one. Null when it printed none (not found, timed out).
const statusOf = (err: unknown) => parseLoginStatus(String((err as { stdout?: unknown }).stdout ?? ''))

// Every pane, fork and main runs plain `claude` in the scrubbed environment tmuxNewSession hands a session (infra/tmux-session.ts),
// so the status is read from the same program on the same PATH.
const PROGRAM = 'claude'

/** How the status is read, for a config dir. Tests replace these. */
export const loginStatusIO = {
  read: async (configDir: string): Promise<ClaudeLoginStatus | null> => {
    try {
      const { stdout } = await execFileAsync(PROGRAM, ARGS, { env: statusEnv(configDir), timeout: STATUS_TIMEOUT_MS, encoding: 'utf8' })
      return parseLoginStatus(stdout)
    } catch (err) { return statusOf(err) }
  },
  readSync: (configDir: string): ClaudeLoginStatus | null => {
    try {
      return parseLoginStatus(execFileSync(PROGRAM, ARGS, { env: statusEnv(configDir), timeout: STATUS_TIMEOUT_MS, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }))
    } catch (err) { return statusOf(err) }
  },
}

/** Whether the login in `configDir` holds, read now (what `claude` there would sign in with, given no token). */
export const claudeLoggedIn = (configDir: string): boolean => loginStatusIO.readSync(configDir)?.loggedIn === true

// A read that failed is not kept: the next launch tries again.
let cached: { configDir: string; at: number; status: ClaudeLoginStatus } | null = null
// The login seen stopping a session, as read then (its end time; null when that read failed); undefined while none was seen. The
// status can still call that login good (revoked rather than ended), so launches take the fallback while it shows that login.
// Held in the daemon: main, which the CLI starts, does not see it.
let lapsedLogin: string | null | undefined

async function readStatus(configDir: string, now: number): Promise<ClaudeLoginStatus | null> {
  const status = await loginStatusIO.read(configDir)
  cached = status ? { configDir, at: now, status } : null
  return status
}

/** A session was seen stopped on the login: the login is read now, and launches take the fallback while the status still shows it. */
export async function noteLoginLapsed(configDir: string, now: number = nowMs()): Promise<void> {
  lapsedLogin = (await readStatus(configDir, now))?.loginExpiresAt ?? null
}

/** This launch's sign-in, or null when no fallback token is available (the launch is unchanged). */
export async function claudeSignIn(configDir: string, now: number = nowMs(), externalFallback?: string): Promise<ClaudeSignIn | null> {
  if (!fallbackToken() && !externalFallback?.trim()) return null
  const fresh = cached && cached.configDir === configDir && now - cached.at < STATUS_TTL_MS
  return decideSignIn(fresh ? cached!.status : await readStatus(configDir, now), now, lapsedLogin)
}

/** The same, read now, for a one-shot process (the CLI starting main, preflight). */
export function claudeSignInSync(configDir: string, now: number = nowMs()): ClaudeSignIn | null {
  if (!fallbackToken()) return null
  return decideSignIn(loginStatusIO.readSync(configDir), now)
}

/**
 * A launch line's sign-in steps: on the login, the unset of a token the pane may have inherited; on the fallback, the step that
 * exports the token from the file `stage` writes. `stage` gets the value and returns that step; only the fallback calls it.
 */
export function signInSteps(signIn: ClaudeSignIn, stage: (token: string) => string, externalFallback?: string): string[] {
  if (signIn.via === 'login') return [`unset ${CLAUDE_OAUTH_TOKEN_VAR}`]
  // The fallback is chosen only when a local or external token is set (claudeSignIn).
  return [stage(fallbackToken() ?? externalFallback!.trim())]
}

/** The same choice for a process hydra starts directly, not in a pane (an ask_predecessor fork): its environment. */
export function signInEnv(signIn: ClaudeSignIn | null, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (!signIn) return env
  const out = { ...env }
  if (signIn.via === 'login') delete out[CLAUDE_OAUTH_TOKEN_VAR]
  else out[CLAUDE_OAUTH_TOKEN_VAR] = fallbackToken()!
  return out
}

/** One line for a log or a notice: which sign-in, and until when or why. Never the token. */
export function describeSignIn(signIn: ClaudeSignIn): string {
  if (signIn.via === 'fallback') return `the fallback token (${signIn.why})`
  return signIn.until ? `the claude.ai login (until ${signIn.until})` : 'the claude.ai login (its status could not be read)'
}

export function _resetSignInForTesting(): void { cached = null; lapsedLogin = undefined }
