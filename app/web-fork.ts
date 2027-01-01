// "Fork from here": a new session that knows a chat up to one of its messages, and nothing after. The one it came from is not touched:
// its open questions are its thread's, its PR watches its own, and its holds its thread's, and a fork gets a new thread and record.

import { hosts } from '../infra/host/pool.js'
import { resolveEngine } from '../sessions/engine-instances.js'
import { registry, threadRegistry } from '../sessions/registry.js'
import { nowDate } from '../shared/clock.js'
import type { HostName } from '../shared/host-protocol.js'
import { doSpawnSession } from './session-lifecycle.js'
import { sessionsOf } from './web-sessions.js'

export const forkDeps = {
  records: sessionsOf,
  engine: resolveEngine,
  inspect: (host: HostName | undefined, claudeSessionId: string) => hosts.of({ host }).runTask({ kind: 'inspect_fork', claudeSessionId }),
  cut: (host: HostName | undefined, from: string, at: string, cwd: string, model?: string) => hosts.of({ host }).runTask({ kind: 'cut_fork', from, at, cwd, ...(model && { model }) }),
  discardCut: (host: HostName | undefined, id: string) => hosts.of({ host }).runTask({ kind: 'drop_cut', id }),
  spawn: doSpawnSession,
}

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
  const host = hosts.nameOf(live ?? past ?? {})
  const inspected = await deps.inspect(host, from)
  if (!inspected.ok) return { error: inspected.reason }
  const cwd = inspected.cwd
  const model = live?.sessionMetadata?.model ?? past?.model
  const made = await deps.cut(host, from, cut, cwd, model)
  if (!made.ok) return { error: made.reason }
  const after = new Date(made.at).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' })
  try {
    const result = await deps.spawn(`continuing: ${source?.topic ?? record.tmuxName}`, source?.anchorChannelId ?? source?.parentChannelId, undefined, {
      forkFrom: { claudeSessionId: made.id, parentName: record.tmuxName }, engine: 'claude', launchCwd: cwd, initiator: operator,
      host,
      ...(model && { model }), disallowedTools: live?.disallowedTools ?? past?.disallowedTools,
      inheritedLabel: live?.label ?? past?.label,
      promptPrefix: `Your conversation was cut after ${after}: you know nothing that was said or done later. Files on disk are as they are now (${nowDate().toISOString()}), not as they were then, so check before relying on what you remember of them. The last exchange, "Reply with just OK.", was hydra making the cut. ${record.tmuxName} goes on in its own thread.`,
    })
    const forked = threadRegistry.get(result.threadId)
    if (forked) { forked.forkedFrom = { thread, at: made.at }; threadRegistry.persist() }
    return { threadId: result.threadId }
  } catch (err) {
    await deps.discardCut(host, made.id).catch(() => {})
    return { error: err instanceof Error ? err.message : String(err) }
  }
}
