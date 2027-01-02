import { HOLD_TOOL } from './holds.js'
import { WAIT_TOOL } from './waits.js'
export const DEFAULT_MODEL = 'claude-sonnet-5-6[1m]'
export const DEFAULT_REVIEW_ROUNDS = 20
export const MAX_REVIEW_ROUNDS = 20

export function normalizeReviewRounds(value?: number): number {
  return Number.isFinite(value) ? Math.max(1, Math.min(Math.floor(value!), MAX_REVIEW_ROUNDS)) : DEFAULT_REVIEW_ROUNDS
}
export const TRANSCRIBE_TMUX = 'hydra-transcribe'

// Idle limit: how long an ephemeral session may go without a person posting in its thread
// before the daemon nudges it, then reaps it. The daemon enforces it; the jobs CLI validates
// `idle_ttl` with the same parser when jobs.toml is read, before any spawn.
export const DEFAULT_IDLE_TTL_MS = 30 * 60_000
// Long enough for a session that waits days on a reply; well under setTimeout's ~24.8-day ceiling.
export const MAX_IDLE_TTL_MS = 7 * 86_400_000

/** `90m`, `12h`, `4d` (any case, surrounding space ignored) → ms. Null when malformed, zero, or over `maxMs`. */
export function parseDuration(s: string, maxMs: number): number | null {
  const m = s.trim().match(/^(\d+)(m|h|d)$/i)
  if (!m) return null
  const unit = m[2].toLowerCase()
  const ms = parseInt(m[1], 10) * (unit === 'm' ? 60_000 : unit === 'h' ? 3_600_000 : 86_400_000)
  return ms > 0 && ms <= maxMs ? ms : null
}

/** An idle limit: a duration up to MAX_IDLE_TTL_MS. */
export const parseIdleTtl = (s: string): number | null => parseDuration(s, MAX_IDLE_TTL_MS)

/** How long a `hydra deliver` key may be remembered (`--idempotency-ttl`): a retry that late is still a duplicate. */
export const MAX_DELIVER_IDEMPOTENCY_TTL_MS = 7 * 86_400_000
export const parseIdempotencyTtl = (s: string): number | null => parseDuration(s, MAX_DELIVER_IDEMPOTENCY_TTL_MS)

/** Largest message `hydra deliver` accepts, to any target. */
export const DELIVER_MAX_MESSAGE_BYTES = 10_000

export const BRIDGE_SHUTDOWN_GRACE_MS = 1_000

/** In the state dir: an alert the watchdog (a fresh process, no chat connection) leaves for the daemon to post. */
export const WATCHDOG_ALERT_FILE = 'watchdog-alert.json'
/** In the state dir: the step of its boot the daemon last reached (infra/boot-step.ts), which the watchdog reads when it finds the daemon frozen. */
export const BOOT_STEP_FILE = 'boot-step.json'
/** In the state dir: the daemon's specialist pointers (sessions/specialists.ts), which `hydra migrate` also writes. */
export const SPECIALIST_THREADS = 'specialist-threads.json'

// Slack Socket Mode's keepalive, for both Slack connections (the gateway and the Slack connector). The client
// pings every third of this timeout (5 s) and drops its socket once the last pong is older than the timeout. After
// a block of the event loop the overdue ping runs before the waiting pong is read, so the pong ages by the whole
// block: at the SDK's default of 5 s, any block of about 4 s dropped the socket. At 15 s a block shorter than the
// timeout less one ping (SLACK_SOCKET_SAFE_BLOCK_MS, 10 s) never drops it; 10–15 s may, depending on where in the
// ping cycle it lands. The cost: a dead socket is noticed up to 10 s later, and the SDK waits this long times the
// failed attempts before each reconnect (15 s, not 5 s, after a drop).
export const SLACK_CLIENT_PING_TIMEOUT_MS = 15_000
export const SLACK_SOCKET_SAFE_BLOCK_MS = SLACK_CLIENT_PING_TIMEOUT_MS - SLACK_CLIENT_PING_TIMEOUT_MS / 3

/** Said after Slack's count of an app's connections when it is not sure, in the daemon log and `hydra health`. */
export const UNSURE_COUNT = '(one may be a socket this daemon had just lost)'

// Spinning, for every process Hydra watches. A process is hot when the CPU it used since the
// previous sample, over the wall time since then, is at least SPIN_CPU_PERCENT of one core; it
// is spinning when hot for SPIN_CONSECUTIVE_SAMPLES samples in a row. The daemon's vitals tick
// samples every session's bridge and Claude, byte's included (once a minute; only an idle
// session counts as spinning); the watchdog samples the daemon itself (every 120s). The 2026-11-08 Bun busy-spin held the daemon and bridges at ~100%.
export const SPIN_CPU_PERCENT = 90
export const SPIN_CONSECUTIVE_SAMPLES = 2

/** A `ps` cputime field in seconds. macOS prints `mmm:ss.cc`, Linux `[[dd-]hh:]mm:ss`: read right to left. */
export function parseCpuTime(raw: string): number | undefined {
  const m = raw.trim().match(/^(?:(\d+)-)?(\d+(?:\.\d+)?(?::\d+(?:\.\d+)?){0,2})$/)
  if (!m) return undefined
  const [s = 0, min = 0, h = 0] = m[2].split(':').map(Number).reverse()
  return (Number(m[1] ?? 0) * 24 + h) * 3600 + min * 60 + s
}

export const KNOWN_MODELS = new Set([
  'claude-opus-5-6',
  'claude-opus-5-5',
  'claude-opus-5',
  'claude-sonnet-5-6',
  'claude-sonnet-5-5',
  'claude-sonnet-5',
  'claude-fable-5-2',
  'claude-fable-5-1',
  'claude-fable-5',
  'claude-opus-4-8',
  'claude-opus-4-7',
  'claude-opus-4-6',
  'claude-opus-4-5-20251101',
  'claude-haiku-4-5-20251001',
  'claude-sonnet-4-5-20250929',
])

/** Short aliases for chat commands like `spawn sonnet: topic`. Each engine's own aliases live in its profile (shared/engines/<engine>.ts). */
export const MODEL_ALIASES = ENGINE_PROFILES.claude.aliases

/** A bare known model ID (e.g. `claude-opus-5-5`) gets the same 1M window as its alias, so the window hydra records matches what claude runs. */
export function withContextSuffix(model: string): string {
  const full = `${model}[1m]`
  return Object.values(MODEL_ALIASES).includes(full) ? full : model
}

export const CODEX_MODEL_ALIASES = ENGINE_PROFILES.codex.aliases
export const OMP_MODEL_ALIASES = ENGINE_PROFILES.omp.aliases

/** omp provider for a model id: Codex models are gpt-*, everything else is Claude. */
export function ompProvider(model: string): 'openai-codex' | 'anthropic' {
  return model.startsWith('gpt-') ? 'openai-codex' : 'anthropic'
}

export const AGY_MODEL_ALIASES = ENGINE_PROFILES.agy.aliases

/** Every engine's chat aliases in engine order, built once from ENGINE_PROFILES. */
export const ENGINE_ALIAS_ENTRIES: ReadonlyArray<{ alias: string; model: string; engine: EngineName; label: string }> =
  (Object.entries(ENGINE_PROFILES) as Array<[EngineName, EngineProfile]>).flatMap(([engine, profile]) =>
    Object.entries(profile.aliases).map(([alias, model]) => ({ alias, model, engine, label: profile.label })),
  )
export const ENGINE_ALIAS_KEYS: readonly string[] = ENGINE_ALIAS_ENTRIES.map(e => e.alias)

// Validate aliases at load time. Every engine's alias keys go unescaped into router regexes.
const ALIAS_KEY_RE = /^[a-z0-9-]+$/
for (const { alias, engine } of ENGINE_ALIAS_ENTRIES) {
  if (!ALIAS_KEY_RE.test(alias)) throw new Error(`${engine} alias "${alias}" contains invalid characters — must be [a-z0-9-]`)
}
for (const [key, id] of Object.entries(MODEL_ALIASES)) {
  if (!KNOWN_MODELS.has(id.replace(/\[1m\]$/, ''))) throw new Error(`MODEL_ALIASES["${key}"] points to unknown model "${id}"`)
}

/** Regex fragment matching any alias key, for use in router patterns.
 *  Sorted longest-first so prefix aliases (e.g. 'sonnet' vs 'sonnet-5') don't short-circuit. */
export const engineAliasPattern = (engine: EngineName) => Object.keys(ENGINE_PROFILES[engine].aliases).sort((a, b) => b.length - a.length).join('|')
export const MODEL_ALIAS_PATTERN = engineAliasPattern('claude')
export const CODEX_MODEL_ALIAS_PATTERN = engineAliasPattern('codex')
/** Longest-first regex fragment matching any engine's chat alias. */
export const ALL_ENGINE_ALIAS_PATTERN = [...ENGINE_ALIAS_KEYS].sort((a, b) => b.length - a.length).join('|')

/** Look up a chat alias. Returns the full model ID or undefined.
 *  Lowercases input — router regex 'i' flag handles matching, this handles lookup. */
function lookup<T>(table: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(table, key) ? table[key] : undefined
}

/** A model as a launch takes it, whoever names it (a spawn, a specialist's `model`, `[main] model`): an alias is its full ID, a bare known ID gets its 1M window. */
export function resolveLaunchModel(raw: string): string {
  return resolveModelAlias(raw) ?? withContextSuffix(raw)
}

export function modelAliasOf(model: string | undefined): string | undefined {
  const id = model?.trim()
  if (!id) return undefined
  const alias = ENGINE_ALIAS_ENTRIES.find(e => e.model === id || e.model === withContextSuffix(id))?.alias
  return alias ?? (id.startsWith('claude-') ? id.replace(/\[1m\]$/i, '').replace(/^claude-/, '') : undefined)
}

/**
 * The engine a model belongs to, read from ENGINE_PROFILES: an alias (an `omp-` alias is omp, an agy alias (`neon`) is agy, Codex's four are codex, the Claude
 * table is claude; a Claude alias with Claude Code's `[1m]` too), a full id with an engine's id prefix (`claude-*`, with or without `[1m]`; `gpt-*` is Codex's;
 * `gemini-*` is agy's), or a name an engine's CLI takes as its own (`cliNames`: `opusplan`, a Bedrock id). Undefined for a name it cannot place: an unknown model.
 */
export function engineOfModel(raw: string): EngineName | undefined {
  const id = raw.replace(/\[1m\]$/i, '')
  // `[1m]` is Claude Code's suffix, so only Claude's aliases take it: `astra[1m]` is no Codex model.
  const fromAlias = resolveAnyEngineAlias(raw)?.engine ?? (id !== raw && resolveModelAlias(id) ? 'claude' : undefined)
  if (fromAlias) return fromAlias
  return (Object.entries(ENGINE_PROFILES) as Array<[EngineName, EngineProfile]>).find(([, p]) => (p.idPrefix && id.toLowerCase().startsWith(p.idPrefix)) || p.cliNames?.test(raw))?.[0]
}

/** The id prefixes that place a full model id, from the engine profiles (`claude-`, `gpt-`, `gemini-`). */
export const MODEL_ID_PREFIXES: readonly string[] = Object.values(ENGINE_PROFILES).flatMap(p => p.idPrefix ? [p.idPrefix] : [])

/** The chat refusal for a name that is no alias: chat commands take aliases only. */
export function unknownModelMessage(raw: string): string {
  return `Unknown model \`${raw}\`. Available: ${ENGINE_ALIAS_KEYS.join(', ')}`
}

/** Why a model a person wrote down is refused before anything launches it (no engine places it), naming the aliases and id prefixes; undefined when an engine places it. */
export function modelRefusal(raw: string): string | undefined {
  return engineOfModel(raw) ? undefined : `${unknownModelMessage(raw)}, or a full id starting ${MODEL_ID_PREFIXES.join(', ')}`
}

/**
 * A raw model, as any launch path names it, resolved to the model to run and the engine that runs it. With no `engine`, an alias or id prefix
 * picks its engine from ENGINE_PROFILES (no alias appears in two profiles), and a name none places runs as Claude's. Every place a person
 * writes a model (hydra.toml, a template, spawn_session, `hydra spawn --model`, `hydra specialist set --model`, a chat command) refuses or
 * ignores such a name, so it comes from an environment default (HYDRA_MODEL and its kin) or a record an older build stored. With an `engine` (the thread's history, a handoff), the alias is read in that engine's table and a full id passes through.
 */
export function resolveLaunchSelection(raw: string, engine?: EngineName): { model: string; engine: EngineName } {
  const run = engine ?? engineOfModel(raw) ?? 'claude'
  if (run === 'claude') return { model: resolveLaunchModel(raw), engine: run }
  return { model: lookup(ENGINE_PROFILES[run].aliases, raw.toLowerCase()) ?? raw, engine: run }
}

/**
 * What a spawn runs, given what its caller named (`model`, `engine`, either or neither): the engine, and the model id it launches with.
 * Neither named: the spawn default (`spawnDefault`), on the engine its model belongs to. An engine named with no model: that engine's own
 * default (its profile's `defaultModel`): `undefined` for an engine that asks its own runtime (Codex), the Claude default (`claudeDefaultModel`)
 * for one that runs Claude's models. The one answer for the launch (`doSpawnSession`) and for a post that says who a run's session is (`runHeader`).
 */
export function resolveSpawnTarget(model: string | undefined, engine: EngineName | undefined): { model: string | undefined; engine: EngineName } {
  if (model) return resolveLaunchSelection(model, engine)
  if (!engine) return spawnDefault()
  const { defaultModel, aliases } = ENGINE_PROFILES[engine]
  return { engine, model: defaultModel === 'own' ? undefined : defaultModel === 'spawn' ? claudeDefaultModel() : aliases[defaultModel.alias] }
}

/** The spawn default, HYDRA_MODEL (else DEFAULT_MODEL), read the way `spawn <alias>:` reads a model: an alias is its full id, and its engine is the one the model belongs to. */
export function spawnDefault(): { model: string; engine: EngineName } {
  return resolveLaunchSelection(spawnModel())
}

/** The model a launch takes when it names none and its engine runs the Claude default (`defaultModel: 'spawn'`): the spawn default when it is
 *  a model of DEFAULT_MODEL's engine, else DEFAULT_MODEL. A default of another engine (HYDRA_MODEL=neon) is never sent to Claude. */
export function claudeDefaultModel(): string {
  const d = spawnDefault()
  return d.engine === engineOfModel(DEFAULT_MODEL) ? d.model : DEFAULT_MODEL
}

/** Why a `read_only` spawn is refused: the engine it runs, as `resolveSpawnTarget` resolves it (a named model's, a fork's source's, else the spawn default's), cannot enforce it. Undefined when it can. */
export function readOnlyRefusal(model: string | undefined, engine: EngineName | undefined, modelNamed: boolean): string | undefined {
  const runs = ENGINE_PROFILES[resolveSpawnTarget(model, engine).engine]
  return runs.enforcesReadOnly ? undefined : `read_only is not enforced on ${runs.label} sessions${modelNamed ? '' : ` (the spawn default, HYDRA_MODEL, is ${runs.label}'s)`} — name a Claude model`
}

/** What main starts on without `[main] model`: Claude Code runs it, so the Claude default (`claudeDefaultModel`), and why HYDRA_MODEL was passed over when it is another engine's. */
export function mainDefaultModel(): { model: string; from: 'HYDRA_MODEL' | 'the default'; passedOver?: string } {
  const raw = process.env.HYDRA_MODEL?.trim(), spawns = spawnDefault(), model = claudeDefaultModel()
  if (!raw || model === spawns.model) return { model, from: raw ? 'HYDRA_MODEL' : 'the default' }
  return { model, from: 'the default', passedOver: `HYDRA_MODEL (${raw}) runs on ${ENGINE_PROFILES[spawns.engine].label}, and main runs on Claude, so main starts on the default` }
}

/** What a review run's sessions start on when the review names no model: HYDRA_REVIEW_MODEL, read as `spawnDefault` reads HYDRA_MODEL, else the spawn default. */
export function reviewDefault(): { model: string; engine: EngineName } {
  const raw = process.env.HYDRA_REVIEW_MODEL?.trim()
  return raw ? resolveLaunchSelection(raw) : spawnDefault()
}

/** What the default models in the daemon's `.env` start, and the sessions each is for: the text of a warning when no engine places one. */
const DEFAULT_MODEL_VARS = [
  { name: 'HYDRA_MODEL', starts: 'a spawn that names no model starts Claude Code on it' },
  { name: 'HYDRA_REVIEW_MODEL', starts: 'a review that names no model starts its reviewers in Claude Code on it' },
] as const

/** Why a default model in the daemon's `.env` is wrong, one line each, for `hydra config check` and `hydra health`: no engine places it, so Claude Code is started on it. Empty when each is unset or placed. */
export function defaultModelProblems(): string[] {
  return DEFAULT_MODEL_VARS.flatMap(({ name, starts }) => {
    const raw = process.env[name]?.trim()
    if (!raw || !modelRefusal(raw)) return []
    return [`${name} is \`${raw}\`, which no engine runs: ${starts}, and Claude Code may refuse it. Use an alias (${ENGINE_ALIAS_KEYS.join(', ')}) or a full id starting ${MODEL_ID_PREFIXES.join(', ')}`]
  })
}

/** The model id an engine's alias names, or undefined. */
export function resolveEngineAlias(engine: EngineName, alias: string): string | undefined {
  return lookup(ENGINE_PROFILES[engine].aliases, alias.toLowerCase())
}

/** Resolve a chat alias across every engine's profile (`opus`, `sol`, `omp-sonnet`, `neon`, …). No alias appears in two profiles (shared/__tests__/constants.test.ts). */
export function resolveAnyEngineAlias(alias: string): { model: string; engine: EngineName } | undefined {
  const key = alias.toLowerCase()
  for (const [engine, profile] of Object.entries(ENGINE_PROFILES) as Array<[EngineName, EngineProfile]>) {
    const model = lookup(profile.aliases, key)
    if (model) return { model, engine }
  }
  return undefined
}
export const resolveModelAlias = (alias: string) => resolveEngineAlias('claude', alias)
export const resolveCodexModelAlias = (alias: string) => resolveEngineAlias('codex', alias)
export const resolveOmpModelAlias = (alias: string) => resolveEngineAlias('omp', alias)
export const resolveAgyModelAlias = (alias: string) => resolveEngineAlias('agy', alias)

/** Strip [1m] context-window suffix and check against known models. */
export function isKnownModel(id: string): boolean {
  return KNOWN_MODELS.has(id.replace(/\[1m\]$/, ''))
}

/** Context window of a launch model: `[1m]` = 1M, any other known model = 200k, unknown or missing = null.
 *  A mid-session /model switch is read from the pane, not this (see transcriptContext in infra/usage.ts). */
export function contextWindowOf(model: string | undefined): number | null {
  if (model?.startsWith('gemini-')) return 1_048_576   // what agy reports for every model it lists
  if (!model || !isKnownModel(model)) return null
  return model.endsWith('[1m]') ? 1_000_000 : 200_000
}

// Late-bound (reads env per call, not frozen at import time). Intentional behavioral
// change from the original SPAWN_MODEL constant — consistent with maxChunkLimit().
export function spawnModel(): string {
  return process.env.HYDRA_MODEL?.trim() || DEFAULT_MODEL
}

/** Extract a model alias prefix from text using colon syntax (e.g. "fable: topic").
 *  Colon is required to disambiguate from English words like "opus" or "fable".
 *  Returns the resolved full model ID and remaining text. */
export function extractModelPrefix(raw: string): { model?: string; rest?: string } {
  const match = raw.match(/^(\S+?):\s*([\s\S]*)$/)
  if (!match) return { rest: raw }
  const resolved = resolveModelAlias(match[1])
  if (!resolved) return { rest: raw }
  return { model: resolved, rest: match[2]?.trim() || undefined }
}

// ---------------------------------------------------------------------------
// Session identity — session type + capability-based tool access
// ---------------------------------------------------------------------------

import { homedir } from 'os'
import { join } from 'path'
import type { ToolName } from './tool-definitions.js'
import { ENGINE_PROFILES, type EngineName, type EngineProfile } from './engines/index.js'
import { gatewayProfile, isChatPlatform } from './gateways/index.js'

/** The state dir a platform's daemon uses unless HYDRA_STATE_DIR points elsewhere: the one its profile names, else ~/.claude/channels/<platform>. */
export const platformStateDir = (platform: string) =>
  join(homedir(), (isChatPlatform(platform) && gatewayProfile(platform).stateDir) || join('.claude', 'channels', platform))

// Spawned sessions launch with CLAUDE_CONFIG_DIR set to this, so transcripts land under it.
export function claudeConfigDir(): string {
  return process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')
}

/** ~/.codex, or HYDRA_CODEX_ROOT, which tests point at a temp dir (test-setup.ts). Codex's login lives here as auth.json. */
export function codexRoot(): string {
  return process.env.HYDRA_CODEX_ROOT ?? join(homedir(), '.codex')
}

/** agy's own login file, relative to the home folder. */
export const AGY_LOGIN_FILE = join('.gemini', 'oauth_creds.json')

/** The Gemini key file in a state dir; its presence puts every agy session in API-key mode. */
export const AGY_API_KEY_NAME = 'agy-api-key'

/** The variable Claude Code signs in with ahead of a claude.ai login (a long-lived token from `claude setup-token`). */
export const CLAUDE_OAUTH_TOKEN_VAR = 'CLAUDE_CODE_OAUTH_TOKEN'
export type { ToolName }

/**
 * What a session is in its thread. Whether it is a restricted specialist is not a type: it is the boolean `restricted` on its launch
 * policy (app/restricted.ts), so a restricted session is stored as the owner it is.
 */
export type SessionType = 'master_orchestrator' | 'thread_owner' | 'thread_guest'

/** Message meta a session gets for a chat it is bound to (bind_session): whether the bot was tagged. The reply guard expects no answer to an untagged one. */
export const BOT_TAGGED = { key: 'bot_tagged', yes: 'yes', no: 'no' } as const

/**
 * Where a session's base tools come from: its type, or `restricted`, a restricted specialist's. It speaks only in its own conversation, so it has none
 * of the tools that reach another thread, watch or the operator's account (spawn, kill, peek, list, handoff, bind, watch, ask_predecessor),
 * and no capability grants it any. `send_to_thread` it keeps only toward the specialists its `sends_to` names (app/sends-to.ts).
 */
export type ToolBase = SessionType | 'restricted'

export const BASE_TOOLS: Readonly<Record<ToolBase, ReadonlySet<ToolName>>> = {
  master_orchestrator: new Set([
    'reply', 'react', 'edit_message', 'delete_message', 'pin_message', 'unpin_message', 'fetch_messages',
    'download_attachment', 'send_to_thread', 'set_description',
    'list_sessions', 'peek_session', 'create_thread',
    'watch_pr', 'unwatch_pr', 'list_watches', 'adopt_worktree', 'report_github_post',
    'spawn_session', 'kill_session', 'disown_session', 'review_session', 'bind_session',
    // Account-wide usage: byte's mod reports it, so one reporter feeds the alerts.
    'report_usage',
  ]),
  thread_owner: new Set([
    'reply', 'react', 'edit_message', 'delete_message', 'pin_message', 'unpin_message', 'fetch_messages',
    'download_attachment', 'send_to_thread', 'set_description', 'set_progress',
    'list_sessions', 'peek_session', 'spawn_session', 'kill_session', 'disown_session', 'review_session', 'bind_session',
    'watch_pr', 'unwatch_pr', 'list_watches', 'adopt_worktree', 'report_github_post', 'handoff', WAIT_TOOL, HOLD_TOOL, 'decision', 'answer_decision', 'void_decision', 'act_and_report',
  ]),
  thread_guest: new Set([
    'reply', 'fetch_messages', 'react', 'edit_message', 'pin_message', 'unpin_message',
    'download_attachment', 'set_description', 'set_progress',
    'advance', 'extend_phase',
  ]),
  // Each is checked against the session's own conversation where it is called (bridge-dispatch `restrictedRefusal`), not only here.
  restricted: new Set([
    'reply', 'react', 'edit_message', 'delete_message', 'pin_message', 'unpin_message', 'fetch_messages',
    'download_attachment', 'set_description', 'set_progress',
    // Its one way to speak to another session: only the specialists in its sends_to, quoted, capped and labelled (app/sends-to.ts).
    'send_to_thread',
    // Its own reminder and holds on its own thread: they name no place and start nothing.
    WAIT_TOOL, HOLD_TOOL,
  ]),
}

/**
 * What a write-confined session (`can_only_write_to`) holds: a restricted session's tools without `send_to_thread`, and no capability adds to them.
 * It runs on the operator's account and the daemon acts with that authority for every bridge call, so it holds nothing that starts, lists, reads,
 * messages or ends another session. Derived from `restricted`, so the two never drift into separate lists.
 */
export const CONFINED_TOOLS: ReadonlySet<ToolName> = new Set([...BASE_TOOLS.restricted].filter(t => t !== 'send_to_thread'))

export type Capability = 'protocol_context' | 'protocol_spawn' | 'main_handoff'
// Derived by tool-surface from session state, never stored: not a Capability, so addCapability, a protocol phase and the loader all refuse it.
export type DerivedCapability = 'predecessor' | 'conversations'

export const CAPABILITY_TOOLS: Readonly<Record<Capability, ReadonlySet<ToolName>>> = {
  protocol_context: new Set<ToolName>(['advance', 'extend_phase']),
  protocol_spawn: new Set<ToolName>(['spawn_session', 'kill_session', 'peek_session']),
  // Main only: it clears its own context in place. A registry orchestrator must not get it — its successor would lose the orchestrator tools.
  main_handoff: new Set<ToolName>(['handoff']),
}

export const DERIVED_CAPABILITY_TOOLS: Readonly<Record<DerivedCapability, ReadonlySet<ToolName>>> = {
  predecessor: new Set<ToolName>(['ask_predecessor']),
  // A session that holds Slack conversations of its own (tool-surface holdsConversations): it binds threads to itself.
  conversations: new Set<ToolName>(['bind_conversation', 'unbind_conversation']),
}

export const ALL_CAPABILITY_TOOLS: Readonly<Record<Capability | DerivedCapability, ReadonlySet<ToolName>>> = { ...CAPABILITY_TOOLS, ...DERIVED_CAPABILITY_TOOLS }

// One fork turn of ask_predecessor: the daemon's limit, and the client-side wait for tools that run longer than the default.
export const ASK_PREDECESSOR_TIMEOUT_MS = 180_000
export const LONG_TOOL_TIMEOUTS_MS: Readonly<Record<string, number | undefined>> = {
  ask_predecessor: ASK_PREDECESSOR_TIMEOUT_MS + 30_000,
}

export const DELETE_REACTIONS: readonly string[] = ['hocho', '🔪']

export function normalizeReaction(emoji: string): string {
  return emoji.replace(/::skin-tone-\d+$/, '').replace(/[\u{1F3FB}-\u{1F3FF}\u{FE0F}]/gu, '')
}

export function isDeleteReaction(emoji: string): boolean {
  return DELETE_REACTIONS.includes(normalizeReaction(emoji))
}

const THUMBS_UP = ['+1', 'thumbsup', '👍']
const THUMBS_DOWN = ['-1', 'thumbsdown', '👎']

/** True for a 👍, false for a 👎, undefined for any other reaction. */
export function thumbOf(emoji: string): boolean | undefined {
  const e = normalizeReaction(emoji)
  return THUMBS_UP.includes(e) ? true : THUMBS_DOWN.includes(e) ? false : undefined
}

export const SESSION_LABELS = ['review', 'build', 'investigate'] as const

export const isSessionLabel = (name: string): name is SessionLabel =>
  (SESSION_LABELS as readonly string[]).includes(name)
export type SessionLabel = typeof SESSION_LABELS[number]

// Leading or trailing only: the topic is a prompt, and matching anywhere ate prose out of it.
const LABEL_ALT = SESSION_LABELS.join('|')
const LABEL_LEADING = new RegExp('^--(' + LABEL_ALT + ')(?:\\s+|$)')
const LABEL_TRAILING = new RegExp('\\s--(' + LABEL_ALT + ')$')

export function parseSessionLabel(topic: string): { label?: SessionLabel; topic: string } {
  let label: SessionLabel | undefined
  let rest = topic.trim()
  for (;;) {
    const lead = rest.match(LABEL_LEADING)
    if (lead) {
      label ??= lead[1] as SessionLabel
      rest = rest.slice(lead[0].length)
      continue
    }
    const trail = rest.match(LABEL_TRAILING)
    if (trail) {
      label ??= trail[1] as SessionLabel
      rest = rest.slice(0, trail.index).trim()
      continue
    }
    break
  }
  return label ? { label, topic: rest } : { topic: rest }
}

export function byteTmuxName(platform: string): string {
  return process.env.BYTE_SESSION_NAME || `${platform}-byte`
}

export function canonicalModel(model: string): string | undefined {
  if (isKnownModel(model)) return model
  const alias = resolveCodexModelAlias(model) ?? resolveModelAlias(model)
  if (alias) return alias
  return Object.values(CODEX_MODEL_ALIASES).includes(model) ? model : undefined
}

/** A daemon notification as a session that has no channel reads it (omp's extension, agy's pasted text): Claude's channel envelope, so every engine's model reads the same. */
export function formatNotification(content: unknown, meta: Record<string, string> = {}): string {
  const attrs = Object.entries(meta).map(([k, v]) => ` ${k}="${String(v).replace(/"/g, '&quot;')}"`).join('')
  return `<channel source="hydra"${attrs}>\n${typeof content === 'string' ? content : JSON.stringify(content)}\n</channel>`
}

export const HOME_STATUS_ACTION_PREFIX = 'home:status:'
/** A Slack button the app sent (`perm:`, `cfgprop:`, …): any action but the Home tab's (`home:`), which the gateway handles itself. */
export const APP_BUTTON_ACTION = /^(?!home:)/

/** The variables the Slack gateway (`CHAT_PLATFORM=slack`) reads its own Slack app's tokens from. A connector app never names them. */
export const SLACK_GATEWAY_TOKEN_ENVS = { bot: 'SLACK_BOT_TOKEN', app: 'SLACK_APP_TOKEN' } as const
/** The Discord gateway's token variable (infra/config.ts reads it from what the scrub held). */
export const DISCORD_GATEWAY_TOKEN_ENV = 'DISCORD_BOT_TOKEN'

/** Each platform's API answers here while it can be reached. */
export const DISCORD_HEALTH_URL = 'https://discord.com/api/v10/gateway'
export const SLACK_HEALTH_URL = 'https://slack.com/api/api.test'

/** Where the web page is served, on 127.0.0.1, unless HYDRA_WEB_PORT says otherwise. */
export const DEFAULT_WEB_PORT = 7433
/** The web server's second port, open only when `tailscale_login` is set: Tailscale Serve forwards to it, and all on it is remote. */
export const DEFAULT_WEB_REMOTE_PORT = 7434

/** Names the folders under an inbox that hold the copies staged for one send. */
export const CONFINED_SEND_PREFIX = 'confined-send-'

/** The largest file hydra takes in or sends on a session's behalf: attachments in, and a confined session's inbox. */
export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024

/** The Slack uploading client's deadline for each of its requests: the bytes' one is up to 25 MB, about 100 s at 2 Mbit/s. */
export const SLACK_UPLOAD_TIMEOUT_MS = 120_000
/** The most one Slack upload can take: a backstop past that client's own deadlines (it neither retries nor waits longer), as an upload is three requests in a row. */
export const SLACK_UPLOAD_BACKSTOP_MS = 3 * SLACK_UPLOAD_TIMEOUT_MS + 5_000
/** The waits before each new try of a keyed post Slack refused because it had not finished reading its pictures: at most 15 s in all, and five posts, every refused one posting nothing. */
export const PICTURE_WAITS_MS = [1000, 2000, 4000, 8000] as const
/** Those waits together: the longest a keyed post with pictures waits on Slack. */
export const PICTURE_WAITS_TOTAL_MS = PICTURE_WAITS_MS.reduce((a, b) => a + b, 0)

/** The most of one session's text hydra puts into another session's context in one message (a private send_to_thread, a relayed last message). */
export const REPORT_MAX_CHARS = 64 * 1024
/** `text`, cut to REPORT_MAX_CHARS with a note naming what was cut (`what`: "private result"). */
export const boundReport = (text: string, what: string): string =>
  text.length > REPORT_MAX_CHARS ? `${text.slice(0, REPORT_MAX_CHARS)}\n[${what} truncated at ${REPORT_MAX_CHARS} characters]` : text

/** The tools that exist only while `[decisions] enabled` is on: the tool surface leaves them out and refuses them otherwise (sessions/tool-surface.ts). */
export const DECISION_TOOL_NAMES: ReadonlySet<string> = new Set(['decision', 'answer_decision', 'void_decision', 'act_and_report'])

/** The tools that exist only while `[experiments] legibility_gate` is on: the tool surface adds them to every session while on and leaves them out otherwise (sessions/tool-surface.ts). */
export const LEGIBILITY_TOOL_NAMES: ReadonlySet<string> = new Set(['report_legibility_gate'])

/** Advertised only where the page lists tickets (sessions/tool-surface.ts reportsTickets). */
export const LINEAR_TICKET_TOOL = 'report_linear_ticket'

/** Events a PR watch (`watch_pr`) can wake its session on; omitted defaults to `['feedback', 'close']`. */
export const WAKE_ON_VALUES = ['feedback', 'green', 'close'] as const
export type WakeEvent = typeof WAKE_ON_VALUES[number]
export const DEFAULT_WAKE_ON: readonly WakeEvent[] = ['feedback', 'close']

/** Room kept on a message that carries buttons for the line its close adds, so the edit that adds it still fits: a decision card's outcome, a config proposal's Approve or Reject line. */
export const OUTCOME_ROOM = 300

/** How long a web chat's history is kept, and all that goes with it: its files, a run's posts, its tickets, the ended sessions a search finds. */
export const CHAT_KEPT_DAYS = 30
/** The most presses of one key a request to a terminal carries (a held key). */
export const MAX_PRESSES = 100
/** How often a page on screen says it is there. */
export const HERE_MS = 20_000
/** A device quiet for longer, two misses and a little, is not taken to have the app on screen, whatever its stream says. */
export const HEARD_MS = 2 * HERE_MS + 5_000

/** What a page calls the hydra it came from, where it shows others too. */
export const HOME_NAME = 'Home'
/** What the web app calls its hydra until the settings screen names it. */
export const DEFAULT_WEB_NAME = 'hydra'
/** What it may call another. */
export const HYDRA_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 -]{0,19}$/
export const isHydraName = (name: string): boolean => HYDRA_NAME_RE.test(name) && name.toLowerCase() !== HOME_NAME.toLowerCase()

/** A UUID as regex source, for a pattern to embed: the form of hydra's session ids and Claude's. */
export const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
