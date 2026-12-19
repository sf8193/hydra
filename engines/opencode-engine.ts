// engines/opencode-engine.ts
//
// OpenCode engine adapter: Claude's model, as for omp. A TUI in tmux, with the daemon bridge socket spoken by an OpenCode server plugin
// (opencode/hydra-bridge.ts) instead of an MCP server. The tmux and bridge mechanics are Claude's, so this delegates them; only launch,
// observation and recovery differ.

import { mkdirSync, writeFileSync } from 'fs'
import { join } from 'path'
import { engineCommand } from './engine-program.js'
import type { SessionInfo } from '../sessions/registry.js'
import type {
  EngineAdapter, LaunchInput, LaunchResult, DeliveryResult, Notification, StopResult,
  ContextUsage, RecoveryPlan, RecoverySource, Turn, BlockingState,
} from './engine-adapter.js'
import type { ClaudeEngine } from './claude-engine.js'
import { SOCK_PATH, PLATFORM, SPAWN_LOGS_DIR, STATE_DIR } from '../infra/config.js'
import { removeTokenFiles, removeSpawnPrompt, shq, writeSessionToken, writeSpawnPrompt } from '../infra/launch-files.js'
import { tmuxCreateSession, tmuxWindowActivity } from '../infra/tmux.js'
import { freshOpencodeId, opencodeContextTokens, opencodeIdOf, opencodeTurn, recordOpencodeId } from './opencode-session.js'
import { contextWindowOf } from '../shared/constants.js'
import { withRaisedFdLimit } from '../shared/spawn-env.js'

const PLUGIN = join(import.meta.dir, '..', 'opencode', 'hydra-bridge.ts')

/** OpenCode names a model `<provider>/<id>`: Codex's ids are OpenAI's, the rest Anthropic's. hydra records the 1M window as `[1m]`; OpenCode's id has no such suffix. */
export function opencodeModelRef(model: string): string {
  const id = model.replace(/\[1m\]$/, '')
  return `${id.startsWith('gpt-') ? 'openai' : 'anthropic'}/${id}`
}

/**
 * hydra's own OpenCode config folder (OPENCODE_CONFIG_DIR), in place of ~/.config/opencode: it loads only the bridge plugin, so a session does not start the
 * operator's own plugins and MCP servers next to it. The folder is written at each launch, so it follows the checkout the daemon runs from.
 */
function writeConfigDir(): string {
  const dir = join(STATE_DIR, 'opencode-config')
  mkdirSync(join(dir, 'plugins', 'hydra'), { recursive: true, mode: 0o700 })
  writeFileSync(join(dir, 'opencode.json'), JSON.stringify({ $schema: 'https://opencode.ai/config.json' }, null, 2) + '\n')
  writeFileSync(join(dir, 'plugins', 'hydra', 'server.ts'), `export { default } from ${JSON.stringify(PLUGIN)}\n`)
  return dir
}

export class OpencodeEngine implements EngineAdapter {
  readonly provider = 'opencode' as const
  readonly channel = 'bridge' as const
  constructor(private readonly claude: ClaudeEngine) {}

  async start(_records: readonly SessionInfo[]): Promise<void> {}

  async launch(input: LaunchInput): Promise<LaunchResult> {
    const { sessionId, tmuxName, model } = input
    if (!model) throw new Error('opencode engine: launched without a model')   // the profile's default is the spawn model, so doSpawnSession always gives one
    const cont = input.continuation
    if (cont && cont.kind !== 'resume-session') throw new Error(`opencode engine: unsupported launch continuation "${cont.kind}"`)
    // Resume continues the dead session's OpenCode session. With none recorded OpenCode would start an empty one that the caller reports as resumed, so that fails the resume instead.
    const ocId = cont ? opencodeIdOf(cont.fromSessionId) : freshOpencodeId(sessionId)
    if (!ocId) throw new Error(`opencode session for ${cont!.fromSessionId} is not recorded, so there is nothing to resume`)
    recordOpencodeId(sessionId, ocId)
    const stderrLog = join(SPAWN_LOGS_DIR, `stderr-${tmuxName}-${sessionId}.log`)
    const opencode = engineCommand('opencode')!
    // The prompt is handed to the pane by file (launch-files.ts). The TUI opens a session it has not seen only when it is given a prompt (`-p`), so the spawn prompt goes there, as Claude's does.
    const promptFile = input.prompt ? writeSpawnPrompt(tmuxName, sessionId, input.prompt) : null
    const tokenFile = input.sessionToken ? writeSessionToken(tmuxName, sessionId, input.sessionToken) : null
    const args = [opencode, '--standalone', '--auto', `-s ${shq(ocId)}`, ...(promptFile ? [`-p ${promptFile.ref}`] : [])]
    const inner = [
      `cd ${shq(input.cwd)}`,
      `export HYDRA_SESSION_ID=${shq(sessionId)}`, `export HYDRA_SESSION_NAME=${shq(tmuxName)}`,
      `export HYDRA_THREAD_ID=${shq(input.threadId ?? '')}`, `export HYDRA_SESSION_TYPE=${shq(input.sessionType ?? '')}`,
      `export DAEMON_SOCK=${shq(SOCK_PATH)}`, `export CHAT_PLATFORM=${shq(PLATFORM)}`,
      `export HYDRA_OPENCODE_SESSION=${shq(ocId)}`,
      // hydra's config folder, the session's model, and no project config: a repo's opencode.json could start a second bridge or its own MCP servers.
      `export OPENCODE_CONFIG_DIR=${shq(writeConfigDir())}`, `export OPENCODE_CONFIG_CONTENT=${shq(JSON.stringify({ model: opencodeModelRef(model) }))}`,
      'export OPENCODE_DISABLE_PROJECT_CONFIG=1 OPENCODE_DISABLE_AUTOUPDATE=1',
      ...(tokenFile ? [tokenFile.load] : []),
      ...(promptFile ? [promptFile.load] : []),
      `unset HYDRA_ROLE CLAUDE_CONFIG_DIR`,
      `${args.join(' ')} 2>>${shq(stderrLog)}`,
    ].join(' && ')
    mkdirSync(SPAWN_LOGS_DIR, { recursive: true, mode: 0o700 })
    try { tmuxCreateSession(tmuxName, [withRaisedFdLimit(inner)]) } catch (err) { removeSpawnPrompt({ tmuxName, sessionId }); removeTokenFiles({ tmuxName, sessionId }); throw err }
    return { provider: 'opencode', model, identity: {}, stderrLogPath: stderrLog }
  }

  deliver(info: SessionInfo, msg: Notification): Promise<DeliveryResult> { return this.claude.deliver(info, msg) }
  isConnected(info: SessionInfo): boolean { return this.claude.isConnected(info) }
  stop(info: SessionInfo): Promise<StopResult> { return this.claude.stop(info) }
  isAlive(info: SessionInfo): boolean { return this.claude.isAlive(info) }
  peek(info: SessionInfo, lines?: number): string { return this.claude.peek(info, lines) }
  surface(info: SessionInfo): string | null { return this.claude.surface(info) }
  sendKeys(info: SessionInfo, keys: string, opts?: { raw?: boolean; trailingKey?: string }) { return this.claude.sendKeys(info, keys, opts) }
  interrupt(info: SessionInfo): Promise<void> { return this.claude.interrupt(info) }

  // OpenCode's own store (opencode-session.ts): the turn is over when its last row is `idle`, written at or after sinceMs; the assistant's text before it is what the reply guard relays.
  turn(info: SessionInfo, sinceMs: number): Turn {
    const { complete, text } = opencodeTurn(info.sessionId, sinceMs)
    return {
      confirmedComplete: complete,
      answer: () => (complete && text?.trim() ? text : null),
      live: null,
      get activityAt() { try { return tmuxWindowActivity(info.tmuxName) } catch { return null } },
    }
  }

  // Context tokens of the last request over the window hydra recorded at launch (as for Claude).
  usage(info: SessionInfo): ContextUsage | null {
    const used = opencodeContextTokens(info.sessionId)
    const window = contextWindowOf(info.sessionMetadata?.model)
    return used === null || !window ? null : { usedTokens: used, contextWindow: window, percent: Math.min(100, Math.round(used * 100 / window)) }
  }
  detectBlockingState(_info: SessionInfo, _tail: string): BlockingState | null { return null }
  // Resume continues the dead session's OpenCode session (`launch` reads its id). `generic`: boot recovery and `recover` revive it as they do Claude. No fork.
  recoveryPlan(src: RecoverySource): RecoveryPlan {
    return { generic: true, resume: src.sessionId ? { kind: 'at-launch', resumeSession: { fromSessionId: src.sessionId } } : null, fork: null }
  }
}
