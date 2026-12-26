import { registry, threadRegistry } from '../sessions/registry.js'
import { attach, waitingFiles } from '../infra/web-files.js'
import { attachmentStore } from './attachment-target.js'
import { taskId } from './web-sessions.js'
import type { Picked } from './spawn-models.js'
import { transport } from '../sessions/bridge-transport.js'
import { safeSend } from '../infra/util.js'
import { gateway } from '../infra/config.js'
import { emojiOfName } from '../sessions/anchor-state.js'
import { resolveModelAlias } from '../shared/constants.js'
import type { ProviderId } from '../engines/engine-adapter.js'
import { doSpawnSession } from './session-lifecycle.js'
import { parseTemplateTopic, buildTemplateSpawnOpts, runTemplateAction, getTemplate } from './templates.js'
import { debouncedRefreshListDisplay } from './commands/status.js'
import { confirmedStuckState, isBlockingKind, resolveStuckFromHome } from './pane-probe.js'
import { handleResumeIntercept } from './commands/thread.js'
import { refreshDashboardNow } from './dashboard.js'
import { reviveThreadForDelivery } from './recovery.js'
import { daemonPastOrphanGrace } from '../sessions/occupancy.js'
import { homeRecoverable } from '../infra/home-status.js'
import { nowDate } from '../shared/clock.js'

const liveDeps = {
  session: (sessionId: string) => registry.get(sessionId),
  connected: (sessionId: string) => transport.has(sessionId),
  stuck: confirmedStuckState,
  daemonWarm: () => daemonPastOrphanGrace(),
  send: safeSend,
  resume: handleResumeIntercept,
  resolveStuck: resolveStuckFromHome,
  refresh: refreshDashboardNow,
}

/** Does what the status button of a row showing `shown` does, or returns why it did nothing. */
export async function runHomeStatusAction(sessionId: string, shown: string, deps: typeof liveDeps = liveDeps): Promise<string | undefined> {
  try {
    const info = deps.session(sessionId)
    if (!info) return 'that session is gone'
    if (shown === 'disconnected') {
      if (deps.connected(sessionId)) return 'it is connected again'
      if (!homeRecoverable(info.sessionType, deps.stuck(info.tmuxName), deps.daemonWarm())) return 'hydra cannot recover it yet: it is starting, waiting on a dialog, or a guest in its thread'
      const [anchorId] = await deps.send(info.threadId, `> ⏯️ Recover requested for **${info.tmuxName}** from the Home tab.`)
      if (!anchorId) {
        process.stderr.write(`daemon: home recover ${info.tmuxName}: thread post failed, recover not started\n`)
        return 'the post to its thread failed, so recovery was not started'
      }
      return await deps.resume({ id: anchorId, channelId: info.threadId, isThread: true, effectiveThreadId: info.threadId })
    } else if (isBlockingKind(shown)) {
      return await deps.resolveStuck(info.tmuxName, shown)
    } else return `there is nothing to restart while it shows ${shown}`
  } finally {
    deps.refresh()
  }
}

/**
 * The web page's fix for a row, or why it did nothing. A crashed session is known by its thread's history, not by a record, so its
 * thread is revived; any other is the Home tab's own action.
 */
export async function fixSession(sessionId: string, shown: string, user: string): Promise<string | undefined> {
  const crash = threadRegistry.unseenCrashes().find(c => c.last.sessionId === sessionId)
  if (!crash) return runHomeStatusAction(sessionId, shown)
  if (shown !== 'crashed') return 'it has crashed since'
  const revived = await reviveThreadForDelivery(crash.thread.threadId, user)
  refreshDashboardNow()
  return revived.ok ? undefined : revived.reason
}

/**
 * The Home tab's "spawn" box: a topic, optionally `template [model]:` prefixed and `--codex` flagged, becomes a session.
 * `files`: ids of uploads waiting, which it gets with its first prompt and its chat shows with the topic.
 */
export async function runHomeSpawnAction(topic: string, userId: string, picked?: Picked, files: readonly string[] = []): Promise<{ threadId: string } | { error: string }> {
  try {
    // A typed `spawn` form is what chat makes of it: its task is never read again for a template.
    let parsed = picked?.typed ? null : parseTemplateTopic(topic)
    let modelOverride: string | undefined
    let engine: ProviderId | undefined

    // "review sonnet: topic" — parseTemplateTopic sees "review sonnet" as candidate, misses it.
    // Fall back: split prefix on space to find "template model: topic".
    if (!parsed && !picked?.typed) {
      const colonIdx = topic.indexOf(':')
      if (colonIdx > 0) {
        const prefix = topic.slice(0, colonIdx).trim().toLowerCase()
        const spaceIdx = prefix.indexOf(' ')
        if (spaceIdx > 0) {
          const tplName = prefix.slice(0, spaceIdx)
          const modelAlias = prefix.slice(spaceIdx + 1)
          const tpl = getTemplate(tplName)
          const resolved = resolveModelAlias(modelAlias)
          if (tpl && resolved) {
            parsed = { templateName: tplName, template: tpl, topic: topic.slice(colonIdx + 1).trim() }
            modelOverride = resolved
          }
        }
      }
    }

    let cleanTopic = parsed?.topic || topic

    // --codex flag support
    if (/\s*--codex\b/.test(cleanTopic)) {
      engine = 'codex'
      cleanTopic = cleanTopic.replace(/\s*--codex\b/, '').trim()
    }
    if (!cleanTopic.trim()) {
      const hint = parsed?.templateName ?? 'review'
      void gateway.send(userId, `_Need a topic — e.g. \`${hint}: describe the task\`_`).catch(() => {})
      return { error: 'a session needs a topic' }
    }

    const template = parsed ? buildTemplateSpawnOpts(parsed.templateName, parsed.template, modelOverride) : undefined
    // In the first prompt, so it has them from its first turn; not in the topic, which names it.
    const paths = files.length ? await attachmentStore(undefined)(waitingFiles(files)) : []
    const promptPrefix = [template?.promptPrefix, paths.length && `[attachments: ${paths.join('; ')}] Attached to the request below: read them first.`].filter(Boolean).join('\n\n')
    const spawnOpts = {
      ...template,
      ...(promptPrefix && { promptPrefix }),
      ...(engine && { engine }),
      // A typed `spawn` form's, as chat passes them.
      ...(picked?.model && { model: picked.model }),
      ...(picked?.engine && { engine: picked.engine }),
      initiator: userId,
    }

    const result = await doSpawnSession(cleanTopic, undefined, undefined, spawnOpts)
    // The session runs whatever becomes of this: a failure here must not ask for a second one.
    try { attach(result.threadId, taskId(result.sessionId), files) } catch (err) { process.stderr.write(`daemon: home:spawn: the files of ${result.name} are not shown in its chat: ${err}\n`) }

    if (parsed) {
      const parts: string[] = [`**${parsed.templateName}** template`]
      if (modelOverride) parts.push(`model \`${modelOverride}\``)
      void safeSend(result.threadId, `_Using ${parts.join(' · ')}_`)
      if (parsed.template.action) {
        try {
          await runTemplateAction(parsed.template.action, result.threadId, result.sessionId, cleanTopic)
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err)
          void safeSend(result.threadId, `_Action **${parsed.template.action}** failed: ${errMsg}_`)
        }
      }
    }

    // Notify main bridge so the main session sees the spawn
    const mainBridge = transport.get('main')
    if (mainBridge) {
      const label = parsed?.templateName
      const labelSuffix = label ? ` (${label})` : ''
      const modelSuffix = modelOverride ? ` [${modelOverride}]` : ''
      transport.sendToBridge(mainBridge, {
        type: 'notification',
        content: `[system] Spawned ${emojiOfName(result.name)} \`${result.name}\`${labelSuffix}${modelSuffix} for: ${cleanTopic}${result.url ? ` — ${result.url}` : ''}`,
        meta: { chat_id: 'home', message_id: '', user: 'system', user_id: userId, ts: nowDate().toISOString() },
      })
    }

    process.stderr.write(`daemon: home:spawn created session ${result.name}${parsed ? ` (template: ${parsed.templateName})` : ''}\n`)
    refreshDashboardNow()
    debouncedRefreshListDisplay()
    return { threadId: result.threadId }
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err)
    process.stderr.write(`daemon: home:spawn failed: ${errMsg}\n`)
    void gateway.send(userId, `_Spawn failed: ${errMsg}_`).catch(() => {})
    return { error: errMsg }
  }
}
