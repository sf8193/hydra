// engines/claude-engine.ts
//
// Claude engine adapter — wraps tmux + bridge socket communication.

import { randomUUID } from 'crypto'
import { existsSync, mkdirSync, readFileSync } from 'fs'
import { join } from 'path'
import type { SessionInfo, SessionMetadata } from '../sessions/registry.js'
import { CLAUDE_LOGIN, detectBlockingState as detectBlockingStateFn } from './claude-blocking.js'
import type { BlockingState, LoginFallback, SessionChat, LogRecord, RunningModelRecord } from './engine-adapter.js'
import { notKnownDead, type ClaudeLaunchMode, type ClaudeLaunchSpec, type Host, type HostName, type SessionLiveness } from '../shared/host-protocol.js'
import type { RemoteClaudeStatus } from '../shared/vitals-types.js'
import { buildInnerLaunchCommand, buildUnconfinedClaudeArgs, buildUnconfinedClaudeEnv, spawnLogPaths } from '../infra/claude-launch-cmd.js'
import { hosts } from '../infra/host/pool.js'
import type {
  EngineAdapter, ForkPlan, LaunchInput, LaunchResult,
  DeliveryResult, Notification,
  StopResult,
  ContextUsage, RecoverySource, RecoveryPlan, Turn,
} from './engine-adapter.js'
import { withoutIntents } from './engine-adapter.js'
import type { BridgeTransport } from '../sessions/bridge-transport.js'
import { baseModel, parseContextFooter, resolveClaudeContext, type ContextFooter } from '../shared/context-footer.js'
import { safeSend } from '../infra/util.js'
import { tmuxSync, tmuxWindowActivity } from '../infra/tmux.js'
import { exactTarget } from '../infra/tmux-target.js'
import { claude } from '../shared/engines/claude.js'
import { claudeConfigDir, contextWindowOf, isKnownModel } from '../shared/constants.js'
import { claudeSignIn, describeSignIn, fallbackToken, noteLoginLapsed, signInSteps as signInStepsFor } from '../infra/claude-signin.js'
import { lastContextTurn, projectDirName, projectsRoot, readTail, sessionTranscriptPath, transcriptPathFor, transcriptsModifiedSince } from '../infra/usage.js'
import { answeredSince, claudeTurnOutcome, defaultClaudeTurnSources, readLoginFailedTurn, readPendingWakeup, type LoginFailedTurn } from './claude-transcript.js'
import { readClaudeStatus, withOneStatusRead } from './claude-status.js'
import { readChat, readClosing } from './claude-chat.js'
import { CLAUDE_CONFIG, PLATFORM, SPAWN_LOGS_DIR, STATE_DIR } from '../infra/config.js'
import { capturedSpawnVars, stateEnvUnsets, withRaisedFdLimit } from '../shared/spawn-env.js'
import { modsExport } from '../infra/mods.js'
import { BRIDGE_CHANNEL_FLAG, BRIDGE_MCP_SERVER_KEY, BRIDGE_PLUGIN_ID, BRIDGE_TOOLS_PERMISSION, builtinPluginsOff, ownServersOffExports, ownServersOffSettings } from '../infra/plugin-manifest.js'
import { type LaunchPolicy, PolicyRefusal, remedy, type RestrictedPolicy } from '../shared/launch-policy.js'
import { RESTRICTED_MODS, serverToolRule } from './claude-names.js'
import { verifyConfinement as verifyConfinementLoaded, verifyLaunch as verifyLoaded, type Verdict } from './claude-verify.js'
import { removeTokenFiles, removeSpawnPrompt, shq, signInStage, writeSessionToken, writeSpawnPrompt } from '../infra/launch-files.js'
import { makeServerTmpDirs, removeRestrictedFiles, serverTmpDir, serverTmpRoot, writeRestrictedFiles } from '../infra/restricted-files.js'
import { sandboxedServer, sandboxIssues } from '../config/server-sandbox.js'
import { currentHydraConfig, decisionsEnabled, hydraLoadEnv } from '../infra/hydra-config.js'
import { offLimitRoots, type PrivateRoot } from '../config/restricted-workdir.js'
import type { HydraConfig, LoadEnv } from '../config/types.js'
import { bridgeServerCommands, claudeBuiltins, claudeSettingsProblems, claudeVersionRefusal, confinementRules, confinementServers, makeBrowserDirs, confinementLogLine, confinementMcp, confinementSettings } from './write-confinement.js'
import { syncDaemonBridge } from './bridge-sync.js'
import { clearNeedsAuthEntry, describeSetAt, NEEDS_AUTH_CLEARED_NOTE } from './claude-needs-auth.js'
import { isRestricted, isRestrictedPolicy } from '../shared/policy-record.js'
import { nowMs } from '../shared/clock.js'

/** What a restricted launch builds the listed servers' sandbox from, as the daemon has it now: the probes and the places to keep servers out of. */
type SandboxInputs = { env: LoadEnv; roots: PrivateRoot[] }

export const sandboxInputs = (h: HydraConfig = currentHydraConfig()): SandboxInputs => { const env = hydraLoadEnv(); return { env, roots: offLimitRoots(env, h.offLimits ?? []) } }

// What the pane-and-transcript methods read. The byte (main) has no SessionInfo, so these take only this.
export type ClaudeSubject = Pick<SessionInfo, 'tmuxName' | 'host'> & Partial<Pick<SessionInfo, 'claudeSessionId'>>
  & { sessionMetadata?: Pick<SessionMetadata, 'model'> }


/**
 * What a restricted launch writes and passes: the settings (the bridge plugin on, and the only tool permissions: the bridge's
 * and each listed server tool), and the MCP config (the listed servers, each with the `token_env` variables and nothing
 * else of the daemon's environment). Written by restricted-files.ts: mode 0600, since the MCP config holds secrets.
 */
export type RestrictedConfigInput = {
  policy: Pick<RestrictedPolicy, 'specialist' | 'servers' | 'tools'>
  /** The variables a server's `token_env` may take (the daemon's environment) and the ones its scrub held back. */
  env: NodeJS.ProcessEnv
  held: Readonly<Record<string, string>>
  sessionName: string
  /** The sandbox: the machine's probes, the places off limits, and each server's one writable folder. All injected, none read here. */
  load: Pick<LoadEnv, 'isCommand' | 'realpath'>
  roots: readonly PrivateRoot[]
  /** The folder every restricted server's folder sits in, and one server's own folder in it. */
  tmpRoot: string
  tmp: (server: string) => string
  /** Claude Code's built-in plugin ids (claudeBuiltins.list): each not known to serve no tools is turned off. Required: leaving it out would turn off only the known tool servers. */
  builtins: readonly string[]
}

export function restrictedConfig({ policy, env, held, sessionName, load, roots, tmpRoot, tmp, builtins }: RestrictedConfigInput): { settings: object; mcp: object } {
  // Listed servers run under sandbox-exec (config/server-sandbox.ts): where that cannot be set up none starts, and the launch says why.
  // The same check hydra.toml's load makes; both run in the daemon. A failure while building a profile (the temp path) is a refusal too.
  const refuse = (why: string): never => { throw new PolicyRefusal(`specialist ${policy.specialist}: ${why}. No session starts until that is fixed; after you fix it, ${remedy(sessionName)}`) }
  const why = policy.servers.length ? sandboxIssues(load.isCommand, roots) : undefined
  if (why) refuse(why)
  const sandboxed = (command: string, dir: string) => {
    try { return sandboxedServer(command, load, roots, { root: tmpRoot, dir }) } catch (err) { return refuse(err instanceof Error ? err.message : String(err)) }
  }
  return {
    settings: {
      enabledPlugins: { [BRIDGE_PLUGIN_ID]: true, ...builtinPluginsOff(builtins) },
      ...ownServersOffSettings(),
      permissions: { allow: [BRIDGE_TOOLS_PERMISSION, ...policy.servers.flatMap(s => s.tools.map(t => serverToolRule(s.name, t)))] },
    },
    mcp: {
      mcpServers: Object.fromEntries(policy.servers.map(s => [s.name, {
        type: 'stdio', ...sandboxed(s.command, tmp(s.name)),
        env: {
          ...Object.fromEntries(s.tokenEnv.map(v => {
            // doSpawnSession refused a start whose token variable is unset before it got here (app/session-lifecycle.ts), so it is set.
            return [v, (env[v] ?? held[v])!]
          })),
          // The one place the server may write is its own folder: npm's cache and the temp dir are put in it, never in ~/.npm (which a server could poison for the operator's other npx runs).
          npm_config_cache: join(tmp(s.name), 'npm-cache'),
          TMPDIR: tmp(s.name),
        },
      }])),
    },
  }
}

/** Writes this launch's settings and MCP config (restricted-files.ts); returns their paths. */
function writeRestrictedConfig(policy: RestrictedPolicy, tmuxName: string, sessionId: string): { settings: string; mcp: string } {
  // Made first: Seatbelt matches resolved paths, which the profile can only name once the folders exist.
  try { makeServerTmpDirs(tmuxName, sessionId, policy.servers.map(s => s.name)) } catch (err) {
    throw new PolicyRefusal(`specialist ${policy.specialist}: ${err instanceof Error ? err.message : String(err)}. No session starts until that is fixed; after you fix it, ${remedy(tmuxName)}`)
  }
  try {
    const { env: load, roots } = sandboxInputs()
    const { settings, mcp } = restrictedConfig({ policy, env: process.env, held: capturedSpawnVars(), sessionName: tmuxName, load, roots, tmpRoot: serverTmpRoot(), tmp: server => serverTmpDir(tmuxName, sessionId, server), builtins: claudeBuiltins.list(CLAUDE_CONFIG) })
    return writeRestrictedFiles(tmuxName, sessionId, { settings, mcp })
  } catch (err) {
    removeRestrictedFiles({ tmuxName, sessionId }, true)   // a refused launch leaves no folder behind
    throw err
  }
}

/**
 * Writes a write-confined launch's settings and MCP config (restricted-files.ts) and makes the browser's own folders in the workdir.
 * Everything that can refuse does so before a file is written; a launch that fails after leaves nothing behind.
 */
function writeConfinementConfig(w: NonNullable<LaunchPolicy['canOnlyWriteTo']>, specialist: string, tmuxName: string, sessionId: string): { settings: string; mcp: string } {
  const policy = { specialist, ...w }
  const refusal = claudeVersionRefusal(policy, tmuxName)
  if (refusal) throw new PolicyRefusal(refusal)
  const mcp = confinementMcp(policy, process.env, capturedSpawnVars())
  // The bridge is allowed by the exact command it runs, one per synced plugin folder: with none, the session could never reach its thread, so nothing starts.
  const bridgeCommands = bridgeServerCommands(CLAUDE_CONFIG)
  if (bridgeCommands.length === 0) throw new PolicyRefusal(`specialist ${specialist}: hydra's bridge plugin is not synced under ${CLAUDE_CONFIG}/plugins/cache/claude-plugins-official/discord/, so a session's server allowlist could not admit it and it would have no way to its thread. No session starts until the daemon has synced it (it does at boot); then ${remedy(tmuxName)}`)
  const settings = confinementSettings({ ...policy, bridgeCommands, builtins: claudeBuiltins.list(CLAUDE_CONFIG) })
  // An entry Claude Code's schema rejects makes it stop at an interactive "Settings Warning" and never start: refused here, never written.
  const invalid = claudeSettingsProblems(settings as { allowedMcpServers?: unknown })
  if (invalid.length) throw new PolicyRefusal(`specialist ${specialist}: the launch settings hold an entry Claude Code would reject (${invalid.join('; ')}), which stops it at a dialog and never starts the session, so no session starts. ${remedy(tmuxName)}`)
  try { makeBrowserDirs(w.workdir, w.browserProfile) } catch (err) {
    throw new PolicyRefusal(`specialist ${specialist}: cannot make its browser folders in ${w.workdir}: ${err instanceof Error ? err.message : String(err)}. No session starts until that is fixed; after you fix it, ${remedy(tmuxName)}`)
  }
  return writeRestrictedFiles(tmuxName, sessionId, { settings, mcp })
}

// Spawn env whitelist: explicit construction, not ambient inheritance. Each env var the byte
// carries gets a conscious routing decision here:
//   pass-through: shared between byte and sessions (platform, socket, config, mods)
//   override:     session-specific identity (thread and type as hookEnv gives them: '' when unknown)
//   strip:        byte-only (HYDRA_ROLE), kept from leaking into sessions
//   lineage:      the Claude session a fork continues, for hooks keyed on Claude's session_id (fresh: unset)
//   unset:        a restricted or write-confined launch keeps only the allowlisted part of the state .env (stateEnvUnsets)
function requireBridgeEndpoint(input: LaunchInput): string {
  const endpoint = hosts.of(input).bridgeEndpoint
  if (!endpoint) throw new Error(`host ${hosts.nameOf(input)} has no known bridge socket yet (not yet connected)`)
  return endpoint
}

function buildSpawnEnv(input: LaunchInput): string[] {
  const forkedFromClaudeSessionId = input.continuation?.kind === 'fork-claude' ? input.continuation.claudeSessionId : undefined
  const dropped = isRestrictedPolicy(input.policy) || input.policy?.canOnlyWriteTo ? stateEnvUnsets() : []
  return buildUnconfinedClaudeEnv(
    {
      sessionId: input.sessionId,
      tmuxName: input.tmuxName,
      threadId: input.threadId,
      sessionType: input.sessionType,
      decisionsEnabled: decisionsEnabled(),
      continued: !!input.continuation,
      ownTimers: input.ownTimers,
      platform: PLATFORM,
      forkFromClaudeSessionId: forkedFromClaudeSessionId,
    },
    {
      bridgeEndpoint: requireBridgeEndpoint(input),
      configDir: CLAUDE_CONFIG,
      modsLine: modsExport(STATE_DIR, isRestricted(input) ? RESTRICTED_MODS : undefined),
      extraBefore: dropped.length ? [`unset ${dropped.join(' ')}`] : undefined,
      afterType: [
        ...(isRestricted(input) ? ['export HYDRA_RESTRICTED=1'] : []),
        ...(input.policy?.canOnlyWriteTo ? ['export HYDRA_WRITE_CONFINED=1'] : []),
      ],
      beforeUnsetRole: isRestricted(input) || input.policy?.canOnlyWriteTo ? ownServersOffExports() : undefined,
    },
  )
}

/**
 * Claude's own timers, off in every session that has `wait_for`, and only there (`ownTimersBlocked`): it waits through hydra instead (shared/waits.ts). A constant of the
 * launch, never on the record: `SessionInfo.disallowedTools` is what this session was denied, and its successors inherit it.
 * `CronList` and `CronDelete` stay: a resume restores a cron made before the block, which goes on firing, and these are how the session ends it.
 */
export const TIMER_CREATING_TOOLS = ['CronCreate', 'ScheduleWakeup'] as const

export function resolveForkSpawnCwd(isFork: boolean, hasWorktree: boolean, spawnCwd: string, effectiveCwd: string): string {
  return (isFork && hasWorktree) ? spawnCwd : effectiveCwd
}

export function buildWorktreePromptAppend(isFork: boolean, worktreePath: string | undefined): string {
  if (isFork && worktreePath) {
    return `\n\nWORKTREE: Your isolated worktree is at ${worktreePath}. cd there before making any code changes.`
  }
  return ''
}

// ---------------------------------------------------------------------------
// Claude session ID discovery
// ---------------------------------------------------------------------------

const remoteStatus = (info: { host?: HostName; tmuxName: string }): RemoteClaudeStatus | undefined =>
  hosts.of(info) === hosts.local ? undefined : hosts.of(info).cachedSnapshot()?.claudeStatus?.[info.tmuxName]

const changedClaudeModel = (now: string | undefined, launch: string | undefined): string | undefined =>
  now?.startsWith(claude.idPrefix!) && (!launch || baseModel(now) !== baseModel(launch)) ? now : undefined

const isLocalHost = (info: { host?: HostName }): boolean => hosts.of(info) === hosts.local

export function discoverClaudeSessionId(tmuxName: string, host?: HostName): string | null {
  if (!isLocalHost({ host })) {
    return remoteStatus({ host, tmuxName })?.claudeSessionId ?? null
  }
  try {
    const panePid = tmuxSync(['list-panes', '-t', exactTarget(tmuxName), '-F', '#{pane_pid}']).trim()
    if (!panePid) return null

    // Primary: read Claude's session file at $CLAUDE_CONFIG_DIR/sessions/<pid>.json
    const sessionFile = join(claudeConfigDir(), 'sessions', `${panePid}.json`)
    try {
      const data = JSON.parse(readFileSync(sessionFile, 'utf8'))
      if (data.sessionId && data.cwd) {
        // Verify the conversation file exists (Claude creates .jsonl lazily —
        // freshly spawned sessions may not have one yet).
        // NOTE: For fork+worktree builders, data.cwd reflects Claude's launch CWD
        // (spawnCwd, e.g. /Users/sam/trading), not the worktree the builder later
        // `cd`s to via Bash. Claude's session file captures the startup CWD and does
        // not update on shell cd — so the conversation file will be found correctly.
        const projectDir = join(projectsRoot(), projectDirName(data.cwd))
        const conversationFile = join(projectDir, `${data.sessionId}.jsonl`)
        if (existsSync(conversationFile)) return data.sessionId
      }
    } catch {}

    // Fallback (Claude is a child of the pane's shell, so no <panePid>.json): the status file that names this tmux session.
    return readClaudeStatus(tmuxName)?.sessionId ?? null
  } catch {
    return null
  }
}

/**
 * Whether a launch under this policy may take the fallback token. A restricted or write-confined launch keeps only the allowlisted
 * part of the state .env (buildSpawnEnv), and a year-long operator token in its shell would undo that: it stays on the login.
 */
const takesFallback = (policy: LaunchPolicy | undefined): boolean => !isRestrictedPolicy(policy) && !policy?.canOnlyWriteTo

const CLAUDE_FALLBACK: LoginFallback = {
  goesWithout: 'claude.ai connectors and Remote Control',
  loginLapsed: () => noteLoginLapsed(CLAUDE_CONFIG),
  loginBack: async () => (await claudeSignIn(CLAUDE_CONFIG))?.via === 'login',
}

/** The same move on a remote machine, whose login is its own: it records the lapse and says when its login is back. */
const remoteFallback = (host: Host): LoginFallback => ({
  goesWithout: CLAUDE_FALLBACK.goesWithout,
  loginLapsed: async () => { await host.runTask({ kind: 'claude_auth', action: 'mark_lapsed' }) },
  loginBack: async () => (await host.runTask({ kind: 'claude_auth', action: 'status' })).status === 'login',
})

/** What a remote launch is told of the daemon's fallback token: the token itself only when the launch may take it and that machine can neither use its login nor a sign-in of its own. */
async function fallbackToSend(host: Host, policy: LaunchPolicy | undefined): Promise<Pick<ClaudeLaunchSpec, 'fallbackOAuthToken' | 'loginHolds'>> {
  const token = takesFallback(policy) ? fallbackToken() : undefined
  if (!token || host.authCapabilities().hasOwnAuth) return {}
  const auth = await host.runTask({ kind: 'claude_auth', action: 'status' })
  if (auth.status === 'login') return { loginHolds: true }
  return auth.status === 'needs-fallback' && !auth.hasOwnFallback ? { fallbackOAuthToken: token } : {}
}

// The pane is read for the transcript cross-check at most this often per session; only a `ctx:` footer is compared.
// A failed turn stops the session only while the login is still lapsed: once any session has answered since the
// failure, the login is back (renewed anywhere, by anyone) and the failure is history. A failure known to be history
// stays so; a check that found it still lapsed is reused for a short while, as every probe of every stopped session asks.
const loginBackAfter = new Set<string>()
const stillLapsedCheckedAt = new Map<string, number>()
const STILL_LAPSED_REUSE_MS = 15_000
export function stillFailedOnLogin(turn: LoginFailedTurn | null, now = nowMs()): boolean {
  if (!turn) return false
  if (!turn.at) return true
  if (loginBackAfter.has(turn.at)) return false
  const checked = stillLapsedCheckedAt.get(turn.at)
  if (checked !== undefined && now - checked < STILL_LAPSED_REUSE_MS) return true
  if (answeredSince(turn.at, transcriptsModifiedSince(Date.parse(turn.at)), readTail)) {
    loginBackAfter.add(turn.at)
    stillLapsedCheckedAt.delete(turn.at)
    return false
  }
  stillLapsedCheckedAt.set(turn.at, now)
  return true
}

const CONTEXT_CHECK_EVERY_MS = 10 * 60_000
const lastContextCheckAt = new Map<string, number>()

// ponytail: a genuinely silent Claude turn longer than this (no spinner repaint) reads not-working.
export const CLAUDE_WORKING_SILENCE_S = 10 * 60

export class ClaudeEngine implements EngineAdapter {
  readonly provider = 'claude' as const
  readonly channel = 'bridge' as const
  readonly login = CLAUDE_LOGIN
  readonly toolsFixedAtLaunch = true as const
  loginFallback(info: SessionInfo): LoginFallback | null {
    const host = hosts.of(info)
    if (!takesFallback(info.policy) || !(fallbackToken() || host.authCapabilities().hasOwnFallback)) return null
    return host === hosts.local ? CLAUDE_FALLBACK : remoteFallback(host)
  }
  constructor(private readonly transport: BridgeTransport) {}

  // Resume relaunches with --resume and is confirmed when the bridge registers.
  recoveryPlan(s: RecoverySource, opts?: { discover?: boolean }): RecoveryPlan {
    const learnedId = opts?.discover ? this.discover(s) : null
    const id = s.claudeSessionId
    const plan: RecoveryPlan = id
      ? { generic: true, resume: { kind: 'await-bridge', resumeFrom: id }, fork: { claudeSessionId: id, parentName: s.tmuxName } }
      : { generic: true, resume: null, fork: null }
    return learnedId ? { learnedId, ...plan } : plan
  }

  // Learn a missing claudeSessionId from the running pane and set it on the record.
  private discover(s: RecoverySource): string | null {
    if (s.claudeSessionId) return null
    const discovered = discoverClaudeSessionId(s.tmuxName, s.host)
    if (discovered) s.claudeSessionId = discovered
    return discovered
  }

  async askFork(plan: ForkPlan, cwd: string, question: string, timeoutMs: number, model?: string): Promise<string> {
    // Narrows the shared ForkPlan type: Claude's recoveryPlan only yields a fork that has the id.
    if (!plan.claudeSessionId) throw new Error(`ask_predecessor: ${plan.parentName} has no Claude session id to fork`)
    // Route to the predecessor's host (defaults to local when absent).
    const answer = await hosts.of({ host: plan.host }).runTask({ kind: 'ask_fork', claudeSessionId: plan.claudeSessionId, cwd, question, model, timeoutMs })
    if (!answer.ok) throw new Error(`ask_predecessor: ${answer.reason}`)
    return answer.text
  }

  isConnected(info: SessionInfo): boolean {
    return this.transport.bridges.has(info.sessionId)
  }

  turn(info: SessionInfo, sinceMs: number): Turn {
    const local = isLocalHost(info)
    const sources = local ? defaultClaudeTurnSources : {
      transcriptPathFor: () => undefined,
      readConversationForensics: () => null,
      readClaudeStatus: (name: string) => hosts.of(info).cachedSnapshot()?.claudeStatus?.[name]?.status ?? null,
    }
    const outcome = claudeTurnOutcome(info, sinceMs, sources)
    return {
      get confirmedComplete() { return outcome.confirmedComplete }, answer: outcome.answer,
      get activityAt() {
        if (!local) return remoteStatus(info)?.windowActivitySec ?? null
        try { return tmuxWindowActivity(info.tmuxName) } catch { return null }
      },
      get live() { return outcome.live },
      get backgroundWork() { return outcome.backgroundWork },
      get liveSince() { return outcome.liveSince },
      // A live turn keeps its spinner moving; a hung one (API retry loop, stuck tool) goes silent while the
      // status file still says busy, so isSessionWorking bounds the claim by pane activity.
      workingSilenceLimitS: CLAUDE_WORKING_SILENCE_S,
    }
  }

  async start(_records: readonly SessionInfo[]): Promise<void> {}

  /** What a restricted launch loaded, from its own debug file, against the policy (claude-verify.ts). */
  verifyLaunch(policy: RestrictedPolicy, launched: LaunchResult): Promise<Verdict> { return verifyLoaded(policy, launched.debugLogPath) }

  /** What a write-confined launch applied, from its own debug file, against its policy (claude-verify.ts `verifyConfinement`). */
  verifyConfinement(policy: LaunchPolicy, launched: LaunchResult): Promise<Verdict> {
    const w = policy.canOnlyWriteTo
    return w ? verifyConfinementLoaded({ ...confinementRules(w), servers: confinementServers(w) }, launched.debugLogPath) : Promise.resolve({ ok: false, why: 'the policy confines nothing to check' })
  }

  async launch(input: LaunchInput): Promise<LaunchResult> {
    try {
      return await this.launchSession(input)
    } catch (err) {
      // A local restricted or write-confined launch writes files holding token values before starting anything; a remote host cleans its own files on failure.
      if (hosts.of(input) === hosts.local) {
        removeSpawnPrompt(input)
        removeTokenFiles(input)
        if (isRestricted(input) || input.policy?.canOnlyWriteTo) removeRestrictedFiles({ tmuxName: input.tmuxName, sessionId: input.sessionId })
      }
      throw err
    }
  }

  private async launchSession(input: LaunchInput): Promise<LaunchResult> {
    const { sessionId, tmuxName, model } = input
    if (!model) throw new Error('claude engine: launched without a model')   // doSpawnSession always gives Claude one
    // The folder, flags, env and files of a launch come from the launch policy here, whatever cwd the caller passed.
    const restricted = isRestrictedPolicy(input.policy) ? input.policy : undefined
    // `can_only_write_to`: the operator's tools, started in the folder its writes are confined to, with the settings below (every start passes here).
    const writes = input.policy?.canOnlyWriteTo
    const effectiveCwd = restricted ? restricted.workdir : writes ? writes.workdir : input.cwd
    const spawnCwd = restricted ? restricted.workdir : writes ? writes.workdir : input.originalCwd
    const worktreePath = input.worktreePath
    const worktreeTarget = !!input.forkFromOriginalCwd
    const cont = input.continuation
    if (cont && cont.kind !== 'fork-claude' && cont.kind !== 'resume-claude') {
      throw new Error(`claude engine: unsupported launch continuation "${cont.kind}"`)
    }
    const forkId = cont?.kind === 'fork-claude' ? cont.claudeSessionId : undefined
    const resumeId = cont?.kind === 'resume-claude' ? cont.claudeSessionId : undefined
    const isFork = !!forkId
    const isResume = !!resumeId

    if (!isKnownModel(model)) {
      process.stderr.write(`daemon: unrecognized model ${model} — may be a new release or typo. Spawning anyway.\n`)
      if (input.threadId) void safeSend(input.threadId, `⚠️ Unrecognized model \`${model}\` — may be a new release or typo. Spawning anyway.`)
    }

    let prompt = input.prompt
    const worktreeAppend = buildWorktreePromptAppend(isFork, worktreePath)
    if (worktreeAppend) prompt += worktreeAppend

    const denied = [...new Set([...(input.ownTimers ? [] : TIMER_CREATING_TOOLS), ...input.disallowedTools ?? []])]
    // A write-confined session's built-in tools are its policy's `tools`, narrowed (never widened) by a caller's own list; absent from the policy, the caller's list rules as it always has.
    const effectiveTools = writes?.tools ? (input.tools?.length ? writes.tools.filter(t => input.tools!.includes(t)) : writes.tools) : input.tools
    if (writes?.tools && effectiveTools!.length === 0) throw new PolicyRefusal(`specialist ${input.policy!.specialist}: the tools asked for (${input.tools!.join(', ')}) leave none of the tools its policy lists (${writes.tools.join(', ')}), so no session starts. ${remedy(tmuxName)}`)

    // Remote launch: structured Host.launch RPC (no raw shell strings over the wire, confined specialists stay local).
    if (hosts.of(input) !== hosts.local) {
      if (restricted || writes) {
        throw new PolicyRefusal(`specialist ${input.policy!.specialist}: confined sessions run only on local (remote launch refused). ${remedy(tmuxName)}`)
      }
      requireBridgeEndpoint(input)
      const assignedClaudeSessionId = !isFork && !isResume ? randomUUID() : undefined
      const mode: ClaudeLaunchMode = isFork
        ? { kind: 'fork', forkFromClaudeSessionId: forkId!, prompt }
        : isResume
          ? { kind: 'resume', resumeClaudeSessionId: resumeId! }
          : { kind: 'fresh', assignedClaudeSessionId, prompt }
      const fallback = await fallbackToSend(hosts.of(input), input.policy)
      const res = await hosts.of(input).launch({
        tmuxName, sessionId, model, platform: PLATFORM, mode,
        ...(input.threadId ? { threadId: input.threadId } : {}),
        ...(input.sessionType ? { sessionType: input.sessionType } : {}),
        ...(effectiveCwd && !input.hostDefaultCwd ? { cwd: effectiveCwd } : {}),
        ...(worktreePath ? { worktreePath } : {}),
        ...(input.sessionToken ? { sessionToken: input.sessionToken } : {}),
        ...fallback,
        ...(decisionsEnabled() ? { decisionsEnabled: true } : {}),
        ...(input.continuation ? { continued: true } : {}),
        ...(input.ownTimers ? { ownTimers: true } : {}),
        ...(denied.length ? { disallowedTools: denied } : {}),
        ...(effectiveTools?.length ? { tools: effectiveTools } : {}),
      })
      if (!res.ok) throw new Error(`failed to launch on ${hosts.nameOf(input)}: ${res.reason}`)
      return {
        provider: 'claude', model,
        identity: (res.claudeSessionId ?? assignedClaudeSessionId ?? resumeId) ? { claudeSessionId: res.claudeSessionId ?? assignedClaudeSessionId ?? resumeId } : {},
        ...(res.signInVia ? { signInVia: res.signInVia } : {}),
        launchCwd: res.launchCwd,
        spawnLogPath: res.spawnLogPath,
        exitFilePath: res.exitFilePath,
        stderrLogPath: res.stderrLogPath,
        debugLogPath: res.debugLogPath,
        ...(res.channelNote ? { channelNote: res.channelNote } : {}),
      }
    }

    // The prompt is handed to the pane by file (launch-files.ts), so no part of it is on a command line. A resume takes none.
    const promptFile = isResume ? null : writeSpawnPrompt(tmuxName, sessionId, prompt)
    // Its token, by file too: what the daemon checks when the session's shell runs the hydra CLI (cli-caller.ts).
    const tokenFile = input.sessionToken ? writeSessionToken(tmuxName, sessionId, input.sessionToken) : null
    // Its sign-in: the API key when there is one; else, when a fallback token is set and the launch is not confined, the claude.ai login
    // while it holds, else the fallback. Secrets go by file (infra/claude-signin.ts). Otherwise no step.
    const signIn = await claudeSignIn(CLAUDE_CONFIG, nowMs(), { allowFallback: takesFallback(input.policy) })
    const signInSteps = signIn ? signInStepsFor(signIn, signInStage(tmuxName, sessionId)) : []
    if (signIn) process.stderr.write(`daemon: spawn ${tmuxName}: signs in with ${describeSignIn(signIn)}\n`)
    const channelFlag = BRIDGE_CHANNEL_FLAG
    const disallowed = denied.length ? ` --disallowedTools ${shq(denied.join(','))}` : ''
    const toolsFlag = effectiveTools?.length ? ` --tools ${shq(effectiveTools.join(','))}` : ''
    // After the prompt and the other flags, as `disallowed` is: the settings that confine writes, and the servers that get their own browser folders.
    let confinementFlags = ''
    if (writes) {
      const files = writeConfinementConfig(writes, input.policy!.specialist, tmuxName, sessionId)
      confinementFlags = ` --settings ${shq(files.settings)}${writes.servers.length ? ` --mcp-config ${shq(files.mcp)}` : ''}`
      process.stderr.write(`${confinementLogLine(tmuxName, { specialist: input.policy!.specialist, ...writes })}\n`)
    }
    const logs = spawnLogPaths(SPAWN_LOGS_DIR, tmuxName, sessionId)
    let claudeArgs: string
    let assignedClaudeSessionId: string | undefined
    if (restricted) {
      // A specialist with restricted = true: no --dangerously-skip-permissions (--permission-mode dontAsk instead), the
      // prompt positional before the variadic flags, and the generated settings and MCP config (see restrictedConfig).
      const files = writeRestrictedConfig(restricted, tmuxName, sessionId)
      const restrictedFlags = ` --restricted --tools ${shq(restricted.tools.join(','))} --settings ${shq(files.settings)} --mcp-config ${shq(files.mcp)} --permission-mode dontAsk`
      if (forkId) {
        claudeArgs = `claude --resume ${shq(forkId)} --fork-session --model ${shq(model)} ${promptFile!.ref} --channels ${shq(channelFlag)}${restrictedFlags}${disallowed}`
      } else if (resumeId) {
        claudeArgs = `claude --resume ${shq(resumeId)} --model ${shq(model)} --channels ${shq(channelFlag)}${restrictedFlags}${disallowed}`
      } else {
        assignedClaudeSessionId = randomUUID()
        claudeArgs = `claude --session-id ${shq(assignedClaudeSessionId)} --model ${shq(model)} ${promptFile!.ref} --channels ${shq(channelFlag)}${restrictedFlags}${disallowed}`
      }
      claudeArgs += ` --debug-file ${shq(logs.debugLog)}`
    } else {
      const mode: ClaudeLaunchMode = forkId
        ? { kind: 'fork', forkFromClaudeSessionId: forkId, prompt }
        : resumeId
          ? { kind: 'resume', resumeClaudeSessionId: resumeId }
          : { kind: 'fresh', prompt }
      const built = buildUnconfinedClaudeArgs(mode, model, { promptRef: promptFile?.ref, disallowed, toolsFlag, confinementFlags, debugLog: logs.debugLog })
      claudeArgs = built.claudeArgs
      assignedClaudeSessionId = built.assignedClaudeSessionId
    }
    if (input.disallowedTools?.length) process.stderr.write(`daemon: disallowedTools flag: ${disallowed}\n`)
    if (restricted) process.stderr.write(`daemon: restricted launch ${tmuxName}: specialist ${restricted.specialist}, tools ${restricted.tools.join(',')}, servers ${restricted.servers.map(x => x.name).join(',') || 'none'}\n`)
    if (toolsFlag && !restricted) process.stderr.write(`daemon: tools whitelist active (${effectiveTools!.length} tools${writes ? '' : ', Edit/Write blocked'})\n`)

    const spawnCd = resolveForkSpawnCwd(isFork, !!worktreeTarget, spawnCwd, effectiveCwd)
    if (isFork && worktreeTarget) {
      process.stderr.write(`daemon: spawn ${tmuxName}: fork+worktree — using PM CWD ${spawnCwd} for fork (worktree ${effectiveCwd} in prompt)\n`)
    }
    const inner = buildInnerLaunchCommand({
      sessionId,
      tmuxName,
      exitFile: logs.exitFile,
      launchCwd: spawnCd,
      envLines: buildSpawnEnv(input),
      tokenLoad: tokenFile?.load,
      signInSteps,
      promptLoad: promptFile?.load,
      claudeArgs,
      stderrLog: logs.stderrLog,
    })

    // Claude Code may have added or refilled a plugin version dir since boot (auto-update): link its server.ts,
    // and wait for its dependency install, before the session that loads it starts.
    try {
      const sync = syncDaemonBridge()
      if (sync.relinked.length) process.stderr.write(`daemon: spawn ${tmuxName}: relinked bridge server.ts in ${sync.relinked.join(', ')}\n`)
      await sync.ready
    } catch (err) {
      process.stderr.write(`daemon: spawn ${tmuxName}: bridge sync skipped (non-fatal): ${err instanceof Error ? err.message : String(err)}\n`)
    }

    // A needs-auth entry for the bridge would make this process skip it silently (claude-needs-auth.ts).
    const cleared = await clearNeedsAuthEntry(BRIDGE_MCP_SERVER_KEY)
    if (cleared) process.stderr.write(`daemon: cleared Claude Code needs-auth cache entry for ${cleared.key} (set ${describeSetAt(cleared.setAt, nowMs())}) before launching ${tmuxName}\n`)

    process.stderr.write(`daemon: spawn ${tmuxName}: creating the tmux session\n`)
    process.stderr.write(`daemon: spawn ${tmuxName}: inner cmd = ${inner.slice(0, 300)}...\n`)

    mkdirSync(SPAWN_LOGS_DIR, { recursive: true, mode: 0o700 })
    let created: SessionLiveness
    try {
      created = await hosts.of(input).start({ tmuxName, command: withRaisedFdLimit(inner) })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      process.stderr.write(`daemon: spawn ${tmuxName}: session create FAILED: ${msg}\n`)
      throw new Error(`failed to spawn tmux session: ${msg}`)
    }

    const tmuxConfirmedAlive = created === 'alive'
    process.stderr.write(`daemon: spawn ${tmuxName}: ${
      created === 'alive' ? 'tmux session confirmed alive'
      : created === 'dead' ? 'WARNING -- tmux session died immediately after creation'
      : 'WARNING -- tmux not responding; session unconfirmed, pane capture skipped'}\n`)

    let spawnLogPath: string | undefined
    if (tmuxConfirmedAlive) {
      try {
        mkdirSync(SPAWN_LOGS_DIR, { recursive: true, mode: 0o700 })
        tmuxSync(['pipe-pane', '-o', '-t', exactTarget(tmuxName), `cat >> ${shq(logs.spawnLog)}`])
        spawnLogPath = logs.spawnLog
        process.stderr.write(`daemon: spawn ${tmuxName}: pane capture -> ${logs.spawnLog}\n`)
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        process.stderr.write(`daemon: spawn ${tmuxName}: pipe-pane capture setup FAILED (non-fatal): ${msg}\n`)
      }
    }

    return {
      provider: 'claude', model,
      // A resume keeps its conversation's id; a fork's is known only once its bridge registers.
      identity: assignedClaudeSessionId ?? resumeId ? { claudeSessionId: assignedClaudeSessionId ?? resumeId } : {},
      ...(signIn ? { signInVia: signIn.via } : {}),
      spawnLogPath, exitFilePath: logs.exitFile, stderrLogPath: logs.stderrLog, debugLogPath: logs.debugLog,
      ...(cleared ? { channelNote: NEEDS_AUTH_CLEARED_NOTE } : {}),
    }
  }

  // No await before the write: callers rely on it having happened on return.
  async deliver(info: SessionInfo, msg: Notification): Promise<DeliveryResult> {
    const r = this.transport.writeOrQueue(info.sessionId, withoutIntents(msg), !msg.neverQueue)
    return r === 'written' ? { status: 'accepted', via: 'bridge-socket' }
      : r === 'queued' ? { status: 'accepted', via: 'queued' }
      : r === 'refused' ? { status: 'rejected', retryable: true, reason: 'its connection to hydra is closed' }
      // sendToBridge re-queued it; the queue flushes on reconnect, as when absent.
      // Not 'unknown': that would surface a delivery:failed warning (#378) for
      // a message the transport still owns.
      : { status: 'accepted', via: 'requeued' }
  }

  async stop(info: SessionInfo): Promise<StopResult> {
    // Last-resort claudeSessionId discovery before tmux dies — if the bridge
    // never registered it, read $CLAUDE_CONFIG_DIR/sessions/<panePid>.json while the
    // pane PID is still available. Without this, resume falls to tier 3 (respawn).
    const discovered = this.discover(info)
    if (discovered) process.stderr.write(`daemon: kill ${info.tmuxName}: late-discovered claudeSessionId=${discovered}\n`)
    const outcome = await hosts.of(info).stop(info.tmuxName)
    return outcome === 'stopped' ? { status: 'stopped' }
      : outcome === 'unreachable' ? { status: 'uncertain', reason: 'tmux not responding' }
      : { status: 'uncertain', reason: `tmux session ${info.tmuxName} is still running` }
  }

  liveness(info: ClaudeSubject): SessionLiveness {
    return hosts.of(info).view().liveness(info.tmuxName)
  }

  /** Live Claude session id from the status file (changes immediately on `/clear`, before the stored record catches up). */
  currentConversationId(info: SessionInfo): string | undefined {
    return this.conversationNow(info)
  }

  async peek(info: ClaudeSubject, lines: number = 50): Promise<string> {
    try {
      return (await hosts.of(info).screen({ tmuxName: info.tmuxName }, { lines })).trimEnd()
    } catch { return '' }
  }

  // From the transcript: the last turn's context tokens over the window the session was launched with. The id comes
  // from the status file (a /clear starts a new transcript; the stored id goes stale). The pane's footer number is
  // the fallback (no or unknown launch model; no transcript yet). Only a `ctx:` footer is cross-checked,
  // at most every CONTEXT_CHECK_EVERY_MS: hydra's mod (mod/hooks/register.ts) prints Claude Code's used percentage as is,
  // while an operator's own statusline bar may be rescaled (one that reads 100% at auto-compact). A session whose window the
  // transcript cannot give (a `/model` switch, see transcriptContext) reads its `ctx:` footer on every call instead: it is the reading.
  usage(info: ClaudeSubject): ContextUsage | null {
    const launch = info.sessionMetadata?.model
    const host = hosts.of(info)
    if (host !== hosts.local) {
      const rs = host.cachedSnapshot()?.claudeStatus?.[info.tmuxName]
      if (!rs) return null
      const turn = rs.contextTokens !== undefined && rs.runningModel ? { tokens: rs.contextTokens, model: rs.runningModel } : null
      const r = resolveClaudeContext(launch, turn, rs.contextFooter ?? null, contextWindowOf)
      if (r) return { usedTokens: r.usedTokens, contextWindow: r.contextWindow, percent: r.percent }
      return rs.contextPct === undefined ? null : { usedTokens: 0, contextWindow: 0, percent: rs.contextPct }
    }
    const path = contextWindowOf(launch) ? transcriptPathFor(readClaudeStatus(info.tmuxName)?.sessionId ?? info.claudeSessionId) : undefined
    const turn = path ? lastContextTurn(path) : null
    if (!turn) {
      const pane = this.paneFooter(info)
      return pane === null ? null : { usedTokens: 0, contextWindow: 0, percent: pane.percent }
    }
    const now = nowMs()
    const due = now - (lastContextCheckAt.get(info.tmuxName) ?? 0) >= CONTEXT_CHECK_EVERY_MS
    const base = resolveClaudeContext(launch, turn, null, contextWindowOf)
    const pane = base?.switched || due ? this.paneFooter(info) : null
    if (due) lastContextCheckAt.set(info.tmuxName, now)
    const r = resolveClaudeContext(launch, turn, pane, contextWindowOf)!
    if (r.switched && pane?.shape === 'ctx' && due) {
      process.stderr.write(`daemon: context %: ${info.tmuxName} switched model (launched ${launch}); reading the pane's ctx ${r.percent}% (transcript floor ${base!.percent}%)\n`)
    } else if (due && r.diverged && pane) {
      process.stderr.write(`daemon: context %: ${info.tmuxName} transcript says ${r.percent}% (${r.usedTokens}/${r.contextWindow}), pane says ${pane.percent}%\n`)
    }
    return { usedTokens: r.usedTokens, contextWindow: r.contextWindow, percent: r.percent }
  }

  private paneFooter(info: ClaudeSubject): ContextFooter | null {
    try {
      const pane = tmuxSync(['capture-pane', '-t', exactTarget(info.tmuxName), '-p'])
      return parseContextFooter(pane)
    } catch { return null }
  }

  surface(info: ClaudeSubject): string | null { return notKnownDead(this.liveness(info)) ? info.tmuxName : null }

  async sendKeys(info: ClaudeSubject, keys: string, opts?: { raw?: boolean; trailingKey?: string }): Promise<{ queued: boolean }> {
    const host = hosts.of(info), pane = { tmuxName: info.tmuxName }
    if (opts?.raw) await host.interact(pane, { kind: 'keys', keys: keys.split(/\s+/) })
    else await host.interact(pane, { kind: 'literal', text: keys, trailingKey: opts?.trailingKey })
    return { queued: false }
  }

  async interrupt(info: SessionInfo): Promise<void> {
    await hosts.of(info).interact({ tmuxName: info.tmuxName }, { kind: 'interrupt' })
  }

  // The transcript says whether the last turn failed on a login that is still lapsed; the pane's wording answers only
  // when the transcript cannot be read.
  detectBlockingState(info: ClaudeSubject, tailText: string): BlockingState | null {
    const path = this.transcriptOf(info)
    return detectBlockingStateFn(tailText, { turnFailedOnLogin: path ? stillFailedOnLogin(readLoginFailedTurn(path, readTail)) : null })
  }

  pendingWakeup(info: ClaudeSubject): number | 'none' | 'unknown' {
    const path = this.transcriptOf(info)
    return path ? readPendingWakeup(path, readTail) : 'unknown'
  }

  chat(record: Pick<SessionInfo, 'claudeSessionId' | 'host'> & { main?: true }, chatId: string, aliases?: readonly string[]): SessionChat | null {
    const path = sessionTranscriptPath(record.claudeSessionId, record.host)
    return path ? readChat(path, aliases?.length ? new Set([chatId, ...aliases]) : chatId, !record.main) : null
  }

  logPath(record: Pick<SessionInfo, 'claudeSessionId' | 'tmuxName' | 'host'>): string | undefined {
    return sessionTranscriptPath(this.conversationNow(record) ?? record.claudeSessionId, record.host)
  }

  withOneRead<T>(fn: () => T): T { return withOneStatusRead(fn) }

  runningModel(record: RunningModelRecord): string | undefined {
    let now: string | undefined
    if (!isLocalHost(record) && record.live) {
      now = remoteStatus(record)?.runningModel
    } else {
      const path = record.live
        ? this.logPath({ tmuxName: record.tmuxName, claudeSessionId: record.claudeSessionId, host: record.host })
        : sessionTranscriptPath(record.claudeSessionId, record.host)
      now = path ? lastContextTurn(path)?.model : undefined
    }
    return changedClaudeModel(now, record.model)
  }

  turnEndedAt(info: Pick<SessionInfo, 'tmuxName' | 'host'>): number | undefined {
    const status = isLocalHost(info) ? readClaudeStatus(info.tmuxName) : (remoteStatus(info)?.status ?? null)
    return status && status.status !== 'busy' ? status.statusUpdatedAt : undefined
  }

  conversationNow(info: { sessionId?: string; tmuxName?: string; host?: HostName }): string | undefined {
    if (!info.tmuxName) return undefined
    const target = { tmuxName: info.tmuxName, host: info.host }
    if (!isLocalHost(target)) return remoteStatus(target)?.status?.sessionId ?? remoteStatus(target)?.claudeSessionId
    return readClaudeStatus(info.tmuxName)?.sessionId
  }

  closingTurn(record: LogRecord, chatId: string) {
    const path = sessionTranscriptPath(record.claudeSessionId, record.host)
    return path ? readClosing(path, chatId, !record.main, readTail) : null
  }

  loginFailedTurn(info: ClaudeSubject): LoginFailedTurn | null {
    const path = this.transcriptOf(info)
    return path ? readLoginFailedTurn(path, readTail) : null
  }

  // The status file's transcript id follows /clear; the registry's is the fallback (as claudeTurnOutcome reads it).
  // None for a remote session: its mirror can be behind, and the callers act on what this says (resend a turn, relaunch).
  private transcriptOf(info: ClaudeSubject): string | undefined {
    if (!isLocalHost(info)) return undefined
    return transcriptPathFor(readClaudeStatus(info.tmuxName)?.sessionId ?? info.claudeSessionId)
  }

  async reconnect(_info: SessionInfo): Promise<boolean> {
    // Claude's bridge self-reconnects via scheduleReconnect() — daemon accepts passively
    return true
  }
}
