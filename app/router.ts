import { gateway, PERMISSION_REPLY_RE } from '../infra/config.js'
import { attachmentStore, tellsSaveFailure } from './attachment-target.js'
import { reserveUserIngress } from './user-ingress.js'
import { extractContextLinks, warmContextLink, MAX_CONTEXT_LINKS } from './context-links.js'
import { refreshDashboard } from './dashboard.js'
import { registry, threadRegistry, type SessionInfo } from '../sessions/registry.js'
import { heldFor } from '../sessions/relaunch-hold.js'
import { flagStranger, notePrompt, decide } from './stranger.js'
import { transport } from '../sessions/bridge-transport.js'
import { operatorIds, fromOperator, gate, channelAllowed, channelPolicy, admitTaggedChannel, ackReactionOf, mentionsUs, droppedApp } from '../sessions/access.js'
import type { DownloadedFile } from '../gateways/gateway.js'
import { deliverReaction } from './reaction-delivery.js'
import type { InboundMessage, InboundOutcome } from '../gateways/gateway.js'
import { COMMAND_RE, SPAWN_MOD_RE, TEMPLATES_RE, PROTOCOLS_RE, HISTORY_RE, RECOVER_RE, RESUME_RE, PEEK_RE, FORK_EPH_RE, DELEGATE_QUICK_RE, DELEGATE_RE, KILL_DELEGATE_RE, KILL_BUILD_RE, SPIKE_RE, KILL_SPIKE_RE, UNWATCH_RE, WATCHES_RE, PERM_REPLY_RE, withoutLeadingTag, SPAWN_MODEL_RE, SPAWN_CODEX_RE, ENGINE_ALIAS_FORMS, SPAWN_WT_MODEL_RE, FORK_MODEL_RE, BARE_ALIAS_RE, BARE_CODEX_RE, SPAWN_RE, SPAWN_WT_RE, KILL_RE, LIST_RE, RESTART_RE, HEALTH_RE, RECONNECT_RE, COMMANDS_RE, THREAD_KILL_RE, DESTROY_RE, KILL_REVIEW_RE, isProtocolProse, USAGE_RE, FORK_RE, FORKS_RE, REVIEW_RE, BUILD_RE, misplacedModelHint, LISTEN_RE, PAUSE_RE, KEYS_RE, TMUX_KEY_MAP, resolveTmuxKey, parseHandoffCommand, isHandoffNearMiss } from './command-patterns.js'
import { transcribeDownloads, mergeTranscripts } from '../infra/transcription.js'

import { handleSpawnIntercept, handleTemplateSpawn, handleKillIntercept, handleRestartIntercept, handleReconnectIntercept, handleCommandsIntercept } from './commands/global.js'
import { handleRecoverIntercept } from './recovery.js'
import { resolveModelAlias, resolveEngineAlias, resolveAnyEngineAlias, isDeleteReaction, thumbOf, unknownModelMessage, DEFAULT_REVIEW_ROUNDS } from '../shared/constants.js'
import { hearerOf, hearerThread, heardMeta, isForMain, noteMainChannel } from '../sessions/main.js'
import { handleMainHandoffIntercept } from './main-handoff.js'
import { handleThreadKillIntercept, handleHandoffIntercept, handleDestroyIntercept, handleForkIntercept, handleForksIntercept, handleResumeIntercept, handleRespawnIntercept, handlePeekIntercept } from './commands/thread.js'
import { onThreadDeleted } from './destroy.js'
import { handleReviewIntercept, handleCancelReviewIntercept } from './commands/review.js'
import { handleBuildIntercept, handleCancelBuildIntercept } from './commands/build.js'
import { handleDelegatedBuildIntercept } from './commands/delegated-build.js'
import { handleSpikeIntercept, handleCancelSpikeIntercept } from './commands/spike.js'
import { extractModifiers, modifiersLast, partitionSpawnModifiers } from '../protocols/modifiers.js'
import { isThreadOccupied } from '../sessions/protocol-registry.js'
import { getRunByThread, cancelRun, takeOperatorAnswer } from './protocol-runner.js'
import { refreshSessionVisual } from '../sessions/anchor-state.js'
import { handleListIntercept, handleUsageIntercept, handleHealthIntercept, handleProtocolsIntercept, handleHistoryIntercept } from './commands/status.js'
import { handleWatchIntercept, handleUnwatchIntercept, handleWatchesIntercept, parseWatchCommand } from './commands/watch.js'
import { handleDecisionsCommand } from './commands/decisions.js'
import { killSession } from './session-lifecycle.js'
import { touchIdleLimit } from '../sessions/idle-limit.js'
import { pendingPermissions } from './permission.js'
import { notePendingReply } from './reply-guard.js'
import { deliverUserMessage } from './typed-delivery.js'
import { replyContextMeta, resolveReplyContext } from '../shared/reply-context.js'
import { getThreadIntercept } from './pane-probe.js'
import { takeLoginWord } from './login-outage.js'
import { isPreludeWord, isTypedCommand, refuseLateCommand } from './typed-commands.js'
import { reportError, safeSend } from '../infra/util.js'
import { occupancy } from '../sessions/session-reachability.js'
import { occupied } from '../sessions/occupancy.js'
import type { ProviderId, TmuxKeyAction } from '../engines/engine-adapter.js'
import { RESPAWN_RE } from '../infra/recovery-selection.js'
import { listTemplates, getTemplate, parseTemplateCommand } from './templates.js'
import { markUserMessaged } from '../infra/home-status.js'
import { noteHeard } from './recover-idle.js'
import { holdForSpecialist, holdingFor, whoseThread, setHeldDelivery } from './specialist-thread.js'
import { nowMs } from '../shared/clock.js'

type ProtocolModelSelection = { model: string; engine: ProviderId }

/** Whether a word (lowercase) is a session's name: a topic that opens with one is about that session, never a mistyped model. */
const isSessionName = (word: string): boolean => [...registry.values()].some(i => i.tmuxName.toLowerCase() === word)

function resolveProtocolModel(alias: string | undefined, channelId: string, replyTo: string): ProtocolModelSelection | undefined | false {
  if (!alias) return undefined
  const resolved = resolveAnyEngineAlias(alias)
  if (!resolved) {
    void safeSend(channelId, `_${unknownModelMessage(alias)}_`, { replyTo })
    return false
  }
  return resolved
}

// ---------------------------------------------------------------------------
// Notification payload builder (auto-downloads attachments)
// ---------------------------------------------------------------------------

export async function buildNotificationPayload(
  msg: InboundMessage,
  chatId: string,
  targetSessionId?: string,
): Promise<{ content: string; meta: Record<string, string> }> {
  // Started first: the lookup overlaps the downloads and transcription instead of adding to them.
  const replyLookup = resolveReplyContext(gateway, msg)
  let downloadedFiles: DownloadedFile[] = []
  let notSaved = ''
  if (msg.attachments.length > 0) {
    try {
      // A write-confined session reads only its own folder: its files go to its own inbox there, and the path is told to it.
      downloadedFiles = await gateway.downloadAttachments(registry.resolveThreadId(msg), msg.id, attachmentStore(targetSessionId))
    } catch (err) {
      process.stderr.write(`daemon: auto-download failed for ${msg.id}: ${err}\n`)
      // A confined session is told why (a full or replaced inbox is its own folder's to fix); the shared inbox's failures stay in the log, as before.
      if (tellsSaveFailure(targetSessionId)) notSaved = ` — not saved: ${err instanceof Error ? err.message : err}`
    }
  }

  const atts: string[] = downloadedFiles.length > 0
    ? downloadedFiles.map(f => `${f.name} (${f.contentType}, ${f.sizeKB}KB) -> ${f.path}`)
    : msg.attachments.map(att => {
        const kb = (att.size / 1024).toFixed(0)
        return `${att.name} (${att.contentType ?? 'unknown'}, ${kb}KB)${notSaved}`
      })

  // Voice dictation: transcribe any audio attachments so Claude reads the spoken prompt as text. The original
  // audio file stays in downloaded_files, so Claude can still inspect it if needed. No-op unless transcription
  // is enabled and an audio file is present.
  const transcripts = downloadedFiles.length > 0
    ? await transcribeDownloads(downloadedFiles)
    : []

  let content = msg.content || (atts.length > 0 ? '(attachment)' : '')
  if (transcripts.length > 0) {
    content = mergeTranscripts(content, transcripts)
  }

  let threadContext: Record<string, string> = {}
  if (msg.isThread) {
    const starter = await gateway.getThreadStarterInfo(msg.channelId)
    if (starter) {
      threadContext = {
        thread_name: starter.threadName,
        thread_starter_user: starter.starterUser,
        thread_starter_content: starter.starterContent,
        thread_starter_id: starter.starterId,
      }
    }
  }

  const replyContext = await replyLookup

  const meta: Record<string, string> = {
    chat_id: chatId,
    message_id: msg.id,
    user: msg.authorUsername,
    user_id: msg.authorId,
    ...(fromOperator(msg) && { operator: 'true' }),
    ts: msg.createdAt.toISOString(),
    ...(msg.late && { late: `arrived late, sent at ${msg.createdAt.toISOString()}` }),
    ...(atts.length > 0 ? { attachment_count: String(atts.length), attachments: atts.join('; ') } : {}),
    ...(downloadedFiles.length > 0 ? { downloaded_files: downloadedFiles.map(f => f.path).join('; ') } : {}),
    ...(transcripts.length > 0 ? { voice_transcript_count: String(transcripts.length) } : {}),
    ...replyContextMeta(replyContext),
    ...threadContext, ...await heardMeta(msg, chatId, targetSessionId),
  }

  return { content, meta }
}

// ---------------------------------------------------------------------------
// Deliver a message to a session
// ---------------------------------------------------------------------------

/**
 * Whether a message in a session's thread is meant for the session: a listening thread, a message that opens with the
 * session's name, a reply to one of ours, or a tag of the bot. Muted, the same message is dropped whoever sent it.
 * The answers that need no await come first, so a listening thread's message reaches `deliverToSession` without yielding.
 */
function heardWithoutAsking(info: SessionInfo, msg: InboundMessage): boolean {
  return (gateway.dmThreadsAreExclusive && msg.isDM) || info.listening
    || msg.content.toLowerCase().startsWith(info.tmuxName) || gateway.isReplyToUs(msg)
}

async function deliverToSession(msg: InboundMessage, targetSessionId: string, before?: Promise<unknown>): Promise<void> {
  // Nothing here may yield before enqueueUserMessage: its ingress slot is reserved synchronously.
  void gateway.typing(msg.channelId).catch(() => {})
  const ack = ackReactionOf()
  if (ack) {
    void gateway.react(msg.channelId, msg.id, ack).catch(() => {})
  }

  const sessionInfo = registry.get(targetSessionId)
  if (sessionInfo) {
    markUserMessaged(sessionInfo, fromOperator(msg))
    registry.debouncedPersist()

    const links = extractContextLinks(msg.content)
    if (links.length > 0) {
      const existing = new Set(sessionInfo.contextLinks ?? [])
      for (const url of links) existing.add(url)
      sessionInfo.contextLinks = [...existing].slice(-MAX_CONTEXT_LINKS)
      registry.debouncedPersist()
      for (const url of links) void warmContextLink(url).then(n => { if (n) refreshDashboard() })
    }
  }
  const chatId = sessionInfo?.threadId ?? msg.channelId

  return enqueueUserMessage(msg, targetSessionId, chatId, before)
}

/**
 * Reserve the session's ingress slot synchronously, then enrich and deliver
 * as a distinct next turn. `before` (a `!` interrupt) is awaited inside the
 * slot so the stripped message is admitted only after the interrupt settles.
 */
function enqueueUserMessage(msg: InboundMessage, targetSessionId: string, chatId: string, before?: Promise<unknown>): Promise<void> {
  noteHeard(registry.get(targetSessionId)?.threadId)   // in use: boot recovery measures idle from this
  return reserveUserIngress(targetSessionId, async () => {
    const { content, meta } = await buildNotificationPayload(msg, chatId, targetSessionId)
    // Trusted senders may be pasted or held (typed-delivery.ts) to avoid the harness's mid-turn "not from your user" warning.
    // A pasted or held message does not reach the bridge now, so the reply guard is armed here for every outcome.
    await deliverUserMessage(targetSessionId, content, meta, () => transport.sendOrQueue(targetSessionId, {
      type: 'notification', content, allowPiggyback: true,
      deferUntilTurnComplete: true, meta,
    }))
    notePendingReply(transport.current(targetSessionId), meta)   // relaunched for the tools since it was picked: the new launch owes it
  }, { before })
}

// ---------------------------------------------------------------------------
// Binding — daemon.ts calls bindRouter() once at boot
// ---------------------------------------------------------------------------

/** Registers the router's gateway handlers and the held-message delivery. */
export function bindRouter(): void {
  // A held message lands in the started session as any message in its thread does; one restored at boot lands the same way.
  setHeldDelivery(async (msg, info) => {
    info.lastActive = nowMs()
    registry.debouncedPersist()
    await enqueueUserMessage(msg, info.sessionId, info.threadId)
  })

  gateway.onThreadDelete(onThreadDeleted)

  gateway.onMessageDelete((messageId, threadId) => {
    if (!threadId) return
    const sessionId = registry.getByThread(threadId)
    if (!sessionId) return
    const info = registry.get(sessionId)
    if (!info) return
    if (info.anchorMessageId && messageId === info.anchorMessageId) {
      process.stderr.write(`daemon: anchor message deleted, killing session ${info.tmuxName}\n`)
      void killSession(info, 'anchor message deleted', { ended: 'killed' })
    } else {
      if (info.lastReplyId === messageId) {
        info.lastReplyId = undefined
        info.lastReplyAt = undefined
        registry.persist()
      }
    }
  })

  // A reaction answers a stranger prompt (👍/👎), deletes a message (🔪 by the operator), or else is a person's word to the thread's session.
  if (gateway.onReaction) {
    gateway.onReaction(async (event) => {
      const thumb = thumbOf(event.emoji)
      if (thumb !== undefined) {
        const who = operatorIds().includes(event.userId) && channelAllowed(event) ? decide(event.messageId, thumb) : undefined
        if (who && thumb) { threadRegistry.allowSenders(who.threadId, [who.senderId]); void onInbound(who.msg) }   // replay the dropped first message
        if (who) { void safeSend(who.threadId, `${thumb ? 'Listening to' : 'Ignoring'} <@${who.senderId}> in this thread.`); return }
      }
      if (!isDeleteReaction(event.emoji)) return deliverReaction(event)
      if (!operatorIds().includes(event.userId)) return
      if (!channelAllowed(event)) return
      try {
        await gateway.delete(event.channelId, event.messageId)
        process.stderr.write(`daemon: deleted message ${event.messageId} via reaction from ${event.userId}\n`)
      } catch (err) {
        process.stderr.write(`daemon: failed to delete message ${event.messageId}: ${err}\n`)
      }
    })
  }

  gateway.onMessage(onInbound)   // inbound message routing
  /** Whether the thread this message is in has a live session: a template word typed there is a message to it, not a spawn. */
  function sessionLiveIn(m: InboundMessage): boolean {
    const session = registry.getByThread(registry.resolveThreadId(m))
    const info = session ? registry.get(session) : undefined
    return info ? occupied(occupancy(info)) : false
  }

  /** A message held for a relaunch (sessions/relaunch-hold.ts), in the session's thread or, past the gate (`heard`), in a chat it hears
   *  (bind_session, a thread before its channel): once it settles, routed again, or refused in the chat with why. */
  function relaunchHeld(m: InboundMessage, heard = false): Promise<InboundOutcome> | undefined {
    const thread = registry.resolveThreadId(m)
    const home = !heard || registry.getByThread(thread) ? undefined : hearerThread([thread, m.parentChannelId])?.threadId
    const held = (m.isThread ? heldFor({ threadId: thread }) : undefined) ?? (home ? heldFor({ threadId: home }) : undefined)
    return held?.then(refused => {
      if (!refused) return onInbound(m)
      void safeSend(m.channelId, `_${refused}._`, { replyTo: m.id })
    })
  }

  async function onInbound(inbound: InboundMessage): Promise<InboundOutcome> {
    if (inbound.isBot && await droppedApp(inbound)) return   // another app is heard only when hydra.toml declares it as a person

    // The one chokepoint: nothing below, operator command or not, acts in a place this daemon is not allowed in.
    if (!channelAllowed(inbound) && !(await admitTaggedChannel(inbound))) return
    // A thread whose session is being relaunched has none for a while: the message waits, then is routed again (or refused with why).
    const held = relaunchHeld(inbound)
    if (held) return held
    const senderId = inbound.authorId
    const isAllowed = fromOperator(inbound)
    // The operator's tagged command is the command: the command handlers see it without the tag. Everything after them
    // (thread delivery, the gate) reads the message as it came, tag included: Slack finds the tag in the text.
    const bare = withoutLeadingTag(inbound.content, gateway.botId)
    let msg = isAllowed && COMMAND_RE.test(bare) ? { ...inbound, content: bare } : inbound
    // A command typed during an outage is not run late. It is read as the router below reads it: tag and all, where the router leaves the tag on.
    if (inbound.late && isAllowed && (isTypedCommand(msg.content, { liveThread: sessionLiveIn(msg) }) || (msg.isThread && isPreludeWord(bare)))) return refuseLateCommand(inbound, msg.content)

    if (!isAllowed && COMMAND_RE.test(msg.content)) {
      process.stderr.write(`daemon: command-shaped message from non-allowlisted sender ${senderId} ignored — only the operator may use commands\n`)
    }

    if (isAllowed) {
      if (msg.isThread) threadRegistry.markEndSeen(registry.resolveThreadId(msg))   // the operator wrote here: a crash that ended the thread's last session is seen, no longer trouble (endIsTrouble)
      // A run in its prelude (`review +owner-prompted`) takes the operator's prose; every command still goes to its handler.
      const takenByRun = async () => !!(await takeOperatorAnswer(registry.resolveThreadId(msg), bare, emoji => { void gateway.react(msg.channelId, msg.id, emoji).catch(() => {}) }))
      // Pane-probe intercept for non-thread messages (byte plan-mode posts to root channel)
      if (!msg.isThread) {
        const intercept = getThreadIntercept(msg.channelId)
        const lower = msg.content.trim().toLowerCase()
        if (intercept?.kind === 'plan_mode' && (lower === 'approve' || lower === 'reject')) { void intercept.handler(msg.content, msg.channelId, msg.id); return }
        // "login" in main answers an open login alert: hydra renews the login for every session.
        if (takeLoginWord(msg.channelId, msg.content, emoji => { void gateway.react(msg.channelId, msg.id, emoji).catch(() => {}) })) return
      }

      // "spawn codex: topic" / "spawn codex gpt-5.5: topic" — codex engine with optional model
      const spawnCodexMatch = msg.content.match(SPAWN_CODEX_RE)
      if (spawnCodexMatch) {
        const topic = spawnCodexMatch[2].trim()
        if (topic) {
          void handleSpawnIntercept(msg, topic, spawnCodexMatch[1] || undefined, 'codex')
          return
        }
      }

      // "spawn sol: topic", "spawn omp-sonnet: topic", "spawn neon: topic" — an alias selects both model and engine.
      for (const { engine, spawn } of ENGINE_ALIAS_FORMS) {
        const aliasMatch = msg.content.match(spawn)
        const topic = aliasMatch?.[2].trim()
        if (aliasMatch && topic) {
          void handleSpawnIntercept(msg, topic, resolveEngineAlias(engine, aliasMatch[1]), engine)
          return
        }
      }

      // "spawn sonnet: topic" / "new session haiku: topic" — model alias before colon
      const spawnModelMatch = msg.content.match(SPAWN_MODEL_RE)
      if (spawnModelMatch) {
        const topic = spawnModelMatch[2].trim()
        if (topic) {
          void handleSpawnIntercept(msg, topic, spawnModelMatch[1])
          return
        }
      }

      // "spawn +mod: topic" — spawn applying a template modifier.
      const spawnModMatch = msg.content.match(SPAWN_MOD_RE)
      if (spawnModMatch) {
        const modNames = [...spawnModMatch[1].matchAll(/\+(\w+)/g)].map(m => m[1].toLowerCase())
        const { template: templateMod, ignored } = partitionSpawnModifiers(modNames)
        const topic = spawnModMatch[2].trim()
        if (!templateMod) {
          void safeSend(msg.channelId, `_No spawn template matched \`${modNames.map(n => `+${n}`).join(' ')}\`. There are no template modifiers._`, { replyTo: msg.id })
          return
        }
        const template = getTemplate(templateMod.templateName)
        if (!template) {
          void safeSend(msg.channelId, `_Template \`${templateMod.templateName}\` is registered as a modifier but missing from the template registry._`, { replyTo: msg.id })
          return
        }
        if (ignored.length > 0) {
          void safeSend(msg.channelId, `_Ignored ${ignored.map(n => `\`+${n}\``).join(' ')} — a spawn applies a single template modifier._`, { replyTo: msg.id })
        }
        void handleTemplateSpawn(msg, templateMod.templateName, topic, template)
        return
      }

      const spawnMatch = msg.content.match(SPAWN_RE)
      if (spawnMatch) {
        const topic = spawnMatch[1].trim()
        // Catch "spawn sonnet:" (alias without topic) — don't spawn with "sonnet:" as topic
        const bareAlias = topic.match(BARE_ALIAS_RE) || ENGINE_ALIAS_FORMS.map(({ bare }) => topic.match(bare)).find(Boolean) || topic.match(BARE_CODEX_RE)
        if (bareAlias) {
          const alias = bareAlias[1] || 'codex'
          void safeSend(msg.channelId, `_\`spawn ${alias}:\` needs a topic — e.g. \`spawn ${alias}: describe the task\`_`, { replyTo: msg.id })
          return
        }
        if (topic) {
          void handleSpawnIntercept(msg, topic)
          return
        }
      }

      // spawn-wt sonnet: repo_name topic — worktree spawn with model alias
      const spawnWtModelMatch = msg.content.match(SPAWN_WT_MODEL_RE)
      if (spawnWtModelMatch) {
        const [, alias, repo, topic] = spawnWtModelMatch
        if (repo && topic.trim()) {
          void handleSpawnIntercept(msg, `wt:${repo.trim()} ${topic.trim()}`, alias)
          return
        }
      }

      for (const { engine, spawnWt } of ENGINE_ALIAS_FORMS) {
        const wtMatch = msg.content.match(spawnWt)
        if (wtMatch && wtMatch[2] && wtMatch[3].trim()) {
          void handleSpawnIntercept(msg, `wt:${wtMatch[2].trim()} ${wtMatch[3].trim()}`, resolveEngineAlias(engine, wtMatch[1]), engine)
          return
        }
      }

      // spawn-wt: repo_name topic — shorthand for worktree spawns
      const spawnWtMatch = msg.content.match(SPAWN_WT_RE)
      if (spawnWtMatch) {
        const repo = spawnWtMatch[1].trim()
        const topic = spawnWtMatch[2].trim()
        if (repo && topic) {
          void handleSpawnIntercept(msg, `wt:${repo} ${topic}`)
          return
        }
      }

      // The negative lookahead keeps the thread variants — `/kill!`,
      // `/kill --cascade`, `/kill +d` — out of the kill-by-name path, so `+d` is
      // read as a modifier rather than as the name of a session to kill. They are
      // matched further
      // down, not sessions named "!" or "--cascade".
      const killMatch = msg.content.match(KILL_RE)
      if (killMatch) {
        void handleKillIntercept(msg, killMatch[1].trim())
        return
      }

      const listMatch = msg.content.match(LIST_RE)
      if (listMatch) {
        void handleListIntercept(msg)
        return
      }

      const templatesMatch = msg.content.match(TEMPLATES_RE)
      if (templatesMatch) {
        const templates = listTemplates()
        if (templates.length === 0) {
          void safeSend(msg.channelId, 'No templates configured.', { replyTo: msg.id })
        } else {
          const lines = templates.map(t => {
            const actionTag = t.action ? ` _(+ ${t.action} protocol)_` : ''
            const modelTag = t.model ? ` \`[${t.model}]\`` : ''
            return `**${t.name}**${actionTag}${modelTag} — ${t.prompt.slice(0, 80)}${t.prompt.length > 80 ? '...' : ''}`
          })
          void safeSend(msg.channelId, `**Spawn Templates**\n${lines.join('\n')}`, { replyTo: msg.id })
        }
        return
      }

      const restartMatch = msg.content.match(RESTART_RE)
      if (restartMatch) {
        void handleRestartIntercept(msg)
        return
      }

      const healthMatch = msg.content.match(HEALTH_RE)
      if (healthMatch) {
        void handleHealthIntercept(msg)
        return
      }

      const protocolsMatch = msg.content.match(PROTOCOLS_RE)
      if (protocolsMatch) {
        void handleProtocolsIntercept(msg)
        return
      }

      const historyMatch = msg.content.match(HISTORY_RE)
      if (historyMatch) {
        void handleHistoryIntercept(msg)
        return
      }

      const reconnectMatch = msg.content.match(RECONNECT_RE)
      if (reconnectMatch) {
        void handleReconnectIntercept(msg)
        return
      }

      const recoverMatch = msg.content.match(RECOVER_RE)
      if (recoverMatch) {
        void handleRecoverIntercept(msg, recoverMatch[1]?.trim() || undefined)
        return
      }

      const commandsMatch = msg.content.match(COMMANDS_RE)
      if (commandsMatch) {
        void handleCommandsIntercept(msg)
        return
      }

      // `kill!` / `kill --cascade` still parse (so they never read as a session name) and kill the session.
      // `+d` / `+destroy` appends the `destroy` step, collapsing the two-command
      // sequence `destroy` itself demands (it refuses while a session is alive).
      // The modifiers compose: `kill! +d` cascades, kills, then deletes the thread.
      const threadKillMatch = msg.content.match(THREAD_KILL_RE)
      if (threadKillMatch && msg.isThread) {
        void handleThreadKillIntercept(msg, { cascade: !!threadKillMatch[1], destroy: !!threadKillMatch[2] })
        return
      }

      const destroyMatch = msg.content.match(DESTROY_RE)
      if (destroyMatch && msg.isThread) {
        void handleDestroyIntercept(msg)
        return
      }

      // "respawn" / "respawn: topic" / "respawn +mod:" — the optional `+mods` group applies a template to the respawn.
      const respawnMatch = msg.content.match(RESPAWN_RE)
      if (respawnMatch) {
        const selection = resolveProtocolModel(respawnMatch[1], msg.channelId, msg.id)
        if (selection === false) return
        const respawnModNames = respawnMatch[2] ? [...respawnMatch[2].matchAll(/\+(\w+)/g)].map(m => m[1].toLowerCase()) : []
        const respawnTopic = respawnMatch[3]?.trim() || undefined
        if (respawnModNames.length > 0) {
          const { template: respawnTemplateMod, ignored } = partitionSpawnModifiers(respawnModNames)
          if (!respawnTemplateMod) {
            void safeSend(msg.channelId, `_No template matched \`${respawnModNames.map(n => `+${n}`).join(' ')}\`. There are no template modifiers._`, { replyTo: msg.id })
            return
          }
          if (ignored.length > 0) {
            void safeSend(msg.channelId, `_Ignored ${ignored.map(n => `\`+${n}\``).join(' ')} — a respawn applies a single template modifier._`, { replyTo: msg.id })
          }
          void handleRespawnIntercept(msg, respawnTopic, respawnTemplateMod.templateName, selection)
        } else {
          void handleRespawnIntercept(msg, respawnTopic, undefined, selection)
        }
        return
      }

      // "handoff [model][: note]" — fresh session in this thread, optionally on another model
      const handoffCmd = parseHandoffCommand(msg.content)
      if (handoffCmd && isForMain(msg)) {
        void handleMainHandoffIntercept(msg, handoffCmd)
        return
      }
      if (handoffCmd && msg.isThread) {
        const selection = resolveProtocolModel(handoffCmd.model, msg.channelId, msg.id)
        if (selection === false) return
        void handleHandoffIntercept(msg, selection, handoffCmd.note)
        return
      }
      if (msg.isThread && isHandoffNearMiss(msg.content)) {
        void safeSend(msg.channelId, `_Not run as a handoff. To hand off with a note: \`handoff: <note>\` (or \`handoff <model>: <note>\`)._`, { replyTo: msg.id })
      }

      const resumeMatch = msg.content.match(RESUME_RE)
      if (resumeMatch) {
        void handleResumeIntercept(msg, resumeMatch[1])
        return
      }

      const usageMatch = msg.content.match(USAGE_RE)
      if (usageMatch) {
        void handleUsageIntercept(msg)
        return
      }

      const peekMatch = msg.content.match(PEEK_RE)
      if (peekMatch) {
        void handlePeekIntercept(msg, peekMatch[1])
        return
      }

      if (handleDecisionsCommand(msg)) return   // the list is global, answered wherever it is asked

      // Template as first-class command: "review: topic", "design: topic", etc.
      // Placed AFTER all hardcoded commands so new commands naturally take priority.
      // Skip in active session threads — let thread-scoped commands (design, review, build) handle it.
      {
        const templated = sessionLiveIn(msg) ? null : parseTemplateCommand(msg.content)
        if (templated) {
          void handleTemplateSpawn(msg, templated.templateName, templated.topic, templated.template, templated.model)
          return
        }
      }

      if (msg.isThread) {
        // "fork sonnet: topic" / "fork sol: topic" / "fork neon: topic" — fork with model (+ engine) override
        const forkModelMatch = msg.content.match(FORK_MODEL_RE)
        if (forkModelMatch) {
          const sel = resolveAnyEngineAlias(forkModelMatch[1])!
          void handleForkIntercept(msg, forkModelMatch[2].trim(), sel.model, { engine: sel.engine })
          return
        }

        const forkEphMatch = msg.content.match(FORK_EPH_RE)
        if (forkEphMatch) {
          void handleForkIntercept(msg, forkEphMatch[1]?.trim(), undefined, { ephemeral: true })
          return
        }

        const forkMatch = msg.content.match(FORK_RE)
        if (forkMatch) {
          void handleForkIntercept(msg, forkMatch[1]?.trim())
          return
        }

        const forksMatch = msg.content.match(FORKS_RE)
        if (forksMatch) {
          void handleForksIntercept(msg)
          return
        }

        // "review the timeout path too" is prose, not a second review: only the exact command form is a command here.
        if (isProtocolProse(msg.content) && await takenByRun()) return

        // One review command — `review` / `/review` (with the `review_v2` suffix
        // still accepted for backwards compat). Parses an optional model alias,
        // round count, topic, and `+modifier` lenses (e.g. `+s` for security).
        const reviewMatch = modifiersLast(msg.content).match(REVIEW_RE)
        if (reviewMatch) {
          const preModel = resolveProtocolModel(reviewMatch[1]?.toLowerCase(), msg.channelId, msg.id)
          if (preModel === false) return
          const postModel = resolveProtocolModel(reviewMatch[3]?.toLowerCase(), msg.channelId, msg.id)
          if (postModel === false) return
          const selection = preModel ?? postModel
          const rounds = parseInt(reviewMatch[2] ?? String(DEFAULT_REVIEW_ROUNDS))
          let topic: string | undefined = reviewMatch[4]?.trim()
          if (!selection && topic) {
            const hint = misplacedModelHint('review', topic, isSessionName)
            if (hint) {
              void safeSend(msg.channelId, hint, { replyTo: msg.id })
              return
            }
          }
          const { modifiers, topic: rest } = topic ? extractModifiers(topic) : { modifiers: [] as string[], topic }
          topic = rest
          void handleReviewIntercept(msg, rounds, topic, selection?.model, modifiers.length > 0 ? modifiers : undefined, selection?.engine)
          return
        }

        const cancelReviewMatch = msg.content.match(KILL_REVIEW_RE)
        if (cancelReviewMatch) {
          void handleCancelReviewIntercept(msg)
          return
        }

        const buildMatch = msg.content.match(BUILD_RE)
        if (buildMatch) {
          const preModel = resolveProtocolModel(buildMatch[1]?.toLowerCase(), msg.channelId, msg.id)
          if (preModel === false) return
          const postModel = resolveProtocolModel(buildMatch[3]?.toLowerCase(), msg.channelId, msg.id)
          if (postModel === false) return
          const rounds = parseInt(buildMatch[2] ?? '3')
          const task = buildMatch[4]?.trim()
          const selection = preModel ?? postModel
          if (!selection && task) {
            const hint = misplacedModelHint('build', task, isSessionName)
            if (hint) {
              void safeSend(msg.channelId, hint, { replyTo: msg.id })
              return
            }
          }
          void handleBuildIntercept(msg, rounds, task, selection?.model, selection?.engine)
          return
        }

        const delegateQuickMatch = msg.content.match(DELEGATE_QUICK_RE)
        if (delegateQuickMatch) {
          const preModel = resolveProtocolModel(delegateQuickMatch[1]?.toLowerCase(), msg.channelId, msg.id)
          if (preModel === false) return
          const postModel = resolveProtocolModel(delegateQuickMatch[3]?.toLowerCase(), msg.channelId, msg.id)
          if (postModel === false) return
          const dRounds = parseInt(delegateQuickMatch[2] ?? '1')
          const dTask = delegateQuickMatch[4]?.trim()
          const selection = preModel ?? postModel
          void handleDelegatedBuildIntercept(msg, dRounds, dTask, selection?.model, selection?.engine, { skipClarify: true })
          return
        }

        const delegateMatch = msg.content.match(DELEGATE_RE)
        if (delegateMatch) {
          const preModel = resolveProtocolModel(delegateMatch[1]?.toLowerCase(), msg.channelId, msg.id)
          if (preModel === false) return
          const postModel = resolveProtocolModel(delegateMatch[3]?.toLowerCase(), msg.channelId, msg.id)
          if (postModel === false) return
          const dRounds = parseInt(delegateMatch[2] ?? '3')
          const dTask = delegateMatch[4]?.trim()
          const selection = preModel ?? postModel
          void handleDelegatedBuildIntercept(msg, dRounds, dTask, selection?.model, selection?.engine)
          return
        }

        const cancelDelegateMatch = msg.content.match(KILL_DELEGATE_RE)
        if (cancelDelegateMatch) {
          void gateway.react(msg.channelId, msg.id, '🛑').catch(() => {})
          const threadId = registry.resolveThreadId(msg)
          const run = getRunByThread(threadId)
          if (!run) { await safeSend(msg.channelId, `No delegated build in progress.`, { replyTo: msg.id }); return }
          await cancelRun(run, 'cancelled by user')
          return
        }

        const cancelBuildMatch = msg.content.match(KILL_BUILD_RE)
        if (cancelBuildMatch) {
          void handleCancelBuildIntercept(msg)
          return
        }

        const spikeMatch = msg.content.match(SPIKE_RE)
        if (spikeMatch) {
          const spikeModel = resolveProtocolModel(spikeMatch[1]?.toLowerCase(), msg.channelId, msg.id)
          if (spikeModel === false) return
          const spikeTopic = spikeMatch[2]?.trim()
          void handleSpikeIntercept(msg, spikeTopic, spikeModel?.model, spikeModel?.engine)
          return
        }

        const cancelSpikeMatch = msg.content.match(KILL_SPIKE_RE)
        if (cancelSpikeMatch) {
          const threadId = registry.resolveThreadId(msg)
          const occupied = isThreadOccupied(threadId)
          if (occupied === 'spike') {
            void handleCancelSpikeIntercept(msg)
          } else if (!occupied) {
            void safeSend(msg.channelId, `No spike in progress in this thread.`, { replyTo: msg.id })
          } else {
            void safeSend(msg.channelId, `A ${occupied} is running, not a spike.`, { replyTo: msg.id })
          }
          return
        }

        const watchCmd = parseWatchCommand(msg.content)
        if (watchCmd) {
          void handleWatchIntercept(msg, watchCmd.url, { notifyGreen: watchCmd.notifyGreen })
          return
        }

        const unwatchMatch = msg.content.match(UNWATCH_RE)
        if (unwatchMatch) {
          void handleUnwatchIntercept(msg, unwatchMatch[1].trim())
          return
        }

        if (WATCHES_RE.test(msg.content)) { void handleWatchesIntercept(msg); return }
      }

      msg = inbound

      if (msg.isThread) {
        const resolvedThreadId = registry.resolveThreadId(msg)

        // Behind an answer already held for this thread's specialist: the started session may already be registered, and
        // this one still goes after the held one.
        const holding = holdingFor(resolvedThreadId)
        if (holding) {
          holdForSpecialist(resolvedThreadId, holding.specialist, msg, holding.conversationId)
          return
        }

        // Pane-probe temporary intercept: "approve" / "reject" for plan-mode stuck sessions.
        // Gated on the operator — sending keystrokes to a tmux pane is a privileged action.
        const intercept = getThreadIntercept(resolvedThreadId)
        if (intercept && isAllowed) {
          const lower = msg.content.trim().toLowerCase()
          if (intercept.kind === 'plan_mode' && (lower === 'approve' || lower === 'reject')) {
            void intercept.handler(msg.content, msg.channelId, msg.id)
            return
          }
        }

        const mappedSession = registry.getByThread(resolvedThreadId)
        process.stderr.write(`daemon: thread routing: channelId=${msg.channelId} effectiveThreadId=${msg.effectiveThreadId} resolvedThreadId=${resolvedThreadId} mappedSession=${mappedSession ?? 'none'} threadToSession keys=[${[...registry.threadToSession.keys()].join(',')}]\n`)
        if (mappedSession) {
          const info = registry.get(mappedSession)
          if (info && occupied(occupancy(info))) {
            // Someone is talking to it: an ephemeral session's idle window starts over.
            touchIdleLimit(mappedSession)
            const listenMatch = msg.content.match(LISTEN_RE)
            if (listenMatch) {
              info.listening = listenMatch[1].toLowerCase() === 'listen'
              registry.persist()
              const thread = threadRegistry.get(resolvedThreadId)
              if (thread) {
                thread.listenOverride = info.listening
                threadRegistry.persist()
              }
              void gateway.react(msg.channelId, msg.id, info.listening ? '👂' : '🔇').catch(() => {})
              return
            }

            const permReplyMatch = msg.content.match(PERM_REPLY_RE)
            if (permReplyMatch) {
              const behavior = permReplyMatch[1].toLowerCase() === 'allow' ? 'allow' : 'deny'
              // Find the most recent pending permission for this session
              let foundId: string | undefined
              for (const [reqId, perm] of pendingPermissions) {
                if (perm.sessionId === mappedSession) foundId = reqId
              }
              if (foundId) {
                const targetBridge = transport.get(mappedSession)
                if (targetBridge) {
                  transport.sendToBridge(targetBridge, {
                    type: 'permission_response',
                    request_id: foundId,
                    behavior,
                  })
                }
                pendingPermissions.delete(foundId)
                void gateway.react(msg.channelId, msg.id, behavior === 'allow' ? '✅' : '❌').catch(() => {})
              } else {
                void safeSend(msg.channelId, '_No pending permission for this session._', { replyTo: msg.id })
              }
              return
            }

            const pauseMatch = msg.content.match(PAUSE_RE)
            if (pauseMatch) {
              if (pauseMatch[1].toLowerCase() === 'pause') {
                const occupied = isThreadOccupied(resolvedThreadId)
                if (occupied) {
                  void reportError(msg.channelId, msg.id, 'pause', `a ${occupied} is active in this thread`, `Cancel the active ${occupied} first.`)
                  return
                }
              }
              info.paused = pauseMatch[1].toLowerCase() === 'pause'
              registry.persist()
              void gateway.react(msg.channelId, msg.id, info.paused ? '⏸' : '▶️').catch(() => {})
              refreshSessionVisual(resolvedThreadId)
              return
            }

            const keysMatch = msg.content.match(KEYS_RE)
            if (keysMatch) {
              if (info.paused) {
                void gateway.react(msg.channelId, msg.id, '⏸').catch(() => {})
                return
              }
              // Collapse multiline to single line — CC slash commands are single-line
              const text = keysMatch[1].replace(/\n/g, ' ').trim()
              if (text) {
                try {
                  const adapter = info.adapter
                  const target = adapter.surface(info)
                  if (target === null) throw new Error(`interactive surface is unavailable`)
                  const tokens = text.split(/\s+/)
                  const resolved = tokens.map(resolveTmuxKey)
                  const allKeyNames = resolved.every((r): r is string => r !== null)
                  let action: TmuxKeyAction = allKeyNames
                    ? { target, mode: 'raw', keys: resolved }
                    : { target, mode: 'literal', text }
                  // Trailing key detection: if the last token is a recognized key
                  // name (e.g. "enter", "escape"), split it off so it's sent as a
                  // key press rather than typed literally.
                  if (!allKeyNames && tokens.length > 1) {
                    const lastToken = tokens[tokens.length - 1]
                    const trailingKey = TMUX_KEY_MAP.get(lastToken.toLowerCase())
                    if (trailingKey) {
                      action = { target, mode: 'literal', text: tokens.slice(0, -1).join(' '), trailingKey }
                    }
                  }
                  const keyOpts = allKeyNames
                    ? { raw: true }
                    : action.mode === 'literal' && 'trailingKey' in action ? { trailingKey: action.trailingKey } : undefined
                  const keyText = allKeyNames ? resolved.join(' ') : (action.mode === 'literal' ? action.text ?? text : text)
                  const result = await adapter.sendKeys(info, keyText, keyOpts); if (!allKeyNames && /^\/clear(?:\s|$)/.test(keyText.trim()) && threadRegistry.get(info.threadId)?.holds?.length) { info.holdsUntold = true; registry.debouncedPersist() }
                  if (result.queued) {
                    void gateway.react(msg.channelId, msg.id, '⏳').catch(() => {})
                    process.stderr.write(`daemon: queued keys for ${info.tmuxName}: ${text.slice(0, 100)}\n`)
                  } else {
                    void gateway.react(msg.channelId, msg.id, '⌨️').catch(() => {})
                    process.stderr.write(`daemon: sent keys to ${info.tmuxName}: ${text.slice(0, 100)}\n`)
                    setTimeout(() => { void handlePeekIntercept(msg) }, 1000)
                  }
                } catch (err) {
                  void gateway.react(msg.channelId, msg.id, '❌').catch(() => {})
                  process.stderr.write(`daemon: sending keys failed for ${info.tmuxName}: ${err instanceof Error ? err.message : err}\n`)
                }
                return
              }
            }

            if (msg.content.startsWith('!') && msg.content.length > 1) {
              const stripped = msg.content.slice(1).trim()
              if (stripped) {
                void gateway.react(msg.channelId, msg.id, '⚡').catch(() => {})
                // Capture the interrupt synchronously, before this message's
                // ingress slot, so later messages cannot overtake it.
                let interrupted: Promise<unknown>
                try {
                  const interruptAdapter = info.adapter
                  interruptAdapter.surface(info)
                  // 50ms lets a TUI-keystroke interrupt (Claude) land before delivery.
                  interrupted = interruptAdapter.interrupt(info).then(() => new Promise(r => setTimeout(r, 50)))
                  process.stderr.write(`daemon: interrupt requested for ${info.tmuxName} via ! prefix\n`)
                } catch (err) {
                  interrupted = Promise.reject(err)
                }
                msg.content = stripped
                info.lastActive = nowMs()
                registry.debouncedPersist()
                void deliverToSession(msg, mappedSession, interrupted)
                return
              }
            }

            if (await takenByRun()) return
            if (heardWithoutAsking(info, msg) || await mentionsUs(msg)) {
              info.lastActive = nowMs()
              registry.debouncedPersist()
              void deliverToSession(msg, mappedSession)
              return
            }

            return
          }
        }
        if (await takenByRun()) return   // the owner is away: the run still hears the operator
      }
    }

    const strangerThread = !isAllowed && msg.isThread ? registry.resolveThreadId(msg) : undefined
    const result = strangerThread && threadRegistry.isSenderAllowed(strangerThread, senderId)
      ? { action: 'deliver' as const }
      : await gate(msg)

    if (result.action === 'drop') {
      if (strangerThread && registry.getByThread(strangerThread) && flagStranger(strangerThread, senderId)) {
        void safeSend(strangerThread, `Stranger danger: <@${senderId}> is not the operator. <@${operatorIds()[0]}>, react 👍 to this message and I'll listen to them in this thread, or 👎 to ignore them.`, { replyTo: msg.id }).then(ids => { for (const id of ids) notePrompt(id, strangerThread, senderId, msg) })
      }
      return
    }

    // A muted thread stays muted for an admitted stranger: who may speak is settled above; whether this message is meant
    // for the session is the same question for every sender.
    if (strangerThread) {
      const heldBy = registry.getByThread(strangerThread)
      const held = heldBy ? registry.get(heldBy) : undefined
      if (held && occupied(occupancy(held)) && !heardWithoutAsking(held, msg) && !(await mentionsUs(msg))) return
    }

    let chat_id = registry.resolveThreadId(msg)

    if (!msg.isDM && !msg.isThread) {
      const policy = channelPolicy(msg)
      if (policy?.threadReply) {
        const preview = msg.content.slice(0, 50).replace(/<@!?\d+>\s*/g, '').trim() || 'Thread'
        const archiveDuration = 1440

        const existingSessionId = msg.hasExistingThread && msg.existingThreadId
          && registry.getByThread(msg.existingThreadId)
        if (msg.hasExistingThread && msg.existingThreadId && !existingSessionId) {
          chat_id = msg.existingThreadId
        } else {
          const threadId = await gateway.startThreadOnMessage(msg, preview, archiveDuration)
          if (threadId) {
            chat_id = threadId
          }
        }
      }
    }

    const permMatch = PERMISSION_REPLY_RE.exec(msg.content)
    if (permMatch && isAllowed) {
      const requestId = permMatch[2]!.toLowerCase()
      const pending = pendingPermissions.get(requestId)
      const targetSessionId = pending?.sessionId ?? 'main'
      const targetBridge = transport.get(targetSessionId)
      if (targetBridge) {
        transport.sendToBridge(targetBridge, {
          type: 'permission_response',
          request_id: requestId,
          behavior: permMatch[1]!.toLowerCase().startsWith('y') ? 'allow' : 'deny',
        })
      }
      pendingPermissions.delete(requestId)
      const emoji = permMatch[1]!.toLowerCase().startsWith('y') ? '✅' : '❌'
      void gateway.react(msg.channelId, msg.id, emoji).catch(() => {})
      return
    }

    void gateway.typing(msg.channelId).catch(() => {})

    const ack = ackReactionOf()
    if (ack) {
      void gateway.react(msg.channelId, msg.id, ack).catch(() => {})
    }

    let targetSessionId = 'main'
    let effectiveChatId = chat_id

    if (msg.isThread) {
      const rtid = registry.resolveThreadId(msg)
      const mappedSession = registry.getByThread(rtid)
      if (mappedSession && registry.has(mappedSession)) {
        const info = registry.get(mappedSession)!
        if (occupied(occupancy(info))) {
          targetSessionId = mappedSession
          info.lastActive = nowMs()
          registry.debouncedPersist()
          effectiveChatId = info.threadId
        }
      }
      // Its session ended for a relaunch while this message was on its way here: it waits for the new launch, not main.
      const heldNow = targetSessionId === 'main' ? relaunchHeld(inbound) : undefined
      if (heldNow) return heldNow
      // A specialist's own thread with nobody home (its declared thread, or a thread its conversation's session last held): the
      // operator's answer is the specialist's, never main's. It is held and the session is started by the rule; the message then
      // lands in its thread like any other.
      const owner = targetSessionId === 'main' && isAllowed ? whoseThread(rtid) : undefined
      if (owner) {
        holdForSpecialist(rtid, owner.specialist, msg, owner.conversationId)
        return
      }
    }
    const heldHearer = targetSessionId === 'main' ? relaunchHeld(inbound, true) : undefined   // a chat its relaunched hearer hears: waits, not main
    if (heldHearer) return heldHearer
    if (targetSessionId === 'main') targetSessionId = hearerOf(msg)?.sessionId ?? 'main'   // a session bound to this chat (bind_session) hears it before main
    if (targetSessionId === 'main' && !msg.isThread) noteMainChannel(msg.channelId)
    await enqueueUserMessage(msg, targetSessionId, effectiveChatId)
  }
}
