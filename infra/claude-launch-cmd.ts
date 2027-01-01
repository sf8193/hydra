// Pure command, env, exit-marker, and log-path builders shared by `ClaudeEngine.launchSession` and `LocalHost.launch`.
// Neutral T1 module so `engines/` never imports from `infra/host/` and `infra/host/` has one owner for launch formatting.

import { randomUUID } from 'crypto'
import { join } from 'path'
import type { ClaudeLaunchMode, ClaudeLaunchSpec } from '../shared/host-protocol.js'
import { isSafeFilePart } from '../shared/host-wire.js'
import { shq } from './exported-file.js'
import { BRIDGE_CHANNEL_FLAG } from './plugin-manifest.js'

/** Bound on waiting for bridge plugin dependency install during a launch (keeps RPC within `WsHost`'s launch timeout). */
export const BRIDGE_SYNC_LAUNCH_WAIT_MS = 10_000

export function spawnLogPaths(spawnLogsDir: string, tmuxName: string, sessionId: string) {
  return {
    stderrLog: join(spawnLogsDir, `stderr-${tmuxName}-${sessionId}.log`),
    debugLog: join(spawnLogsDir, `debug-${tmuxName}-${sessionId}.log`),
    exitFile: join(spawnLogsDir, `exit-${tmuxName}-${sessionId}.log`),
    spawnLog: join(spawnLogsDir, `${tmuxName}-${sessionId}.log`),
  }
}

export function buildUnconfinedClaudeArgs(
  mode: ClaudeLaunchMode,
  model: string,
  opts: { promptRef?: string; disallowed?: string; toolsFlag?: string; confinementFlags?: string; debugLog: string },
): { claudeArgs: string; assignedClaudeSessionId?: string } {
  const tail = `${opts.disallowed ?? ''}${opts.toolsFlag ?? ''}${opts.confinementFlags ?? ''} --debug-file ${shq(opts.debugLog)}`
  if (mode.kind === 'fork') {
    const args = [
      'claude',
      `--resume ${shq(mode.forkFromClaudeSessionId)}`,
      '--fork-session',
      `--model ${shq(model)}`,
      `--channels ${shq(BRIDGE_CHANNEL_FLAG)}`,
      '--dangerously-skip-permissions',
      opts.promptRef!,
    ].join(' ')
    return { claudeArgs: args + tail }
  }
  if (mode.kind === 'resume') {
    const args = [
      'claude',
      `--resume ${shq(mode.resumeClaudeSessionId)}`,
      `--model ${shq(model)}`,
      `--channels ${shq(BRIDGE_CHANNEL_FLAG)}`,
      '--dangerously-skip-permissions',
    ].join(' ')
    return { claudeArgs: args + tail }
  }
  const assignedClaudeSessionId = mode.assignedClaudeSessionId ?? randomUUID()
  return {
    assignedClaudeSessionId,
    claudeArgs: `claude --session-id ${shq(assignedClaudeSessionId)} --model ${shq(model)} --channels ${shq(BRIDGE_CHANNEL_FLAG)} --dangerously-skip-permissions ${opts.promptRef!}${tail}`,
  }
}

export function buildUnconfinedClaudeEnv(
  spec: Pick<ClaudeLaunchSpec, 'sessionId' | 'tmuxName' | 'threadId' | 'sessionType' | 'decisionsEnabled' | 'continued' | 'ownTimers' | 'platform'> & { forkFromClaudeSessionId?: string },
  opts: {
    bridgeEndpoint: string
    configDir: string
    modsLine?: string
    extraBefore?: readonly string[]
    afterType?: readonly string[]
    beforeUnsetRole?: readonly string[]
  },
): string[] {
  return [
    ...(opts.extraBefore ?? []),
    `export HYDRA_SESSION_ID=${shq(spec.sessionId)}`,
    `export HYDRA_SESSION_NAME=${shq(spec.tmuxName)}`,
    `export HYDRA_THREAD_ID=${shq(spec.threadId ?? '')}`,
    `export HYDRA_SESSION_TYPE=${shq(spec.sessionType ?? '')}`,
    ...(opts.afterType ?? []),
    ...(spec.decisionsEnabled ? ['export HYDRA_DECISIONS=1'] : []),
    ...(spec.forkFromClaudeSessionId ? [`export HYDRA_FORKED_FROM_CLAUDE_SESSION_ID=${shq(spec.forkFromClaudeSessionId)}`] : []),
    ...(spec.continued ? ['export HYDRA_CONTINUED=1'] : []),
    ...(spec.ownTimers ? ['export HYDRA_OWN_TIMERS=1'] : []),
    `export DAEMON_SOCK=${shq(opts.bridgeEndpoint)}`,
    `export CLAUDE_CONFIG_DIR=${shq(opts.configDir)}`,
    `export CHAT_PLATFORM=${shq(spec.platform)}`,
    ...(opts.modsLine ? [opts.modsLine] : []),
    ...(opts.beforeUnsetRole ?? []),
    'unset HYDRA_ROLE',
  ]
}

export function buildExitMarker(sessionId: string, tmuxName: string, exitFile: string): string {
  const sidLine = isSafeFilePart(sessionId) ? `echo "session_id=${sessionId}"` : `echo ${shq(`session_id=${sessionId}`)}`
  const tmuxLine = isSafeFilePart(tmuxName) ? `echo "tmux_name=${tmuxName}"` : `echo ${shq(`tmux_name=${tmuxName}`)}`
  return [
    '_HYDRA_EXIT_CODE=$?',
    '_HYDRA_EXIT_TS=$(date +%s)',
    '{ echo "exit_code=$_HYDRA_EXIT_CODE"',
    'echo "wall_clock=${SECONDS}s"',
    'echo "exit_ts=$_HYDRA_EXIT_TS"',
    sidLine,
    tmuxLine,
    'if [ $_HYDRA_EXIT_CODE -gt 128 ]; then echo "signal=$(( $_HYDRA_EXIT_CODE - 128 ))"; fi',
    `} > ${shq(exitFile)}`,
  ].join('; ')
}

export function buildInnerLaunchCommand(opts: {
  sessionId: string
  tmuxName: string
  exitFile: string
  launchCwd: string
  envLines: readonly string[]
  tokenLoad?: string
  signInSteps: readonly string[]
  promptLoad?: string
  claudeArgs: string
  stderrLog: string
}): string {
  const marker = buildExitMarker(opts.sessionId, opts.tmuxName, opts.exitFile)
  return [
    `_hydra_write_exit() { ${marker}; }; trap _hydra_write_exit EXIT`,
    `cd ${shq(opts.launchCwd)}`,
    ...opts.envLines,
    ...(opts.tokenLoad ? [opts.tokenLoad] : []),
    ...opts.signInSteps,
    ...(opts.promptLoad ? [opts.promptLoad] : []),
    `${opts.claudeArgs} 2>>${shq(opts.stderrLog)}`,
  ].join(' && ')
}
