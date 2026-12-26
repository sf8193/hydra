// "Fork from here": a new session that knows a chat up to one of its messages, and nothing after. The one it came from is not touched:
// its open questions are its thread's, its PR watches its own, and its holds its thread's, and a fork gets a new thread and record.

import { cutConversation, dropCut } from '../infra/claude-fork.js'
import { resolveEngine } from '../sessions/engine-instances.js'
import { registry, threadRegistry } from '../sessions/registry.js'
import { nowDate } from '../shared/clock.js'
import { claudeLaunchCwd, doSpawnSession } from './session-lifecycle.js'
import { sessionsOf } from './web-sessions.js'

export const forkDeps = { records: sessionsOf, engine: resolveEngine, cut: cutConversation, launchCwd: claudeLaunchCwd, spawn: doSpawnSession }

export async function forkFrom(thread: string, message: string, operator: string, deps: typeof forkDeps = forkDeps): Promise<{ threadId: string } | { error: string }> {
  // Only Claude's reader names a cut, and none in main's log, which holds other chats.
  const found = deps.records(thread).filter(r => !r.visitor).flatMap(r => {
    const m = deps.engine(r.engine).chat?.(r, thread)?.messages.find(m => m.id === message)
    return m?.cut ? [{ record: r, cut: m.cut }] : []
  }).at(-1)   // a resume reads its predecessor's log too: the newest record has its limits and model
  const from = found?.record.claudeSessionId
  if (!found || !from) return { error: 'it cannot be forked from here' }
  const { record, cut } = found
  const source = threadRegistry.get(thread)
  const past = source?.sessionHistory.findLast(h => h.sessionId === record.sessionId)
  const live = registry.get(record.sessionId)
  if (live?.policy ?? past?.policy) return { error: `${record.tmuxName} runs under limits a fork would not keep` }
  const cwd = deps.launchCwd(from)
  if (!cwd) return { error: 'its history is gone' }
  const model = live?.sessionMetadata?.model ?? past?.model
  const made = await deps.cut(from, cut, cwd, model)
  if ('error' in made) return made
  const after = new Date(made.at).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' })
  try {
    const result = await deps.spawn(`continuing: ${source?.topic ?? record.tmuxName}`, source?.anchorChannelId ?? source?.parentChannelId, undefined, {
      forkFrom: { claudeSessionId: made.id, parentName: record.tmuxName }, engine: 'claude', launchCwd: cwd, initiator: operator,
      ...(model && { model }), disallowedTools: live?.disallowedTools ?? past?.disallowedTools,
      inheritedLabel: live?.label ?? past?.label,
      promptPrefix: `Your conversation was cut after ${after}: you know nothing that was said or done later. Files on disk are as they are now (${nowDate().toISOString()}), not as they were then, so check before relying on what you remember of them. The last exchange, "Reply with just OK.", was hydra making the cut. ${record.tmuxName} goes on in its own thread.`,
    })
    const forked = threadRegistry.get(result.threadId)
    if (forked) { forked.forkedFrom = { thread, at: made.at }; threadRegistry.persist() }
    return { threadId: result.threadId }
  } catch (err) {
    dropCut(made.id)
    return { error: err instanceof Error ? err.message : String(err) }
  }
}
