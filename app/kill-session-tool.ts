// `kill_session`: a session ends another by id or by thread (main: any; a session: what it spawned), and may delete its thread too.
// Split out of bridge-dispatch.ts, which is at its size cap (#893): the tool's whole policy is here, the dispatch only calls it.
import { callerRefusal, endedDestroyRefusal, destroyDeclinedText, destroyThreadById, killedBy, killThenDestroy, staleIdRefusal } from './destroy.js'
import { killSession } from './session-lifecycle.js'
import { registry, threadRegistry } from '../sessions/registry.js'
import { resolveSessionId } from '../sessions/session-reachability.js'
import { destroyEndedWithDecisions, killWithDecisions } from './decisions.js'
import { activeHoldsKillNote } from './holds.js'
import { formatWithdrawnItemsNote, type WithdrawnItem } from '../shared/items.js'
import type { ToolArgsMap } from '../shared/tool-args.js'

/** Main's kill: not a session's, so it has no session's name. */
const MAIN_KILL = { reason: 'session ended', by: 'main' }

/** `text` with what the end withdrew said after it. */
const withItems = (text: string, withdrawn: readonly WithdrawnItem[]): string => withdrawn.length ? `${text.replace(/\.$/, '')}. ${formatWithdrawnItemsNote(withdrawn)}` : text

export async function killSessionTool(callerSessionId: string | undefined, args: ToolArgsMap['kill_session']): Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean }> {
  const { session_id: sessionId, thread_id: threadId } = args
  const byId = sessionId ? resolveSessionId(sessionId) : undefined
  const caller = callerSessionId ? registry.get(callerSessionId) : undefined
  const destroy = args.destroy === true
  // Who an ended thread's destroy is logged by. A caller that is a session but no longer in the registry is still a session's, never main's.
  // (Every other path refuses such a caller before it kills: callerRefusal.)
  const destroyedBy = caller ? killedBy(caller, MAIN_KILL).by : callerSessionId && callerSessionId !== 'main' ? 'agent' : MAIN_KILL.by
  const staleRefusal = sessionId && byId ? staleIdRefusal(sessionId, byId, caller, destroy ? 'destroy' : 'kill') : undefined
  if (staleRefusal) throw new Error(staleRefusal)
  const targetId = byId ? byId.occupant?.sessionId : threadId ? registry.getByThread(threadId) : undefined

  if (!targetId || !registry.has(targetId)) {
    // A thread id with no live session in it, and destroy: with no session left, a destroy by thread id (`[threads] allow_destroy`).
    // Main, or the session that spawned the ended one (endedDestroyRefusal): the ended session's history names its spawner's thread.
    if (!sessionId && threadId && destroy) {
      const refusal = endedDestroyRefusal(callerSessionId, threadId, threadRegistry.get(threadId)?.sessionHistory.at(-1)?.tmuxName ?? threadId)
      if (refusal) throw new Error(refusal)
      const ended = await destroyEndedWithDecisions(threadId, threadRegistry.get(threadId)?.sessionHistory.at(-1)?.tmuxName ?? threadId, true, args.drop_decisions === true,
        () => destroyThreadById(threadId, destroyedBy))
      if ('refusal' in ended) throw new Error(ended.refusal)
      if (!ended.result.ok) return { content: [{ type: 'text', text: ended.result.text }], isError: true }
      return { content: [{ type: 'text', text: withItems(ended.reply(`deleted thread ${threadId}`), ended.result.withdrawnItems) }] }
    }
    throw new Error('session not found')
  }

  const info = registry.get(targetId)!
  const killedText = `killed session ${targetId}${byId?.endedThread ? `, which had replaced ended session ${sessionId} in its thread` : ''}`

  // Non-main sessions can only kill (and destroy) sessions they spawned
  if (callerSessionId && callerSessionId !== 'main') {
    const refusal = callerRefusal(caller, info, destroy ? 'destroy' : 'kill')
    if (refusal) throw new Error(refusal)
  }
  // Distinct from a human's 'session ended' so the on-kill hook can tell them apart
  const { reason, by } = killedBy(caller, MAIN_KILL)
  const kill = await killWithDecisions(info, destroy, args.drop_decisions === true, async () => destroy ? killThenDestroy(info, reason, by) : { ...await killSession(info, reason, { ended: 'killed' }), out: undefined })
  if ('refusal' in kill) throw new Error(kill.refusal)
  const res = kill.result.out ? kill.result : undefined
  const said = (text: string) => withItems(kill.reply(text), kill.result.withdrawnItems)
  const holdNote = !res || (res && !res.out.ok && res.killed) ? activeHoldsKillNote(info.threadId) : undefined
  const withHolds = (text: string) => holdNote ? `${text} (${holdNote})` : text
  if (!res) return { content: [{ type: 'text', text: withHolds(said(killedText)) }] }
  if (!res.out.ok) return { content: [{ type: 'text', text: withHolds(said(destroyDeclinedText(info.tmuxName, res))) }], ...(res.killed ? {} : { isError: true }) }
  return { content: [{ type: 'text', text: said(`killed session ${targetId} and deleted its thread ${info.threadId}`) }] }
}
