// Disown: a session stops answering to the session that spawned it and answers to the operator alone. The spawner's whole hold on a
// child is one fact, the child's `parentId` (isParentOf): kill, peek, private send, the death notice, the report the child owes, its
// place in the Home tree. `parentId: null` is already "no owner" (a specialist is born so), and a handoff, revive or recovery carries
// it on (authorityId), so disowning is setting that one fact and releasing what else reads the old spawner (the thread's lineage).
// decideDisown says whether it may be done and why not; disownSession does it.
import { authorityId, isParentOf, parentSessionOf, registry, threadRegistry, type SessionInfo } from '../sessions/registry.js'
import { isProtocolParticipant } from '../sessions/protocol-registry.js'
import { emojiOf } from '../sessions/anchor-state.js'
import { safeSend } from '../infra/util.js'
import { withThreadLock } from '../sessions/specialists.js'
import { sessionByName } from './targets.js'
import { clearReportOwed } from './reply-guard.js'
import { refreshDashboardNow } from './dashboard.js'

/**
 * Who asks: `'operator'` (the operator's shell, and main, which acts for them), or the session that asked. `null` is a caller that showed
 * no record of its own: it owns nothing.
 */
export type Disowner = 'operator' | SessionInfo | null

/**
 * Why `asker` may not disown `info`, or undefined if it may. The spawner may, as it may kill; the operator and main may.
 * The session itself may not: the report it owes its spawner is not its to waive. A protocol participant answers to its protocol, not to whoever
 * spawned it (as for a kill), and no one disowns it.
 */
export function decideDisown(asker: Disowner, info: SessionInfo): string | undefined {
  if (isProtocolParticipant(info.sessionId)) return `cannot disown ${info.tmuxName} — it is a protocol participant`
  if (info.sessionType === 'thread_guest') return `cannot disown ${info.tmuxName} — it is a guest in another session's thread`
  if (authorityId(info) === null) return `${info.tmuxName} has no spawner: it already answers to the operator alone`
  if (asker === 'operator') return undefined
  if (asker && asker.sessionId === info.sessionId) return `cannot disown ${info.tmuxName} — a session cannot disown itself: it owes its spawner a report, and only its spawner or the operator can release it`
  if (!asker || !isParentOf(asker, info)) return `cannot disown ${info.tmuxName} — you can only disown sessions you spawned`
  return undefined
}

/**
 * Release the lineage of `threadId`: every entry's spawner thread moves to `formerSpawnerThreadId`, where nothing with authority reads it
 * (ownsLineage, spawnIntoRefusal, and a successor's inheritance in doSpawnSession read `spawnerThreadId`). The whole thread's entries move,
 * not the last: a successor inherits the latest entry that names a spawner, so one left behind would hand authority back.
 */
function releaseLineage(threadId: string): void {
  for (const e of threadRegistry.get(threadId)?.sessionHistory ?? []) {
    if (!e.spawnerThreadId) continue
    e.formerSpawnerThreadId = e.spawnerThreadId
    delete e.spawnerThreadId
  }
}

/**
 * Disown `info` from its spawner. Only after decideDisown allowed it. Its spawner's hold ends at once: no kill, peek or private send; no
 * death notice; no report owed; no row under it on Home. The thread's lineage goes too (releaseLineage), so the spawner may not destroy or
 * spawn into the thread once the session ends: only the operator and main may. Nothing is killed, and the session is not told: its next
 * `send_to_thread` to `parent` says it has none. Returns the spawner it was disowned from.
 */
export function disownSession(info: SessionInfo, by: string): SessionInfo | undefined {
  const spawner = parentSessionOf(info)
  info.parentId = null
  clearReportOwed(info)
  releaseLineage(info.threadId)
  const entry = threadRegistry.get(info.threadId)?.sessionHistory.findLast(h => h.sessionId === info.sessionId)
  if (entry) entry.parentId = null   // a revive reopened it with the parent it closed with; the build before this closes it with whatever it still holds
  threadRegistry.persist()
  registry.persist()
  const whom = spawner ? `${emojiOf(spawner)} \`${spawner.tmuxName}\`` : 'its spawner'
  void safeSend(info.threadId, `↪ disowned by ${by}: it no longer answers to ${whom}, only to the operator.`, { subtext: true })
  if (spawner && spawner.threadId !== info.threadId) {
    void safeSend(spawner.threadId, `↪ ${emojiOf(info)} \`${info.tmuxName}\` was disowned by ${by}: you can no longer kill or peek at it, it owes you no report, and you will get no notice when it ends.`, { subtext: true })
  }
  refreshDashboardNow()
  return spawner
}

/**
 * Disown the session answering to `name`, if `asker` may. Under the thread's lock, which a handoff, revive or recovery holds from the kill to the
 * successor's start: each reads its parent before that wait and carries it, so a disown made inside it would be lost. Waiting, it then acts on
 * whoever answers to the name, the successor.
 */
export async function disown(asker: Disowner, name: string, by: string): Promise<{ ok: true; session: SessionInfo; from?: SessionInfo } | { ok: false; text: string }> {
  const first = sessionByName(name)
  if (!first) return { ok: false, text: `session "${name}" not found` }
  return withThreadLock(first.threadId, async () => {
    const info = sessionByName(name)
    if (!info) return { ok: false as const, text: `session "${name}" not found` }
    const refusal = decideDisown(asker, info)
    if (refusal) return { ok: false as const, text: refusal }
    return { ok: true as const, session: info, from: disownSession(info, by) }
  })
}

/** The `disown_session` tool: main acts for the operator (as for kill_session); any other session answers for itself. */
export async function disownByTool(callerSessionId: string | undefined, name: string | undefined): Promise<string> {
  const asker: Disowner = !callerSessionId || callerSessionId === 'main' ? 'operator' : (registry.get(callerSessionId) ?? null)
  const r = await disown(asker, name ?? '', asker === 'operator' ? 'main' : (asker?.tmuxName ?? 'a session'))
  if (!r.ok) throw new Error(r.text)
  return `disowned ${r.session.tmuxName} from ${r.from?.tmuxName ?? 'its spawner'}; it answers to the operator alone now`
}
