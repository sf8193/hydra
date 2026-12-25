/** Parse a single .env line into [key, value], handling `export`, quotes, and inline comments. */
export function parseEnvLine(line: string): [string, string] | null {
  const m = line.trim().match(/^(?:export\s+)?(\w+)=(.*)$/)
  if (!m) return null
  let val = m[2]
  if (val.startsWith('"')) {
    val = val.slice(1)
    const end = val.indexOf('"')
    if (end !== -1) val = val.slice(0, end)
  } else if (val.startsWith("'")) {
    val = val.slice(1)
    const end = val.indexOf("'")
    if (end !== -1) val = val.slice(0, end)
  } else {
    val = val.replace(/\s+#.*$/, '').trimEnd()
  }
  return [m[1], val]
}

// Every name a sourced .env file set, whether or not the process already had it: what the files contribute to a session's environment.
const sourced = new Set<string>()

/** The names the .env files sourced in this process hold (sourceEnvText). */
export function sourcedEnvNames(): string[] {
  return [...sourced]
}

/** Empties sourcedEnvNames. For tests only. */
export function _resetSourcedEnvNamesForTesting(): void {
  sourced.clear()
}

/**
 * Environment variables that win over a state-dir `.env` when already set (non-blank) in the caller's environment:
 * - State-dir / platform selection: HYDRA_STATE_DIR, DISCORD_STATE_DIR, CHAT_PLATFORM
 * - Launcher / CLI / test-harness controls: CLAUDE_CONFIG_DIR, HYDRA_LOG, HYDRA_AUTO_RECOVER, HYDRA_PROBE_SOCK,
 *   HYDRA_NO_LAUNCHD, HYDRA_TEST_PRELOADED, HYDRA_TEST_STATE_DIR, HYDRA_CODEX_ROOT, NODE_ENV
 * - OS / shell / runtime: PATH, HOME, USER, LOGNAME, SHELL, TMUX, TMUX_TMPDIR, TERM, PWD, TMPDIR, LANG, TZ, ASDF_DATA_DIR, LC_*, XDG_*
 *
 * Everything else in a state-dir `.env` (daemon settings such as AUTO_CONVERGE_PCT, AUTO_HANDOFF_*, HYDRA_MODEL,
 * SPAWN_CWD, HYDRA_TYPED_DELIVERY_*, HYDRA_IDLE_REAP_DAYS, tokens) wins over any ambient/session/tmux value.
 */
export const CALLER_WINS_ENV: ReadonlySet<string> = new Set([
  'HYDRA_STATE_DIR', 'DISCORD_STATE_DIR', 'CHAT_PLATFORM',
  'CLAUDE_CONFIG_DIR', 'HYDRA_LOG', 'HYDRA_AUTO_RECOVER', 'HYDRA_PROBE_SOCK',
  'HYDRA_NO_LAUNCHD', 'HYDRA_TEST_PRELOADED', 'HYDRA_TEST_STATE_DIR', 'HYDRA_CODEX_ROOT', 'NODE_ENV',
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TMUX', 'TMUX_TMPDIR', 'TERM', 'PWD', 'TMPDIR', 'LANG', 'TZ', 'ASDF_DATA_DIR',
])
export const CALLER_WINS_ENV_PREFIXES: readonly string[] = ['LC_', 'XDG_']

/** Whether a non-blank value in the caller's environment beats `.env` for this variable. */
export function isCallerWinsEnv(name: string): boolean {
  return CALLER_WINS_ENV.has(name) || CALLER_WINS_ENV_PREFIXES.some(p => name.startsWith(p))
}

const STALE_DAEMON_ENV_NAMES: ReadonlySet<string> = new Set([
  'SPAWN_CWD', 'DEFAULT_SESSION_CHANNEL', 'DAEMON_SOCK', 'PARAKEET_MODEL',
])
const STALE_DAEMON_ENV_PREFIXES: readonly string[] = ['AUTO_', 'HYDRA_', 'BYTE_']

/**
 * Whether an inherited or tmux-global variable is Hydra/daemon/session config that should be dropped when launching or
 * restarting a daemon, so stale values (including ones removed from `.env`) cannot leak in. Caller-wins variables are
 * never dropped.
 */
export function isStaleDaemonEnvVar(name: string, envFileKeys?: ReadonlySet<string>): boolean {
  if (isCallerWinsEnv(name)) return false
  return Boolean(envFileKeys?.has(name)) || STALE_DAEMON_ENV_NAMES.has(name) || STALE_DAEMON_ENV_PREFIXES.some(p => name.startsWith(p))
}

/** All variable names defined in a `.env` file's text. */
export function envFileKeys(body: string): Set<string> {
  const keys = new Set<string>()
  for (const line of body.split('\n')) {
    const parsed = parseEnvLine(line)
    if (parsed) keys.add(parsed[0])
  }
  return keys
}

/**
 * Load one `.env` file's text into process.env. By default, backfills only unset or blank vars (so a blank inherited
 * value self-heals). With `{ override: true }`, overwrites any non-caller-wins variable so a state-dir `.env` beats
 * stale values inherited from a session or frozen tmux server while caller-wins variables still win.
 * Reading the files: sourceEnvFiles (infra/env-files.ts).
 */
export function sourceEnvText(body: string, opts?: { override?: boolean }): void {
  const override = opts?.override === true
  for (const line of body.split('\n')) {
    const parsed = parseEnvLine(line)
    if (!parsed) continue
    const [key, val] = parsed
    sourced.add(key)
    if ((override && !isCallerWinsEnv(key)) || (process.env[key] ?? '').trim() === '') {
      process.env[key] = val
    }
  }
}
