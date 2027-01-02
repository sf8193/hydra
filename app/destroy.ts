// Destroy — permanently delete a session's thread + anchor message (Discord only).
//
// The one implementation behind every way of destroying: the chat commands
// `destroy` and `kill +d`, the `kill_session` tool and `hydra kill --destroy`.
// Each caller decides *whether it may* (chat: the operator allowlist; tool: the
// spawner; CLI: the local socket) and how to report; this decides *whether it
// can* — and does it.

import { gateway } from '../infra/config.js'
import { safeSend } from '../infra/util.js'
import { isParentOf, registry, threadRegistry, type SessionInfo } from '../sessions/registry.js'
import { isProtocolParticipant } from '../sessions/protocol-registry.js'
import { emitSessionDeath, killSession } from './session-lifecycle.js'
import { debouncedRefreshListDisplay } from './commands/status.js'
import { isThreadOccupied } from '../sessions/protocol-registry.js'
import { withdrawThreadItems } from '../sessions/items.js'
import { formatWithdrawnItemsNote, type WithdrawnItem } from '../shared/items.js'
import { unwatchThread } from '../connectors/github/pr-watch.js'
import { emit } from '../infra/event-bus.js'
import { currentHydraConfig, decisionsEnabled } from '../infra/hydra-config.js'
import { listSpecialists } from '../sessions/specialists.js'
import { ownsLineage } from '../sessions/lineage.js'
import { occupancy, type ResolvedSessionId } from '../sessions/session-reachability.js'
import { cleanLaunchFilesOf } from '../infra/host/pool.js'
import { nowMs } from '../shared/clock.js'
import { unlinkRehomed } from './thread-kept.js'

export type DestroyOutcome =
  | { ok: true; withdrawnItems: WithdrawnItem[]; lastSession?: string; parentChannelId?: string }
  | { ok: false; kind: 'unsupported' | 'protocol-running' | 'alive' | 'in-progress' | 'delete-failed' | 'disabled' | 'not-a-thread' | 'specialist-thread'; text: string; parentChannelId?: string }

/**
 * Delete `threadId` and its anchor, then forget its session record.
 * `by` is who asked, for the log. `onProceed` runs once every guard has passed,
 * just before the deletion (the chat reaction goes here, while its message still exists).
 */
export function destroyRefusal(threadId: string): Extract<DestroyOutcome, { ok: false }> | undefined {
  if (!gateway.deleteThread) return { ok: false, kind: 'unsupported', text: '`destroy` is only available on Discord.' }
  const running = isThreadOccupied(threadId)
  if (running) return { ok: false, kind: 'protocol-running', text: `A **${running}** is in progress. Cancel or wait for completion.` }
  return undefined
}

/** Threads `destroyThread` is deleting or has deleted, with when, until the chat app's echo of the delete is read (`onThreadDeleted`): the
 *  destroy owns that thread's cleanup, whichever of the two ends first. An echo that never comes (the gateway was reconnecting, the thread
 *  was not cached) is forgotten after ECHO_MAX_AGE_MS; a thread id is never reused, so a kept one would only cost a string. */
const destroyEchoes = new Map<string, number>()
const ECHO_MAX_AGE_MS = 3_600_000
const forgetOldEchoes = (now: number): void => { for (const [id, at] of destroyEchoes) if (now - at > ECHO_MAX_AGE_MS) destroyEchoes.delete(id) }
/** Threads being destroyed now: a second destroy of one waits for nothing and does nothing, so one thread's cleanup runs once. */
const destroying = new Set<string>()
/** Threads `onThreadDeleted` is cleaning up now: deduplicates concurrent `delete()` + echo or duplicate echoes without colliding with `destroyIn`'s pre-delete fetches. */
const cleaningUp = new Set<string>()
export const _clearDestroyEchoesForTesting = (): void => { destroyEchoes.clear(); destroying.clear(); cleaningUp.clear() }

export async function destroyThread(threadId: string, by: string, onProceed?: () => void, opts?: { keepAnchor?: boolean }): Promise<DestroyOutcome> {
  const refused = destroyRefusal(threadId)
  if (refused) return refused

  const sessionId = registry.getByThread(threadId)
  const info = sessionId ? registry.get(sessionId) : undefined

  if (info && occupancy(info) !== 'dead') {
    return { ok: false, kind: 'alive', text: `Session **${info.tmuxName}** is still alive. Kill it first with \`kill\`, or use \`kill +d\`.` }
  }

  if (decisionsEnabled() && destroying.has(threadId)) return { ok: false, kind: 'in-progress', text: 'This thread is already being destroyed.' }
  destroying.add(threadId)
  try { return await destroyIn(threadId, by, info, onProceed, opts) } finally { destroying.delete(threadId) }
}

async function destroyIn(threadId: string, by: string, info: SessionInfo | undefined, onProceed: (() => void) | undefined, opts: { keepAnchor?: boolean } | undefined): Promise<DestroyOutcome> {
  const sessionId = info?.sessionId
  onProceed?.()

  const thread = threadRegistry.get(threadId)
  let parentChannelId = thread?.parentChannelId ?? info?.anchorChannelId
  let anchorMessageId = thread?.anchorMessageId ?? info?.anchorMessageId

  if (!parentChannelId || !anchorMessageId) {
    try {
      const channelInfo = await gateway.fetchChannel(threadId)
      if (channelInfo.isThread && channelInfo.parentId) {
        parentChannelId = parentChannelId ?? channelInfo.parentId
      }
      if (!anchorMessageId) {
        const starter = await gateway.getThreadStarterInfo(threadId)
        if (starter) anchorMessageId = starter.starterId
      }
    } catch {
      process.stderr.write(`daemon: destroy: failed to fetch thread anchor info for ${threadId}\n`)
    }
  }

  // Delete thread BEFORE registry cleanup — if the API call fails, the registry
  // stays intact so the thread isn't orphaned from hydra's perspective.
  forgetOldEchoes(nowMs())
  destroyEchoes.set(threadId, nowMs())
  try {
    await gateway.deleteThread!(threadId) // destroyRefusal checked it
    // No creator check any more, so the log is the record of who did it.
    process.stderr.write(`daemon: destroy: deleted thread ${threadId} (by ${by})\n`)
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err)
    process.stderr.write(`daemon: destroy: thread deletion failed: ${errMsg}\n`)
    // The delete may have reached the chat app and failed only here: its echo then came already (and was left to this destroy), so the thread is
    // gone and the destroy goes on as one that succeeded, anchor and all: a caller told it failed would try again on a thread that is not there.
    // With no echo yet, the thread is still there.
    if (destroyEchoes.delete(threadId)) return { ok: false, kind: 'delete-failed', text: `Thread deletion failed: ${errMsg}`, parentChannelId }
  }

  // Clean up registry only after successful thread deletion
  if (info && sessionId) {
    registry.delete(sessionId)
    registry.deleteThread(threadId)
    registry.persist()
    void cleanLaunchFilesOf(info)
    emitSessionDeath(info, true)
  }
  const droppedHolds = thread?.holds?.length ? [...thread.holds] : undefined
  const lastSession = info?.tmuxName ?? thread?.sessionHistory.at(-1)?.tmuxName
  if (thread?.unstoppedPane) process.stderr.write(`daemon: destroy: thread ${threadId} still had unstoppedPane ${thread.unstoppedPane.tmuxName} on ${thread.unstoppedPane.host ?? 'local'}\n`)
  const withdrawnItems = withdrawThreadItems(threadId, nowMs())
  threadRegistry.delete(threadId)
  // What hangs on the thread goes with it, whether or not a session was in it: its PR watches and its bound conversations.
  unwatchThread(threadId)
  emit('thread:destroyed', { threadId, ...(parentChannelId && { parentChannelId }), ...(droppedHolds && { droppedHolds, lastSession }) })

  if (opts?.keepAnchor) {
    process.stderr.write(`daemon: destroy: kept the anchor message (hydra did not make this thread)\n`)
  } else if (parentChannelId && anchorMessageId) {
    try {
      await gateway.delete(parentChannelId, anchorMessageId)
      process.stderr.write(`daemon: destroy: deleted anchor message ${anchorMessageId} in ${parentChannelId}\n`)
    } catch (err) {
      process.stderr.write(`daemon: destroy: anchor deletion failed (thread already gone): ${err}\n`)
    }
  } else {
    process.stderr.write(`daemon: destroy: skipped anchor deletion (parentChannelId=${parentChannelId ?? 'unknown'}, anchorMessageId=${anchorMessageId ?? 'unknown'})\n`)
  }

  debouncedRefreshListDisplay()
  return { ok: true, withdrawnItems, lastSession, parentChannelId }
}

/**
 * Delete a thread by its id, whether or not a session ever lived in it or has ended: `hydra kill <name|thread id> --destroy`
 * and main's `kill_session {thread_id, destroy}`, when no session record answers. The one rule is hydra.toml's `[threads] allow_destroy`; off, it refuses and names the key.
 * Who may ask is the caller's to decide (the operator's shell, main). Then three guards, each a thing that must not be
 * deleted from under hydra: a channel or DM (main lives there, never in a thread), a specialist's home thread (hydra
 * refills it), and a thread a live session is in (`destroyThread`: kill it first). The deletion and the clearing of the
 * thread's records are `destroyThread`'s: the same steps `kill +d` runs.
 */
export async function destroyThreadById(threadId: string, by: string): Promise<DestroyOutcome> {
  if (currentHydraConfig().allowThreadDestroy !== true) {
    return { ok: false, kind: 'disabled', text: 'Destroying a thread by id is off. Set `[threads] allow_destroy = true` in hydra.toml to turn it on.' }
  }
  const refused = destroyRefusal(threadId)
  if (refused) return refused
  let isThread = false
  try { isThread = (await gateway.fetchChannel(threadId)).isThread } catch {}
  if (!isThread) return { ok: false, kind: 'not-a-thread', text: `${threadId} is not a thread hydra can see (a channel or DM is never destroyed here: main lives in those).` }
  const owner = listSpecialists().find(([, s]) => s.threadId === threadId)
  if (owner) return { ok: false, kind: 'specialist-thread', text: `${threadId} is specialist **${owner[0]}**'s home thread, which hydra refills.` }
  // The anchor message is deleted only where hydra posted it: in a thread it did not make, it may be a person's own message.
  return destroyThread(threadId, by, undefined, { keepAnchor: threadRegistry.get(threadId)?.hydraMade !== true })
}

/**
 * Why `callerSessionId` may not destroy the thread of a session that has ended, or undefined if it may.
 * The operator's shell and main (no id, or 'main') may. A session may if it owns the ended thread's lineage (ownsLineage: the spawner, or
 * its handoff successor), as it could while the child lived. Like the live destroy, only a thread hydra made for that lineage (madeFor): a
 * session spawned into an existing thread does not make it destroyable.
 * The one rule for `hydra kill --destroy` and the `kill_session` tool; `destroyThreadById` still gates on `[threads] allow_destroy`.
 */
export function endedDestroyRefusal(callerSessionId: string | undefined, threadId: string, name: string): string | undefined {
  if (!callerSessionId || callerSessionId === 'main') return undefined
  if (threadRegistry.madeFor(threadId) && ownsLineage(callerSessionId, threadId)) return undefined
  return `cannot destroy ${name} — its session has ended, and only the session that spawned it (or its handoff successor), the operator's shell or main may destroy its thread. Ask one of them to run \`hydra kill ${threadId} --destroy\`.`
}

/**
 * Kill a session, then destroy its thread: what the tool and the CLI mean by "destroy".
 * A refusal the thread already shows (not Discord, a protocol in flight) is returned
 * before the kill, so nothing happens. After the kill, a declined destroy leaves the
 * kill standing, as the chat's `kill +d` does.
 */
export async function killThenDestroy(info: SessionInfo, killReason: string, by: string): Promise<{ killed: boolean; out: DestroyOutcome; withdrawnItems: WithdrawnItem[] }> {
  const threadId = info.threadId
  const refused = destroyRefusal(threadId)
  if (refused) return { killed: false, out: refused, withdrawnItems: [] }
  const { withdrawnItems } = await killSession(info, killReason, { ended: 'killed & destroyed' })
  // A guest's kill, or a replaced record's, leaves the thread's items to the destroy.
  const out = await destroyThread(threadId, by)
  return { killed: true, out, withdrawnItems: out.ok ? [...withdrawnItems, ...out.withdrawnItems] : withdrawnItems }
}

/** What a caller reads when it asked to destroy and the thread stayed. */
export function destroyDeclinedText(name: string, r: { killed: boolean; out: DestroyOutcome }): string {
  if (r.out.ok) return ''
  // Another destroy of this thread is running and will delete it: this one has nothing to add, so it does not say the thread stays.
  if (r.out.kind === 'in-progress') return r.killed ? `killed ${name}; its thread is already being destroyed by another request.` : `${name} was NOT killed: its thread is already being destroyed by another request.`
  return r.killed
    ? `killed ${name}, but its thread was NOT deleted: ${r.out.text} The session is dead and no longer listed; the thread is still there, and the operator can delete it with \`destroy\` in that thread.`
    : `${name} was NOT killed and its thread was NOT deleted: ${r.out.text}`
}

/** Who a kill is by, for its reason (the on-kill hook tells a session's kill from the operator's by it) and for the destroy's log: the
 *  session that did it, named; or `operator`'s, when no session did (main, or the operator's shell). */
export const killedBy = (caller: SessionInfo | undefined, operator: { reason: string; by: string }): { reason: string; by: string } =>
  caller ? { reason: `session ended by ${caller.tmuxName}`, by: caller.tmuxName } : operator

/** Whether `callerId` is the session `info` itself: the one case where a review needs no spawner. */
export const isSelf = (callerId: string | undefined, info: SessionInfo): boolean => callerId === info.sessionId

/**
 * Why a session may not kill (or destroy) `info`, or undefined if it may. Applies to a
 * session acting on its own behalf: the `kill_session` and `review_session` tools, and
 * `hydra kill` run from inside a session. A session may not kill itself. Main and the operator's shell never come through here.
 *
 * Authority is the spawner's (isParentOf); a review may also be of oneself. A destroy also deletes a thread and its anchor
 * message, so it needs a thread hydra made for the spawn (not one spawned into, nor one
 * anchored on someone's message) that no other session answers in (the caller, its parent,
 * a sibling). Every refusal precedes any kill.
 */
export function callerRefusal(caller: SessionInfo | undefined, info: SessionInfo, verb: 'kill' | 'destroy' | 'review' | 'relaunch'): string | undefined {
  // A review is the one act a session may take on itself: it asks for a critic, nothing is killed or deleted.
  const reviewingSelf = verb === 'review' && isSelf(caller?.sessionId, info)
  if (!caller || !(reviewingSelf || isParentOf(caller, info))) return `cannot ${verb} ${info.tmuxName} — you can only ${verb} sessions you spawned${verb === 'review' ? ' or yourself' : ''}`
  // A protocol-managed participant (e.g. the review Critic) belongs to the protocol, not to whoever happened to spawn it.
  if (isProtocolParticipant(info.sessionId)) return `cannot ${verb} ${info.tmuxName} — it is a protocol participant`
  if (verb !== 'destroy') return undefined
  if (!threadRegistry.madeFor(info.threadId, info.sessionId)) {
    return `cannot destroy ${info.tmuxName} — its thread was not created for it by hydra (it was spawned into an existing thread or message, or predates this check); nothing was killed. Kill it without destroy; the operator can delete the thread.`
  }
  const sharer = [...registry.values()].find(s => s.sessionId !== info.sessionId && s.threadId === info.threadId)
  if (sharer) return `cannot destroy ${info.tmuxName} — its thread is also ${sharer.sessionId === caller.sessionId ? 'yours' : `${sharer.tmuxName}'s`}; nothing was killed. Kill it without destroy.`
  return undefined
}

export function staleIdRefusal(sessionId: string, resolved: ResolvedSessionId, caller: SessionInfo | undefined, verb: 'kill' | 'destroy'): string | undefined {
  const { occupant, endedThread, endedParentId } = resolved
  if (!endedThread) return undefined
  if (!occupant) return `session ${sessionId} has ended and no session is running in its thread ${endedThread}`
  if (verb === 'kill' && caller && endedParentId === caller.sessionId && isParentOf(caller, occupant)) return undefined
  return `session ${sessionId} ended; its thread now runs ${occupant.tmuxName} (id ${occupant.sessionId})`
}

/** A deleted thread cannot show what was withdrawn from it, so the channel above, when known, is told. */
export function nameWithdrawnAbove(parentChannelId: string | undefined, name: string, withdrawn: readonly WithdrawnItem[]): void {
  if (parentChannelId && withdrawn.length) void safeSend(parentChannelId, `**${name}**: ${formatWithdrawnItemsNote(withdrawn)}`)
}

/** A thread deleted in the chat app, with decisions off: withdraws its open items, drops any active holds on the thread (logging a destroyed lift) and kills its live session if any. */
function endSessionOfDeletedThread(threadId: string): void {
  const withdrawn = withdrawThreadItems(threadId, nowMs())
  unlinkRehomed(threadId)   // its record stays here, and must not answer for the thread it took over
  const thread = threadRegistry.get(threadId)
  const droppedHolds = thread?.holds?.length ? [...thread.holds] : undefined
  const sessionId = registry.getByThread(threadId)
  const info = sessionId ? registry.get(sessionId) : undefined
  const lastSession = info?.tmuxName ?? thread?.sessionHistory.at(-1)?.tmuxName
  nameWithdrawnAbove(thread?.parentChannelId ?? info?.anchorChannelId, lastSession ?? threadId, withdrawn)
  if (droppedHolds && thread) {
    delete thread.holds
    threadRegistry.persist()
    emit('thread:destroyed', { threadId, droppedHolds, ...(lastSession ? { lastSession } : {}) })
  }
  if (!info) return
  process.stderr.write(`daemon: thread ${threadId} deleted, killing session ${info.tmuxName}\n`)
  void killSession(info, 'thread deleted', { ended: 'killed & destroyed' })
}

/** A thread was deleted in the chat app. What hangs on it is let go as a `destroy` does, and first: its open decisions are withdrawn, with no
 *  edit or post to the deleted thread, and its held notices dropped. A session in it, live or dead (a crashed or idle one keeps its record
 *  mapped to the thread), is then ended by the one kill (its PR watches, worktrees, registry entries and launch files), told the thread is
 *  gone so it posts nothing there; and the thread's own watches and entry go as `destroy` clears them. */
export function onThreadDeleted(threadId: string): void {
  if (!decisionsEnabled()) return endSessionOfDeletedThread(threadId)
  if (destroyEchoes.delete(threadId)) return // the echo of a delete `destroyThread` made: it cleans up (once) as it goes
  if (cleaningUp.has(threadId)) return
  const sessionId = registry.getByThread(threadId)
  const info = sessionId ? registry.get(sessionId) : undefined
  const thread = threadRegistry.get(threadId)
  if (!info && !thread) return
  const droppedHolds = thread?.holds?.length ? [...thread.holds] : undefined
  const lastSession = info?.tmuxName ?? thread?.sessionHistory.at(-1)?.tmuxName
  // The parent channel is told what was withdrawn: the thread's own record of it, else its session's anchor channel.
  const parentChannelId = thread?.parentChannelId ?? info?.anchorChannelId
  const finish = (killed: readonly WithdrawnItem[] = []) => {
    if (thread?.unstoppedPane) process.stderr.write(`daemon: destroy: thread ${threadId} still had unstoppedPane ${thread.unstoppedPane.tmuxName} on ${thread.unstoppedPane.host ?? 'local'}\n`)
    nameWithdrawnAbove(parentChannelId, lastSession ?? threadId, [...killed, ...withdrawThreadItems(threadId, nowMs())])
    threadRegistry.delete(threadId)
    unwatchThread(threadId)
    cleaningUp.delete(threadId)
  }
  cleaningUp.add(threadId)
  emit('thread:destroyed', { threadId, ...(parentChannelId && { parentChannelId }), ...(droppedHolds ? { droppedHolds } : {}), ...(lastSession ? { lastSession } : {}) })
  if (!info) return finish()
  process.stderr.write(`daemon: thread ${threadId} deleted, ${occupancy(info) === 'dead' ? 'ending the dead session' : 'killing session'} ${info.tmuxName}\n`)
  void killSession(info, 'thread deleted', { ended: 'killed & destroyed', threadGone: true })
    .catch(err => { process.stderr.write(`daemon: ending ${info.tmuxName} for its deleted thread ${threadId} failed: ${err}\n`); return undefined })
    .then(killed => finish(killed?.withdrawnItems))
}
