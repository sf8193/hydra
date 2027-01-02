import { CANCEL_WAIT_RE, WAITS_RE } from '../command-patterns.js'
import { operatorCancelsWait, operatorWaits } from '../waits.js'
import { tmpdir } from 'os'
import { join } from 'path'
import { unlinkSync } from 'fs'
import { gateway } from '../../infra/config.js'
import { markDead, registry, threadRegistry } from '../../sessions/registry.js'
import { countsOf } from '../../sessions/message-tally.js'
import { transport } from '../../sessions/bridge-transport.js'
import { handoffSubjectOf, killSession, requestHandoff } from '../session-lifecycle.js'
import { recordHandoffAsked, recordHandoffFailed, recordHandoffFinished } from '../../infra/handoff-log.js'
import { notifyParentOfEnd } from '../parent-notice.js'
import type { SessionInfo } from '../../sessions/registry.js'
import { COUNT_EMOJI, emojiOf, emojiOfName } from '../../sessions/anchor-state.js'
import { debouncedRefreshListDisplay } from './status.js'
import { fallbackDescription, formatDuration, reportError, safeSend } from '../../infra/util.js'
import { hasFreeze, renderPaneScreenshot } from '../../infra/tmux.js'
import { hosts } from '../../infra/host/pool.js'
import { hasSession } from '../../infra/host/session-presence.js'
import { notKnownDead, type Host } from '../../shared/host-protocol.js'
import { destroyThread, nameWithdrawnAbove } from '../destroy.js'
import { emit } from "../../infra/event-bus.js"
import { getTemplate, buildTemplateSpawnOpts } from '../templates.js'
import type { InboundMessage } from '../../gateways/gateway.js'
import { recoveryEntry } from '../../infra/recovery-selection.js'
import { autoHandoffIO, canAskHandoff, canHandOff, handoffProtocolFor } from '../auto-handoff.js'
import { NotReplaced } from '../specialist-deliver.js'
import { recoveryEngine } from '../../engines/history.js'
import { formatContextPercent, type EngineAdapter, type ProviderId } from '../../engines/engine-adapter.js'
import { claudeEngine, resolveEngine } from '../../sessions/engine-instances.js'
import { occupancy } from '../../sessions/session-reachability.js'
import { blocksRecovery } from '../../sessions/occupancy.js'
import { currentRecoveryDeps, reviveFailureMessage, reviveThread, threadStub } from '../recovery.js'
export { _setRecoveryDeps, _resetRecoveryDeps } from '../recovery.js'
import { targetKeyForThread, threadLockHeld, withThreadLock } from '../../sessions/specialists.js'
import { isForMain, mainContext, mainStartedAt, mainSubject, mainTmux } from '../../sessions/main.js'
import { ENGINE_PROFILES } from '../../shared/engines/index.js'
import { successorEligibilityRefusal } from '../placement.js'
import type { WithdrawnItem } from '../../shared/items.js'
import { nowDate, nowMs } from '../../shared/clock.js'

function adapterFor(info: { engine?: ProviderId; adapter: EngineAdapter }): EngineAdapter {
  return info.adapter
}


export async function handleThreadKillIntercept(
  msg: InboundMessage,
  opts?: { cascade?: boolean; destroy?: boolean },
): Promise<void> {
  const cascade = opts?.cascade ?? false
  const destroy = opts?.destroy ?? false
  const info = registry.resolveThreadSessionFromMsg(msg)

  // `+destroy` is scoped to the thread, not the session, so it stays meaningful
  // once there is nothing left to kill — which is the whole point of offering it
  // as one command. Two shapes of "already dead" land here: a killed session is
  // gone from the registry (info is null), and one whose execution is gone is
  // still in it. Both skip straight to the destroy rather than reporting a failed
  // kill. A running orphan, even one stamped dead, is killed first.
  if (destroy && (!info || occupancy(info) === 'dead')) {
    await handleDestroyIntercept(msg)
    return
  }

  if (!info) {
    void gateway.react(msg.channelId, msg.id, '❌').catch(() => {})
    return
  }
  void gateway.react(msg.channelId, msg.id, cascade ? '🧨' : '☠️').catch(() => {})

  const { withdrawnItems } = await killSession(info, cascade ? 'session ended (cascade)' : 'session ended', { ended: destroy ? 'killed & destroyed' : 'killed' })
  debouncedRefreshListDisplay()

  // Sequential, not atomic: destroy re-applies its own guards (Discord-only, no
  // protocol in flight) against the state the kill just produced.
  // If it declines, the session stays dead and the thread survives — destroy
  // says why, and running `destroy` again once the blocker clears finishes the
  // job. Deliberate: a pre-flight check here would make `kill +d` refuse to
  // kill in cases where a plain `kill` succeeds.
  if (destroy) await handleDestroyIntercept(msg, withdrawnItems)
}

export async function handleForkIntercept(msg: InboundMessage, description?: string, model?: string, opts?: { ephemeral?: boolean; engine?: ProviderId }): Promise<void> {
  const info = registry.resolveThreadSessionFromMsg(msg)
  if (!info) {
    void gateway.react(msg.channelId, msg.id, '❌').catch(() => {})
    return
  }

  const sourceEngine = info.engine ?? 'claude'
  const targetEngine = opts?.engine ?? sourceEngine
  if (adapterFor(info).recoveryPlan(info, { discover: sourceEngine === targetEngine }).learnedId) registry.persist()

  const provider = adapterFor(info)
  const tmuxUp = () => hasSession(info)
  if (!tmuxUp()) provider.surface(info)
  if (!tmuxUp() && occupancy(info) === 'dead') {
    void gateway.react(msg.channelId, msg.id, '❌').catch(() => {})
    void safeSend(msg.channelId, `Cannot fork — **${info.tmuxName}** is no longer running.`, { replyTo: msg.id })
    return
  }

  const forkModel = model ?? (targetEngine === sourceEngine ? info.sessionMetadata?.model : undefined)
  // Native fork needs the source engine's own id; cross-engine is always a continuation.
  const forkFrom = resolveEngine(sourceEngine).recoveryPlan(info).fork
  const nativeFork = sourceEngine === targetEngine && forkFrom !== null

  // Missing native history, or a cross-engine continuation: start fresh and
  // reconstruct from the shared thread instead of claiming a native fork.
  if (!nativeFork) {
    void gateway.react(msg.channelId, msg.id, '🔁').catch(() => {})
    const forkTopic = description || `continuing: ${threadRegistry.get(info.threadId)?.topic ?? info.description ?? 'session'}`
    const baseChatId = msg.parentChannelId ?? msg.channelId
    const parentThreadId = info.threadId
    try {
      const result = await currentRecoveryDeps().doSpawnSession(forkTopic, baseChatId, undefined, {
        model: forkModel,
        engine: targetEngine,
        inheritedLabel: info.label,
        ephemeral: opts?.ephemeral,
        promptPrefix: `Read the parent thread for context using fetch_messages(chat_id="${parentThreadId}", limit=50). Reconstruct what was discussed there, then continue the work in YOUR thread.`,
      })
      const e = emojiOfName(result.name)
      const reason = targetEngine !== sourceEngine
        ? `cross-engine continuation from **${info.tmuxName}** — reading thread context`
        : `session not forkable yet — reading thread from **${info.tmuxName}**`
      await safeSend(msg.channelId, `${e} \`${result.name}\` spawned (${reason})${result.url ? ` — ${result.url}` : ''}`, { replyTo: msg.id })
      debouncedRefreshListDisplay()
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err)
      await safeSend(msg.channelId, `Fork fallback failed: ${errMsg}`, { replyTo: msg.id })
    }
    return
  }

  void gateway.react(msg.channelId, msg.id, '🍴').catch(() => {})

  const parentName = info.tmuxName
  const thread = threadRegistry.get(info.threadId)
  const forkTopic = description || `continuing: ${thread?.topic ?? info.description ?? 'session'}`
  const baseChatId = msg.parentChannelId ?? msg.channelId

  try {
    const result = await currentRecoveryDeps().doSpawnSession(forkTopic, baseChatId, undefined, {
      forkFrom: forkFrom!,
      parentId: info.sessionId,  // a human fork answers to its source
      model: forkModel,
      engine: targetEngine,
      inheritedLabel: info.label,
      ephemeral: opts?.ephemeral,
    })

    const pe = emojiOf(info)
    const ce = emojiOfName(result.name)
    await safeSend(msg.channelId, [
      `${ce} \`${result.name}\` — forked from ${pe} \`${parentName}\``,
      forkTopic.startsWith('continuing:') ? '' : forkTopic,
      `${result.url ? result.url : ''}`,
    ].filter(Boolean).join('\n'), { replyTo: msg.id })

    const mainBridge = transport.get('main')
    if (mainBridge) {
      transport.sendToBridge(mainBridge, {
        type: 'notification',
        content: `[system] ${pe} \`${parentName}\` forked → ${ce} \`${result.name}\`: ${forkTopic}${result.url ? ` — ${result.url}` : ''}`,
        meta: { chat_id: msg.channelId, message_id: msg.id, user: 'system', user_id: 'system', ts: nowDate().toISOString() },
      })
    }

    debouncedRefreshListDisplay()
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err)
    process.stderr.write(`daemon: fork failed, falling back to spawn: ${errMsg}\n`)
    try {
      await safeSend(msg.channelId, `⚠️ Fork failed — spawning fresh session that will read the thread for context.`, { replyTo: msg.id })
      const result = await currentRecoveryDeps().doSpawnSession(forkTopic, baseChatId, undefined, {
        resurrectFrom: parentName,
        parentId: info.sessionId,  // a human fork answers to its source
        promptPrefix: `Read the parent thread for context using fetch_messages(chat_id="${info.threadId}", limit=50), then continue in your own thread.`,
        model: forkModel,
        engine: targetEngine,
        inheritedLabel: info.label,
        ephemeral: opts?.ephemeral,
      })
      const e = emojiOfName(result.name)
      await safeSend(msg.channelId, `${e} \`${result.name}\` spawned (reading thread from **${parentName}**)${result.url ? ` — ${result.url}` : ''}`, { replyTo: msg.id })
      debouncedRefreshListDisplay()
    } catch (spawnErr) {
      const spawnErrMsg = spawnErr instanceof Error ? spawnErr.message : String(spawnErr)
      await safeSend(msg.channelId, `Fork and fallback spawn both failed: ${spawnErrMsg}`, { replyTo: msg.id })
    }
  }
}

/** `waits`: what the thread's session is waiting for. `cancel wait <id>`: one of them cancelled. False when the message is neither. */
export function takesWaitsCommand(msg: InboundMessage): boolean {
  const cancelId = msg.content.match(CANCEL_WAIT_RE)?.[1]
  if (!cancelId && !WAITS_RE.test(msg.content)) return false
  const threadId = registry.resolveThreadId(msg)
  if (!threadRegistry.get(threadId)) void gateway.react(msg.channelId, msg.id, '❌').catch(() => {})
  else void safeSend(msg.channelId, cancelId ? operatorCancelsWait(threadId, cancelId) : operatorWaits(threadId), { replyTo: msg.id })
  return true
}

export async function handleForksIntercept(msg: InboundMessage): Promise<void> {
  const info = registry.resolveThreadSessionFromMsg(msg)
  if (!info) {
    void gateway.react(msg.channelId, msg.id, '❌').catch(() => {})
    return
  }

  void gateway.react(msg.channelId, msg.id, '🍽️').catch(() => {})
  const forks = [...registry.values()].filter(s => s.originType === 'fork' && s.originFrom === info.tmuxName)
  if (forks.length === 0) {
    await safeSend(msg.channelId, `No forks from ${emojiOf(info)} \`${info.tmuxName}\`.`, { replyTo: msg.id })
    return
  }

  const lines = forks.sort((a, b) => a.createdAt - b.createdAt).map(s => {
    const t = threadRegistry.get(s.threadId)
    const url = t?.threadUrl ?? ''
    const desc = s.description ?? fallbackDescription(t?.topic ?? '')
    const ctx = formatContextPercent(adapterFor(s), s)
    const duration = formatDuration(nowMs() - s.createdAt)
    const e = emojiOf(s)
    const title = url ? `[**${desc}**](${url})` : `**${desc}**`
    return `╰ ${e} \`${s.tmuxName}\` — ${title}\n    ◦ ${ctx} (${countsOf(s)} · ${duration})`
  })

  const pe = emojiOf(info)
  await safeSend(msg.channelId, `Forks from ${pe} \`${info.tmuxName}\`\n\n${lines.join('\n')}`, { replyTo: msg.id })
}

// ---------------------------------------------------------------------------
// Recovery announcement helper — shared by all resume tiers
// ---------------------------------------------------------------------------

async function announceRecovery(
  msg: RecoveryAnchor,
  result: { name: string },
  thread: { respawnCount: number; threadId?: string },
  method: string,
  emoji: string,
  lastTmuxName: string,
): Promise<void> {
  const e = emojiOfName(result.name)
  const count = thread.respawnCount
  const countLabel = count > 0 ? ` ${COUNT_EMOJI[Math.min(count - 1, COUNT_EMOJI.length - 1)]}` : ''
  const [sentId] = await safeSend(msg.channelId, `${emoji} ${e} \`${result.name}\` ${method}${countLabel}.\nView in any terminal: \`tmux attach -t ${result.name}\``, { replyTo: msg.id })
  if (count > 0 && sentId) void gateway.react(msg.channelId, sentId, '🧟').catch(() => {})
  const mainBridge = transport.get('main')
  if (mainBridge) {
    transport.sendToBridge(mainBridge, {
      type: 'notification',
      content: `[system] ${emoji} ${e} \`${result.name}\` ${method} in thread (was ${lastTmuxName})`,
      meta: { chat_id: msg.channelId, message_id: msg.id, user: 'system', user_id: 'system', ts: nowDate().toISOString() },
    })
  }
  debouncedRefreshListDisplay()
}

// ---------------------------------------------------------------------------
// Resume / Respawn
// ---------------------------------------------------------------------------

export type RecoveryAnchor = Pick<InboundMessage, 'id' | 'channelId' | 'isThread' | 'effectiveThreadId'>

// A person asking by hand is not held back by the target's back-off, and a success clears it.
const byHand = (threadId: string) => ({ backoffKey: targetKeyForThread(threadId), ignoreBackoff: true })

// A person typing resume or respawn twice gets told, not queued behind the first (which may take 30s).
async function oneRecoveryPerThread<T>(msg: RecoveryAnchor, run: () => Promise<T>): Promise<T | string> {
  const threadId = msg.effectiveThreadId ?? msg.channelId
  if (threadLockHeld(threadId)) {
    await safeSend(msg.channelId, `⏳ A recovery of this thread is already in progress.`, { replyTo: msg.id })
    return 'a recovery of its thread is already in progress'
  }
  return withThreadLock(threadId, run)
}

/**
 * `resume <claudeSessionId>` reattaches an earlier conversation from this thread's history instead of the latest one (e.g. after an
 * unwanted handoff). Resolves to why nothing was resumed, or nothing, for a caller that is not reading the thread.
 */
export async function handleResumeIntercept(msg: RecoveryAnchor, claudeSessionIdArg?: string): Promise<string | undefined> {
  return oneRecoveryPerThread(msg, () => resumeThread(msg, claudeSessionIdArg))
}

async function resumeThread(msg: RecoveryAnchor, claudeSessionIdArg?: string): Promise<string | undefined> {
  if (!msg.isThread) {
    await reportError(msg.channelId, msg.id, 'resume', 'must be used in a thread')
    return 'it has no thread'
  }

  const threadId = msg.effectiveThreadId ?? msg.channelId
  const thread = threadRegistry.get(threadId)

  if (!thread) {
    await reportError(msg.channelId, msg.id, 'resume', 'no session found in this thread', 'Use `respawn` to start a fresh session that reads this thread.')
    return 'no session found in its thread'
  }

  let orphan: { info: SessionInfo; reason: string } | undefined
  // If thread has a live session, check if it's actually running
  const liveSessionId = registry.getByThread(threadId)
  if (liveSessionId) {
    const liveInfo = registry.get(liveSessionId)
    if (liveInfo) {
      const occ = occupancy(liveInfo)
      if (blocksRecovery(occ)) {
        const surfaceReady = adapterFor(liveInfo).surface(liveInfo) !== null
        void gateway.react(msg.channelId, msg.id, '⏯️').catch(() => {})
        const note = occ === 'starting'
          ? `Session **${liveInfo.tmuxName}** is still starting up — give its bridge a moment to connect.`
          : occ === 'unreachable'
          ? (hosts.nameOf(liveInfo) === hosts.localName
            ? `Session **${liveInfo.tmuxName}** cannot be reached right now — it is waiting for its host, and nothing is torn down. Try again when the host answers.`
            : `Session **${liveInfo.tmuxName}** waits for **${hosts.nameOf(liveInfo)}**, which is not answering; nothing is torn down. Try again when the host answers.`)
          : occ === 'stuck'
          ? `Session **${liveInfo.tmuxName}** is starting, but waiting on a dialog — answer it in its pane (\`tmux attach -t ${liveInfo.tmuxName}\`) and it connects on its own.`
          : `Session **${liveInfo.tmuxName}** is already running.${surfaceReady ? '' : ' Its interactive surface is unavailable; the server is alive and may still be reconnecting.'}`
        await safeSend(msg.channelId, note, { replyTo: msg.id })
        return note
      }
      // Orphaned: the process is up but unreachable. The revive tears it down (worktree kept) after taking what it
      // carries, so the cascade can reattach to its conversation.
      if (occ === 'orphaned') orphan = { info: liveInfo, reason: 'bridge was unreachable — reattaching to this conversation' }
      // Gone: mark it dead as the health poll would, so the poll doesn't announce a second death after this resume.
      else if (markDead(liveInfo, 'died from crash')) notifyParentOfEnd(liveInfo, 'died from crash', 'process exited before resume')
    }
  }

  // Thread is detached: continue its latest conversation, or the named one.
  const entry = claudeSessionIdArg ? thread.sessionHistory.findLast(e => e.claudeSessionId === claudeSessionIdArg) : undefined
  if (claudeSessionIdArg && !entry) {
    await reportError(msg.channelId, msg.id, 'resume', `no session \`${claudeSessionIdArg}\` in this thread's history`)
    return 'no such session in its history'
  }

  void gateway.react(msg.channelId, msg.id, '⏯️').catch(() => {})

  const outcome = await reviveThread({ thread, entry, orphan, ...byHand(threadId) })
  if (outcome.ok) {
    const { result } = outcome
    const note = result.bridge ? registry.get(result.sessionId)?.channelNote : undefined
    const [method, emoji] = outcome.method === 'resumed'
      ? [result.bridge === 'unknown' ? 'resumed, but its machine stopped answering: whether the session runs is not known until it does' : result.bridge
        ? `resumed — context restored, but bridge not yet connected (may need a moment)${note ? `. ${note}` : ''}`
        : 'resumed — full context restored', '⏯️']
      : outcome.method === 'forked'
        ? ['resumed (forked from dead session — transcript preserved)', '⏯️']
        : ['respawned (resume unavailable — reading thread history)', '🔁']
    await announceRecovery(msg, result, thread, method, emoji, outcome.lastTmuxName)
  } else if (outcome.failure.kind === 'busy') {
    await safeSend(msg.channelId, `⏳ A resume of this session is already in progress.`, { replyTo: msg.id })
    return 'a resume of it is already in progress'
  } else {
    const why = reviveFailureMessage(outcome.failure, 'all recovery methods failed')
    await reportError(msg.channelId, msg.id, 'resume', why)
    return why
  }
}

export async function handleRespawnIntercept(msg: InboundMessage, topic?: string, templateName?: string, selection?: { model: string; engine: ProviderId }): Promise<void> {
  await oneRecoveryPerThread(msg, () => respawnThread(msg, topic, templateName, selection))
}

async function respawnThread(msg: InboundMessage, topic?: string, templateName?: string, selection?: { model: string; engine: ProviderId }): Promise<void> {
  if (!msg.isThread) {
    await reportError(msg.channelId, msg.id, 'respawn', 'must be used in a thread')
    return
  }

  // `respawn +mod:` — respawn applying a spawn template
  // modifier. The template's prompt/tool settings are layered onto the
  // resurrect spawn, which already instructs the session to reread the thread.
  const template = templateName ? getTemplate(templateName) : undefined
  if (templateName && !template) {
    await reportError(msg.channelId, msg.id, 'respawn', `unknown template "${templateName}"`)
    return
  }

  const threadId = msg.effectiveThreadId ?? msg.channelId
  const thread = threadRegistry.get(threadId)

  // A template layers tools and a session type onto the respawn; an engine that does not take them is refused before anything is torn down.
  const earlier = recoveryEntry(thread?.sessionHistory ?? [])
  const respawnEngine = template ? (selection?.engine ?? recoveryEngine(earlier, registry.get(earlier?.sessionId ?? ''))) : undefined
  if (respawnEngine && !ENGINE_PROFILES[respawnEngine].takesTemplates) {
    await reportError(msg.channelId, msg.id, 'respawn', `templates (\`+f\`) are not available for ${ENGINE_PROFILES[respawnEngine].label} sessions`, 'Use a plain `respawn`.')
    return
  }

  let orphan: { info: SessionInfo; reason: string } | undefined
  const respawnLiveId = registry.getByThread(threadId)
  if (respawnLiveId) {
    const liveInfo = registry.get(respawnLiveId)
    if (liveInfo) {
      const occ = occupancy(liveInfo)
      if (blocksRecovery(occ)) {
        await reportError(msg.channelId, msg.id, 'respawn', `thread has a live session (**${liveInfo.tmuxName}**)`, occ === 'unreachable' ? (hosts.nameOf(liveInfo) === hosts.localName ? 'Its host cannot be reached; it is waiting for it. Try again when the host answers.' : `Its host (${hosts.nameOf(liveInfo)}) is not answering; the session waits for it. Try again when the host answers.`) : 'Use `kill` first, or `spawn:` for a new thread.')
        return
      }
      // An orphaned session would otherwise wedge respawn behind a kill the alert never mentioned; the revive tears
      // it down after taking what it carries. Prefer resume, which keeps the transcript.
      if (occ === 'orphaned') orphan = { info: liveInfo, reason: 'bridge was unreachable — respawning' }
    }
  }

  void gateway.react(msg.channelId, msg.id, '🔁').catch(() => {})

  const resolvedTopic = topic || thread?.topic || 'respawned session'
  const resurrectFrom = recoveryEntry(thread?.sessionHistory ?? [])?.tmuxName
  // A template respawn layers the template's prompt/tool settings onto the resurrect spawn. `trigger` is kept so
  // the session's origin still reads as the template in the spawn announce + `list sessions`; its label wins.
  const outcome = await reviveThread({
    thread: thread ?? threadStub(threadId, resolvedTopic),
    respawnOnly: true, ...(topic && { respawnTopic: topic }), orphan, ...byHand(threadId),
    ...(selection && { engine: selection.engine, model: selection.model }),
    ...(template && { respawnOpts: buildTemplateSpawnOpts(templateName!, template) }),
  })
  const result = outcome.ok ? outcome.result : undefined
  if (result) {
    const e = emojiOfName(result.name)
    const count = thread?.respawnCount ?? 0
    const countLabel = count > 0 ? ` ${COUNT_EMOJI[Math.min(count - 1, COUNT_EMOJI.length - 1)]}` : ''
    const tplLabel = templateName ? ` (${templateName})` : ''
    const [sentId] = await safeSend(msg.channelId, `🔁 ${e} \`${result.name}\`${tplLabel} respawned${countLabel} — reading thread history.\nView in any terminal: \`tmux attach -t ${result.name}\``, { replyTo: msg.id })
    if (count > 0 && sentId) void gateway.react(msg.channelId, sentId, '🧟').catch(() => {})
    const mainBridge = transport.get('main')
    if (mainBridge) {
      transport.sendToBridge(mainBridge, {
        type: 'notification',
        content: `[system] 🔁 ${e} \`${result.name}\` respawned in thread${resurrectFrom ? ` (was ${resurrectFrom})` : ''}`,
        meta: { chat_id: msg.channelId, message_id: msg.id, user: 'system', user_id: 'system', ts: nowDate().toISOString() },
      })
    }
    debouncedRefreshListDisplay()
  } else {
    await reportError(msg.channelId, msg.id, 'respawn', !outcome.ok ? reviveFailureMessage(outcome.failure, 'failed to spawn session') : 'failed to spawn session')
  }
}

// ---------------------------------------------------------------------------
// Destroy — permanently delete thread + anchor message (Discord only)
// ---------------------------------------------------------------------------

/** `killed`: what the kill just before it withdrew. That is said in the thread, which the destroy takes away, so the channel above is told; a destroy that declines tells it nothing. */
export async function handleDestroyIntercept(msg: InboundMessage, killed: readonly WithdrawnItem[] = []): Promise<void> {
  const threadId = msg.effectiveThreadId ?? msg.channelId
  const out = await destroyThread(threadId, msg.authorUsername, () => {
    void gateway.react(msg.channelId, msg.id, '💀').catch(() => {})
  })
  if (out.ok) {
    nameWithdrawnAbove(msg.parentChannelId ?? out.parentChannelId, out.lastSession ?? threadId, [...killed, ...out.withdrawnItems])
    return
  }
  if (out.kind === 'protocol-running' || out.kind === 'alive') void gateway.react(msg.channelId, msg.id, '❌').catch(() => {})
  const where = out.kind === 'delete-failed' ? out.parentChannelId ?? msg.channelId : msg.channelId
  void safeSend(where, `_${out.text}_`)
}

// Peek — screenshot the tmux pane and post it to the thread
// ---------------------------------------------------------------------------

export async function handlePeekIntercept(msg: InboundMessage, targetName?: string): Promise<void> {
  let info
  let name: string

  if (targetName) {
    info = [...registry.values()].find(s => s.tmuxName === targetName)
    if (!info && isForMain(msg) && (targetName === mainTmux() || targetName === 'main')) return peekMain(msg)
    if (!info) {
      void gateway.react(msg.channelId, msg.id, '❌').catch(() => {})
      void safeSend(msg.channelId, `No session named **${targetName}**`, { replyTo: msg.id })
      return
    }
    name = info.tmuxName
  } else {
    info = registry.resolveThreadSessionFromMsg(msg)
    if (!info && isForMain(msg)) return peekMain(msg)
    if (!info) {
      void gateway.react(msg.channelId, msg.id, '❌').catch(() => {})
      return
    }
    name = info.tmuxName
  }

  const adapter = adapterFor(info)
  await sendPeek(msg, name, adapter.surface(info), hosts.of(info), () => {
    const model = info.sessionMetadata?.model ?? info.engine ?? '?'
    return `📸 **${name}** · \`${model}\` · ${formatContextPercent(adapter, info)} · ${countsOf(info)} · ${formatDuration(nowMs() - info.createdAt)}`
  })
}

// Main has no registry record: no message count or model, only what its pane and tmux can say.
async function peekMain(msg: InboundMessage): Promise<void> {
  const name = mainTmux()
  await sendPeek(msg, name, claudeEngine.surface(mainSubject()), hosts.local, () =>
    `📸 **${name}** · main · ${mainContext() ?? '?'} · ${formatDuration(nowMs() - mainStartedAt())}`)
}

/** The pane screenshot (or text) of a session, under a header. target is the tmux surface, or null when there is none. */
async function sendPeek(msg: InboundMessage, name: string, target: string | null, host: Host, header: () => string): Promise<void> {
  if (target === null) {
    void gateway.react(msg.channelId, msg.id, '❌').catch(() => {})
    void safeSend(msg.channelId, `**${name}** interactive surface unavailable`, { replyTo: msg.id })
    return
  }

  void gateway.react(msg.channelId, msg.id, '📸').catch(() => {})
  const head = header()
  const [tmuxName, window] = target.split(':')   // a tmux session name holds no ':'
  const pane = { tmuxName: tmuxName!, window }

  if (hasFreeze()) {
    const outPath = join(tmpdir(), `hydra-peek-${name}-${nowMs()}.png`)
    try {
      renderPaneScreenshot(await host.screen(pane, { ansi: true }), outPath)
      const ids = await safeSend(msg.channelId, head, { files: [outPath], replyTo: msg.id })
      if (ids.length > 0) return
    } catch (err) {
      process.stderr.write(`daemon: peek screenshot failed: ${err}\n`)
    } finally {
      try { unlinkSync(outPath) } catch {}
    }
  }

  // Fallback: text capture
  try {
    const text = (await host.screen(pane, { lines: 60 })).trimEnd()
    await safeSend(msg.channelId, `${head}\n\`\`\`\n${(text || '(empty)').slice(-1800)}\n\`\`\``, { replyTo: msg.id })
  } catch (err) {
    await reportError(msg.channelId, msg.id, 'peek', `capture failed: ${err}`)
  }
}

// ---------------------------------------------------------------------------
// Handoff — ask the live session to write its state, then hand the thread to a
// fresh session (via the `handoff` tool, which does the kill + successor spawn)
// ---------------------------------------------------------------------------

export async function handleHandoffIntercept(msg: InboundMessage, selection?: { model: string; engine: ProviderId }, note?: string): Promise<void> {
  const threadId = msg.effectiveThreadId ?? msg.channelId
  const liveId = msg.isThread ? registry.getByThread(threadId) : undefined
  const info = liveId ? registry.get(liveId) : undefined
  if (!info) {
    await reportError(msg.channelId, msg.id, 'handoff', 'no live session in this thread', 'Use `respawn` to start one from the thread history.')
    return
  }
  // Its specialist restarts fresh: the same step as at its line, now. No letter is written, so there is nothing to carry a note or ask for a model.
  if (handoffProtocolFor(info) === 'kill_and_respawn') {
    if (selection || note) {
      await reportError(msg.channelId, msg.id, 'handoff', `\`${info.tmuxName}\` hands off by kill_and_respawn (its specialist's handoff_protocol): a fresh session starts from the kickoff, with no letter to carry a note, on its specialist's model`, 'Type a plain `handoff`.')
      return
    }
    // Ending it mid-turn would lose that turn's work for good (nothing resumes it): only an idle session, as at the line.
    if (!canAskHandoff(info, 'kill_and_respawn')) {
      await reportError(msg.channelId, msg.id, 'handoff', `\`${info.tmuxName}\` is busy (working, waiting on a permission, or in a protocol run), and a fresh restart would end that work`, 'Type `handoff` again once it is idle.')
      return
    }
    void gateway.react(msg.channelId, msg.id, '🔄').catch(() => {})
    const ended = info.tmuxName
    const handoffId = recordHandoffAsked({ ...handoffSubjectOf(info), protocol: 'kill_and_respawn', trigger: 'manual', startedNow: true })
    await autoHandoffIO.killAndRespawn(info).then(
      () => {
        recordHandoffFinished(handoffId)
        return safeSend(threadId, `🔄 \`${ended}\` restarted fresh from its kickoff (handoff_protocol = "kill_and_respawn"): no letter, and its old conversation is not continued.`, { replyTo: msg.id })
      },
      (err: unknown) => {
        recordHandoffFailed(handoffId, err)
        return err instanceof NotReplaced
          ? reportError(msg.channelId, msg.id, 'handoff', `\`${ended}\` was not restarted: ${err.message}`)
          : reportError(msg.channelId, msg.id, 'handoff', `restarting \`${ended}\` fresh failed: ${err instanceof Error ? err.message : err}`, 'The next message to it starts it again, fresh.')
      },
    ).catch(() => {})
    return
  }
  // A letter needs the handoff tool: a session without it (restricted, write-confined) could only ignore the ask.
  if (!canHandOff(info)) {
    await reportError(msg.channelId, msg.id, 'handoff', `\`${info.tmuxName}\` has no handoff tool (a restricted or write-confined session), so it can't write a letter`, `Set handoff_protocol = "kill_and_respawn" on its specialist in hydra.toml, or \`kill\` then \`respawn\`.`)
    return
  }
  // Before the session is asked for a letter: a model whose program is missing (or ineligible on this host) would end it for a successor that cannot start.
  const missingProgram = selection && successorEligibilityRefusal(hosts.nameOf(info), selection.engine, selection.model)
  if (missingProgram) {
    await reportError(msg.channelId, msg.id, 'handoff', missingProgram)
    return
  }
  requestHandoff(info, { channelId: msg.channelId, msgId: msg.id, threadId, requester: msg.authorUsername || 'the user', options: { selection, note } })
}
