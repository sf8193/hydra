// Host-side launcher for unconfined Claude sessions (`LocalHost.launch`).
// Must NOT import infra/config.ts so remote `hydra host connect` runs without Discord/Slack tokens.

import { existsSync, mkdirSync } from 'fs'
import { join, resolve } from 'path'
import { clearNeedsAuthEntry, describeSetAt, NEEDS_AUTH_CLEARED_NOTE } from '../../engines/claude-needs-auth.js'
import { nowMs } from '../../shared/clock.js'
import { CLAUDE_OAUTH_TOKEN_VAR, claudeConfigDir } from '../../shared/constants.js'
import type { ClaudeLaunchAnswer, ClaudeLaunchSpec, LaunchSignInVia, SessionLiveness, StartSpec } from '../../shared/host-protocol.js'
import { withRaisedFdLimit } from '../../shared/spawn-env.js'
import { BRIDGE_SYNC_LAUNCH_WAIT_MS, buildInnerLaunchCommand, buildUnconfinedClaudeArgs, buildUnconfinedClaudeEnv, spawnLogPaths } from '../claude-launch-cmd.js'
import { claudeSignIn, describeSignIn, signInSteps as signInStepsFor } from '../claude-signin.js'
import { onDiskSpelling, preApproveClaudeTrust } from '../claude-trust.js'
import { removeLaunchFiles, shq, writeAnthropicApiKey, writeClaudeOAuthToken, writeSessionToken, writeSpawnPrompt } from '../launch-files.js'
import { modsExport } from '../mods.js'
import { BRIDGE_MCP_SERVER_KEY, syncHydraBridge } from '../plugin-manifest.js'
import { tmuxSync } from '../tmux.js'

const HYDRA_DIR = join(import.meta.dir, '..', '..')

export type LocalLaunchContext = {
  stateDir: string
  spawnCwd: string | undefined
  bridgeEndpoint: string | undefined
  start: (spec: StartSpec) => Promise<SessionLiveness>
}

const reasonOf = (err: unknown): string => (err instanceof Error ? err.message : String(err))

async function waitBounded(ready: Promise<void>, timeoutMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<false>(resolve => {
    timer = setTimeout(() => resolve(false), timeoutMs)
    timer.unref()
  })
  try {
    return await Promise.race([ready.then(() => true), timeout])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * Launches an unconfined Claude session inside tmux via `ctx.start`, staging prompt/token/OAuth
 * files strictly under `ctx.stateDir` with mode `0600` (token files unlinked in-shell before
 * `claude` execs). Never throws for launch/environment failures — returns `{ ok: false, reason }`
 * after cleaning up any files written for the attempt.
 */
export async function launchClaudeOnHost(spec: ClaudeLaunchSpec, ctx: LocalLaunchContext): Promise<ClaudeLaunchAnswer> {
  const bridgeEndpoint = ctx.bridgeEndpoint?.trim()
  if (!bridgeEndpoint) return { ok: false, reason: 'host has no active bridge socket' }
  const launchCwd = spec.cwd ?? ctx.spawnCwd ?? process.cwd()
  if (!existsSync(launchCwd)) return { ok: false, reason: `launch directory ${launchCwd} does not exist` }
  if (!Bun.which('claude')) return { ok: false, reason: 'claude binary not found on PATH' }

  const configDir = claudeConfigDir()
  const { stateDir } = ctx
  const spawnLogsDir = join(stateDir, 'spawn-logs')

  try {
    // Only a folder the spawn named, and never this host's default spawn dir, which a fork of a session started there does name: it may hold
    // every project on the host, and trusting it would trust them all.
    const onDisk = (p: string): string => onDiskSpelling(resolve(p))
    const broad = onDisk(ctx.spawnCwd ?? process.cwd())
    const trusted = preApproveClaudeTrust([spec.cwd, spec.worktreePath].filter((p): p is string => p !== undefined && onDisk(p) !== broad), configDir)
    if (trusted.error) process.stderr.write(`host: spawn ${spec.tmuxName}: trust pre-approval skipped (${trusted.error})\n`)

    // Bounded wait so a slow npm install cannot push the launch past WsHost's RPC timeout.
    try {
      const sync = syncHydraBridge({
        claudeConfig: configDir,
        hydraDir: HYDRA_DIR,
        platform: spec.platform,
        sockPath: bridgeEndpoint,
        log: line => process.stderr.write(`host: ${line}\n`),
      })
      const finished = await waitBounded(sync.ready, BRIDGE_SYNC_LAUNCH_WAIT_MS)
      if (!finished) process.stderr.write(`host: spawn ${spec.tmuxName}: bridge sync exceeded ${BRIDGE_SYNC_LAUNCH_WAIT_MS}ms; continuing\n`)
    } catch (err) {
      process.stderr.write(`host: spawn ${spec.tmuxName}: bridge sync skipped (non-fatal): ${reasonOf(err)}\n`)
    }

    // Far-auth-first: API key -> far login -> far/daemon 0600 OAuth fallback unlinked before claude execs.
    let signInVia: LaunchSignInVia | undefined
    let signInSteps: string[] = []
    const farApiKey = process.env.ANTHROPIC_API_KEY?.trim()
    if (farApiKey) {
      signInVia = 'api-key'
      // Forward via 0600 file unlinked before claude execs because a running tmux server freezes its initial env.
      signInSteps = [
        `unset ${CLAUDE_OAUTH_TOKEN_VAR}`,
        writeAnthropicApiKey(spec.tmuxName, spec.sessionId, farApiKey, stateDir).load,
      ]
    } else {
      const signIn = await claudeSignIn(configDir, nowMs(), spec.fallbackOAuthToken)
      if (signIn) {
        signInVia = signIn.via
        signInSteps = signInStepsFor(signIn, token => writeClaudeOAuthToken(spec.tmuxName, spec.sessionId, token, stateDir).load, spec.fallbackOAuthToken)
        process.stderr.write(`host: spawn ${spec.tmuxName}: signs in with ${describeSignIn(signIn)}\n`)
      }
    }

    const promptFile = spec.mode.kind === 'resume' ? null : writeSpawnPrompt(spec.tmuxName, spec.sessionId, spec.mode.prompt, stateDir)
    const tokenFile = spec.sessionToken ? writeSessionToken(spec.tmuxName, spec.sessionId, spec.sessionToken, stateDir) : null
    const logs = spawnLogPaths(spawnLogsDir, spec.tmuxName, spec.sessionId)
    const { claudeArgs, assignedClaudeSessionId } = buildUnconfinedClaudeArgs(spec.mode, spec.model, {
      promptRef: promptFile?.ref,
      disallowed: spec.disallowedTools?.length ? ` --disallowedTools ${shq(spec.disallowedTools.join(','))}` : '',
      toolsFlag: spec.tools?.length ? ` --tools ${shq(spec.tools.join(','))}` : '',
      debugLog: logs.debugLog,
    })
    const envLines = buildUnconfinedClaudeEnv(
      { ...spec, forkFromClaudeSessionId: spec.mode.kind === 'fork' ? spec.mode.forkFromClaudeSessionId : undefined },
      { bridgeEndpoint, configDir, modsLine: existsSync(join(stateDir, 'mods')) ? modsExport(stateDir) : undefined },
    )
    const inner = buildInnerLaunchCommand({
      sessionId: spec.sessionId,
      tmuxName: spec.tmuxName,
      exitFile: logs.exitFile,
      launchCwd,
      envLines,
      tokenLoad: tokenFile?.load,
      signInSteps,
      promptLoad: promptFile?.load,
      claudeArgs,
      stderrLog: logs.stderrLog,
    })

    const cleared = await clearNeedsAuthEntry(BRIDGE_MCP_SERVER_KEY, configDir)
    if (cleared) {
      process.stderr.write(`host: cleared Claude Code needs-auth cache entry for ${cleared.key} (set ${describeSetAt(cleared.setAt, nowMs())}) before launching ${spec.tmuxName}\n`)
    }

    mkdirSync(spawnLogsDir, { recursive: true, mode: 0o700 })
    const created = await ctx.start({ tmuxName: spec.tmuxName, command: withRaisedFdLimit(inner) })

    let spawnLogPath: string | undefined
    if (created === 'alive') {
      try {
        tmuxSync(['pipe-pane', '-o', '-t', spec.tmuxName, `cat >> ${shq(logs.spawnLog)}`])
        spawnLogPath = logs.spawnLog
      } catch (err) {
        process.stderr.write(`host: spawn ${spec.tmuxName}: pipe-pane setup failed (non-fatal): ${reasonOf(err)}\n`)
      }
    }

    const claudeSessionId = assignedClaudeSessionId ?? (spec.mode.kind === 'resume' ? spec.mode.resumeClaudeSessionId : undefined)
    return {
      ok: true,
      liveness: created,
      launchCwd,
      ...(spawnLogPath ? { spawnLogPath } : {}),
      exitFilePath: logs.exitFile,
      stderrLogPath: logs.stderrLog,
      debugLogPath: logs.debugLog,
      ...(claudeSessionId ? { claudeSessionId } : {}),
      ...(signInVia ? { signInVia } : {}),
      ...(cleared ? { channelNote: NEEDS_AUTH_CLEARED_NOTE } : {}),
    }
  } catch (err) {
    removeLaunchFiles({ tmuxName: spec.tmuxName, sessionId: spec.sessionId }, true, stateDir)
    return { ok: false, reason: reasonOf(err) }
  }
}
