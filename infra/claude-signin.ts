// Carrying out a Claude launch's sign-in, on the machine that runs the session: its API key, else the login or the fallback token
// (shared/claude-signin.ts decideSignIn). With neither a key nor a fallback set, a launch is left as it is. A key is handed to the
// pane by a 0600 file, because a running tmux server keeps the environment it started with. With a fallback set, each launch reads
// the login's status, with no token in the probe's environment, and either unsets CLAUDE_CODE_OAUTH_TOKEN (the login; a token a tmux
// server was started with must not outrank it) or hands it the fallback, by file too. Main's launch (cli/main-signin.ts), every Claude
// session's (engines/claude-engine.ts, and host/local-launch.ts on a remote machine) and an ask_predecessor fork's take the same choice.
// Must NOT import infra/config.ts: `hydra host connect` runs without chat tokens.

import { execFile, execFileSync } from 'child_process'
import { promisify } from 'util'
import { CLAUDE_OAUTH_TOKEN_VAR } from '../shared/constants.js'
import { API_KEY_VAR, decideSignIn, FALLBACK_TOKEN_VAR, parseLoginStatus, type ClaudeLoginStatus, type ClaudeSignIn } from '../shared/claude-signin.js'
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

/** This machine's Anthropic API key. Not scrubbed from spawns, so it is read from the environment itself. */
export const apiKeyFromEnv = (env: NodeJS.ProcessEnv = process.env): string | undefined => env[API_KEY_VAR]?.trim() || undefined

export const hasOwnClaudeFallback = (): boolean => Boolean(fallbackToken())
/** Whether this machine signs a launch in without the login: an API key or a fallback token of its own. */
export const hasOwnClaudeAuth = (env?: NodeJS.ProcessEnv): boolean => Boolean(apiKeyFromEnv(env)) || hasOwnClaudeFallback()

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

/** A launch's sign-in with the secret it hands over. */
export type LaunchSignIn =
  | (Extract<ClaudeSignIn, { via: 'api-key' }> & { key: string })
  | Extract<ClaudeSignIn, { via: 'login' }>
  | (Extract<ClaudeSignIn, { via: 'fallback' }> & { token: string })

async function decideFromStatus(configDir: string, now: number): Promise<ReturnType<typeof decideSignIn>> {
  const fresh = cached && cached.configDir === configDir && now - cached.at < STATUS_TTL_MS
  return decideSignIn(fresh ? cached!.status : await readStatus(configDir, now), now, lapsedLogin)
}

/** What a launch here would sign in with, were a fallback token at hand: the API key, else what the login's status (read at most once a minute) decides. */
export async function probeClaudeSignIn(configDir: string, now: number = nowMs()): Promise<ClaudeSignIn> {
  if (apiKeyFromEnv()) return { via: 'api-key' }
  return decideFromStatus(configDir, now)
}

const withToken = (signIn: ReturnType<typeof decideSignIn>, token: string): LaunchSignIn => signIn.via === 'login' ? signIn : { ...signIn, token }

export type SignInOpts = {
  /** The daemon's fallback token, sent to a remote machine. */
  externalFallback?: string
  /** False for a confined launch: it may hold the API key, never the fallback token. */
  allowFallback?: boolean
  /** The daemon asked, heard that this machine's login holds, and kept its token: the login is the choice, not read again. */
  loginHolds?: boolean
}

/** This launch's sign-in, or null when there is neither an API key nor a fallback token it may take (the launch is unchanged). */
export async function claudeSignIn(configDir: string, now: number = nowMs(), opts: SignInOpts = {}): Promise<LaunchSignIn | null> {
  const key = apiKeyFromEnv()
  if (key) return { via: 'api-key', key }
  const token = opts.allowFallback === false ? undefined : fallbackToken() ?? (opts.externalFallback?.trim() || undefined)
  if (!token) return opts.loginHolds ? { via: 'login', until: null } : null
  return withToken(await decideFromStatus(configDir, now), token)
}

/** The same, read now, for a one-shot process (the CLI starting main, preflight). */
export function claudeSignInSync(configDir: string, now: number = nowMs()): LaunchSignIn | null {
  const key = apiKeyFromEnv()
  if (key) return { via: 'api-key', key }
  const token = fallbackToken()
  return token ? withToken(decideSignIn(loginStatusIO.readSync(configDir), now), token) : null
}

/** Writes a secret to a file and returns the step that exports it. */
export type SignInStage = { oauth: (token: string) => string; apiKey: (key: string) => string }

/** A launch line's sign-in steps. The API key and the login unset a token the pane may have inherited; the key and the fallback are exported from the file `stage` writes. */
export function signInSteps(signIn: LaunchSignIn, stage: SignInStage): string[] {
  if (signIn.via === 'fallback') return [stage.oauth(signIn.token)]
  const unset = `unset ${CLAUDE_OAUTH_TOKEN_VAR}`
  return signIn.via === 'api-key' ? [unset, stage.apiKey(signIn.key)] : [unset]
}

/** The same choice for a process hydra starts directly, not in a pane (an ask_predecessor fork): its environment, which holds the API key already. */
export function signInEnv(signIn: LaunchSignIn | null, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (!signIn) return env
  const out = { ...env }
  if (signIn.via === 'fallback') out[CLAUDE_OAUTH_TOKEN_VAR] = signIn.token
  else delete out[CLAUDE_OAUTH_TOKEN_VAR]
  return out
}

/** One line for a log or a notice: which sign-in, and until when or why. Never the token. */
export function describeSignIn(signIn: ClaudeSignIn): string {
  if (signIn.via === 'api-key') return API_KEY_VAR
  if (signIn.via === 'fallback') return `the fallback token (${signIn.why})`
  return signIn.until ? `the claude.ai login (until ${signIn.until})` : 'the claude.ai login (until when is not known)'
}

export function _resetSignInForTesting(): void { cached = null; lapsedLogin = undefined }
