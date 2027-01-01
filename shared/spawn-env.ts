import { FALLBACK_TOKEN_VAR } from './claude-signin.js'
import { sourcedEnvNames } from './env-parse.js'
/**
 * tmux panes inherit RLIMIT_NOFILE from the tmux *server*, not from whoever ran
 * `new-session`. A server started by launchd carries the macOS default of 256
 * and holds it for its entire lifetime, so a shell with a high limit still
 * spawns constrained panes.
 *
 * Headroom is the lesser reason to raise it. The greater one is diagnostic:
 * bun attributes unrelated startup failures to "possibly due to low max file
 * descriptors", quoting whatever ceiling is in effect. Under a low ceiling that
 * message is emitted for faults with no descriptor involvement at all — a
 * permission denial on the working directory reads identically to exhaustion.
 * Raising the limit removes the false attribution along with the constraint.
 *
 * Separated by `;` rather than `&&`, with stderr discarded, so a shell that
 * rejects the call still runs the command.
 */
export const TMUX_PANE_FD_LIMIT = 65536

export function withRaisedFdLimit(command: string): string {
  return `ulimit -n ${TMUX_PANE_FD_LIMIT} 2>/dev/null; ${command}`
}

export const SCRUBBED_SPAWN_VARS = [
  // The Slack connector's default tokens: only the Slack connector may hold them. HYDRA_SLACK_USER_TOKEN reads as the
  // operator. Names hydra.toml declares as tokens (Slack apps, the Discord gateway, [hosts.*], each [mcp_servers.*] token_env) are added to these by registerSpawnVars.
  'SLOPBOT_SLACK_APP_TOKEN', 'SLOPBOT_SLACK_BOT_TOKEN',
  'HYDRA_SLACK_APP_TOKEN', 'HYDRA_SLACK_BOT_TOKEN', 'HYDRA_SLACK_USER_TOKEN',
  // The chat gateway's own tokens (infra/config.ts reads them from capturedSpawnVars): the daemon alone connects to the chat service,
  // and a session reaches it only through the daemon's socket.
  'DISCORD_BOT_TOKEN', 'SLACK_BOT_TOKEN', 'SLACK_APP_TOKEN',
  // The fallback Claude sign-in token (shared/claude-signin.ts FALLBACK_TOKEN_VAR): the daemon and the CLI hand it to a launch
  // that needs it, as CLAUDE_CODE_OAUTH_TOKEN; no session holds it otherwise.
  FALLBACK_TOKEN_VAR,
] as const

/** The shape of an environment variable name: the one rule hydra.toml's `*_token_env` keys and the scrub share. */
export const ENV_NAME_RE = /^[A-Z_][A-Z0-9_]*$/

/** Prefix for remote-host authentication tokens (`[hosts.<name>]`), scrubbed from every session. */
export const HOST_TOKEN_PREFIX = 'HYDRA_HOST_TOKEN_'

/** Default token env var name for a remote host name (`mini-2` → `HYDRA_HOST_TOKEN_MINI_2`). */
export const defaultHostTokenEnv = (name: string): string =>
  `${HOST_TOKEN_PREFIX}${name.toUpperCase().replace(/-/g, '_')}`

/**
 * Variables no token may live in, because scrubbing one would strip it from every session: what a shell, tmux, git, ssh
 * and Claude need, and hydra's own controls (a name under a prefix below, other than HYDRA_SLACK_* and HYDRA_HOST_TOKEN_*, which are tokens).
 */
export const NEVER_SCRUBBED: ReadonlySet<string> = new Set([
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TMUX', 'TERM', 'PWD', 'TMPDIR', 'LANG',
  'ANTHROPIC_API_KEY', 'GH_TOKEN', 'SSH_AUTH_SOCK',
])
export const NEVER_SCRUBBED_PREFIXES: readonly string[] = ['HYDRA_', 'CLAUDE_', 'LC_', 'XDG_']

/** True for built-in daemon/auth variables that are scrubbed from spawns and must never be reused by `[voice]`. */
export const isReservedTokenVar = (name: string): boolean =>
  (SCRUBBED_SPAWN_VARS as readonly string[]).includes(name) || name.startsWith('HYDRA_SLACK_') || name.startsWith(HOST_TOKEN_PREFIX)

/** Why a name can't hold a token (it is a variable sessions need), or undefined when it can. */
export function tokenVarRefusal(name: string): string | undefined {
  if (isReservedTokenVar(name)) return undefined
  if (NEVER_SCRUBBED.has(name) || NEVER_SCRUBBED_PREFIXES.some(p => name.startsWith(p))) return 'is a variable sessions need'
  return undefined
}

/** Why `name` cannot be a token variable: its shape, or `tokenVarRefusal`. */
export const spawnVarRefusal = (name: string): string | undefined =>
  ENV_NAME_RE.test(name) ? tokenVarRefusal(name) : 'is not an environment variable name'

// The one store of what is scrubbed. Invariant: names only accumulate for the life of the daemon; a name dropped from
// hydra.toml stays scrubbed. `captured` is every value taken out of an environment, for the daemon's own use.
const registered = new Set<string>()
const captured: Record<string, string> = {}

/** Empties what registerSpawnVars added and the captured values. For tests only. */
export function _resetScrubbedForTesting(): void {
  registered.clear()
  for (const k of Object.keys(captured)) delete captured[k]
}

/** The names scrubbed from every spawn right now: the fixed ones, then those hydra.toml names as tokens. */
export function scrubbedSpawnVars(): readonly string[] {
  return [...SCRUBBED_SPAWN_VARS, ...registered]
}

// Removes them, so nothing the daemon forks can inherit them. Returns what this call took.
export function captureSpawnVars(env: NodeJS.ProcessEnv = process.env): Readonly<Record<string, string>> {
  const taken: Record<string, string> = {}
  for (const k of Object.keys(env)) {
    const value = env[k]
    if (value === undefined || !k.startsWith(HOST_TOKEN_PREFIX)) continue
    if (ENV_NAME_RE.test(k)) registered.add(k)
    // Malformed keys still leave env/captured so they cannot leak, without entering registered (tmux sweep expects ENV_NAME_RE).
    else { taken[k] = value; captured[k] = value; delete env[k] }
  }
  for (const v of scrubbedSpawnVars()) {
    const value = env[v]
    if (value !== undefined) { taken[v] = value; captured[v] = value }
    delete env[v]
  }
  return Object.freeze(taken)
}

export type SpawnVarRefusal = { name: string; reason: string }

/**
 * Adds variables hydra.toml names as token variables to the scrubbed set, and takes their values out of `env` now.
 * A name that isn't a variable's shape, or that sessions need (PATH), is refused, not added: the loader rejects those,
 * so this is the backstop for a config that did not go through it.
 */
export function registerSpawnVars(names: readonly string[], env: NodeJS.ProcessEnv = process.env): { added: string[]; refused: SpawnVarRefusal[] } {
  const added: string[] = []
  const refused: SpawnVarRefusal[] = []
  for (const v of names) {
    const reason = spawnVarRefusal(v)
    if (reason) { refused.push({ name: v, reason }); continue }
    if (!(SCRUBBED_SPAWN_VARS as readonly string[]).includes(v) && !registered.has(v)) { registered.add(v); added.push(v) }
    if (env[v] !== undefined) { captured[v] = env[v]!; delete env[v] }
  }
  return { added, refused }
}

/** Every scrubbed value this process has taken out of an environment, including those of names registered after boot. */
export function capturedSpawnVars(): Readonly<Record<string, string>> {
  return { ...captured }
}

export function scrubbedSpawnEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = { ...base }
  for (const v of scrubbedSpawnVars()) delete env[v]
  for (const v of Object.keys(env)) if (v.startsWith(HOST_TOKEN_PREFIX)) delete env[v]
  return env
}

/**
 * What a restricted or write-confined session keeps of the names the state `.env` sets: what a shell, tmux and Claude need
 * (NEVER_SCRUBBED and its prefixes, minus the two credentials in it: `GH_TOKEN` and `SSH_AUTH_SOCK`), hydra's own control settings
 * (`HYDRA_*`, `CHAT_PLATFORM`, `DISCORD_STATE_DIR`: where the bridge finds the daemon), and Claude's own (`CLAUDE_*`, and
 * `ANTHROPIC_API_KEY`, the key its engine signs in with: a session's shell can read it). Every other name the `.env` sets is
 * unset in that session's shell. An allowlist: a name added to the `.env` tomorrow is out until it is listed. It covers what the
 * `.env` sets, not what the daemon's own shell or a frozen tmux server carry; `HYDRA_SLACK_*` and `HYDRA_HOST_TOKEN_*` are tokens, scrubbed from every session first.
 */
const NEVER_SCRUBBED_CREDENTIALS = new Set(['GH_TOKEN', 'SSH_AUTH_SOCK'])
export const STATE_ENV_KEEP: ReadonlySet<string> = new Set([
  ...[...NEVER_SCRUBBED].filter(n => !NEVER_SCRUBBED_CREDENTIALS.has(n)), 'CHAT_PLATFORM', 'DISCORD_STATE_DIR',
])
export const STATE_ENV_KEEP_PREFIXES: readonly string[] = NEVER_SCRUBBED_PREFIXES
// Shell variables a shell will not let a script unset: an `unset` of one fails and would abort the launch's `&&` chain.
const SHELL_READONLY = new Set(['PPID', 'UID', 'EUID', 'GID', 'EGID', 'SHELLOPTS', 'BASHOPTS', 'BASH_VERSINFO'])

/** The names the state `.env` sets that a restricted or write-confined session does not keep: the daemon reads the file at boot, so this is final per boot. */
export function stateEnvUnsets(names: Iterable<string> = sourcedEnvNames()): string[] {
  return [...new Set(names)]
    .filter(n => /^[A-Za-z_][A-Za-z0-9_]*$/.test(n) && !SHELL_READONLY.has(n) && (isReservedTokenVar(n) || (!STATE_ENV_KEEP.has(n) && !STATE_ENV_KEEP_PREFIXES.some(p => n.startsWith(p)))))
    .sort()
}

// A session's identity. Claude and omp export their own at launch. A process started from a session's
// shell inherits that session's; codex must not, so any it inherited is dropped and only what its caller names as
// its own (`own`: its session token) is set. HYDRA_SESSION_TOKEN is the one the daemon checks: the others are what
// a session says of itself (shared/caller.ts).
export const SESSION_IDENTITY_VARS = ['HYDRA_SESSION_ID', 'HYDRA_SESSION_NAME', 'HYDRA_THREAD_ID', 'HYDRA_SESSION_TYPE', 'HYDRA_RESTRICTED', 'HYDRA_WRITE_CONFINED', 'HYDRA_SESSION_TOKEN'] as const

export function codexSpawnEnv(extra: NodeJS.ProcessEnv = {}, own: Partial<Record<typeof SESSION_IDENTITY_VARS[number], string>> = {}): NodeJS.ProcessEnv {
  const env = scrubbedSpawnEnv({ ...process.env, ...extra })
  for (const v of SESSION_IDENTITY_VARS) delete env[v]
  return { ...env, ...own }
}
