// Who a revived session is: the specialist it acts for and the name it takes. reviveThread asks this once, for every tier and
// every caller (a fill, resume, respawn, recover, boot recovery), so a specialist's session comes back as itself and one
// specialist's session is never revived into another's thread. Also whose conversation an empty thread still is (conversationInThread),
// read from the same history.
import { registry, threadRegistry } from '../sessions/registry.js'
import type { SessionConversation, SessionInfo } from '../sessions/registry.js'
import { conversationOf, conversationSessionName, isOwnSessionOf, isSpecialistName, specialistForThread } from '../sessions/specialists.js'
import { occupancy } from '../sessions/session-reachability.js'
import { occupied } from '../sessions/occupancy.js'
import { currentHydraConfig } from '../infra/hydra-config.js'
import { declaredSpecialist } from '../config/types.js'

/** Who a revived session is: the specialist it acts for, and its name: one it claims (`name`, refused if held), its own old name
 *  kept if still free (`reuseName`), or neither (a catalog name). `contested`: the session (`session`) is its own specialist's and
 *  the thread is now another's, so it is not revived (reviveThread refuses before anything starts). */
export type ReviveIdentity = { specialist?: string; name?: string; reuseName?: string; contested?: Contest }

/** One specialist's session meeting another specialist's thread. */
export type Contest = { session: string; own: string; thread: string }

/**
 * Why one specialist's session is not put in, or delivered to in, another specialist's thread: it would answer the other's
 * messages with its own access. `what` says what was not done; the rest names both specialists and the fix.
 */
export function contestedReason(c: Contest, what: string): string {
  return `${c.session} acts for specialist ${c.own}, and this thread is now specialist ${c.thread}'s, so ${what} (it would answer ${c.thread}'s messages with ${c.own}'s access). `
    + `To start ${c.thread} here, end ${c.session} if it runs, then send ${c.thread} a message or run \`hydra spawn --specialist ${c.thread}\`; `
    + `to keep ${c.session}, point ${c.thread} at another thread with \`hydra specialist set ${c.thread} --thread <thread>\``
}

/**
 * Who a revived session is, decided once for every tier and every caller. A fill names both, and is contested when the thread it
 * fills is another specialist's (a per-conversation fill into its last thread, since pointed elsewhere). Otherwise, in resolvePolicy's order:
 * the specialist its stored policy was born for (`bornFor`), else the conversation's for a per-conversation session (its record's
 * `conversation`, else, a record from before that was kept, its `<id>_<key>` name),
 * else the one whose thread this is. A session that is its own specialist's, in a thread another specialist now points at, is
 * contested: reviving it would put one specialist's session in the other's thread, where the other's messages reach it with the
 * wrong scope, so it is refused whichever tier would run. A session with no specialist of its own, revived in a specialist's
 * thread, becomes that specialist's occupant (its policy already was the thread's). A specialist's names are claimed, never
 * reused: its id while the thread is still the specialist's, a conversation's session name while this thread is still that
 * conversation's. A dead record in an old thread its specialist or conversation has since left is no longer it, and gets a
 * catalog name. A session in a thread no specialist points at keeps its old name when nothing else holds it.
 */
export function reviveIdentity(req: { name?: string; specialist?: string }, threadId: string, lastTmuxName: string, bornFor?: string, of?: SessionConversation): ReviveIdentity {
  const pointed = specialistForThread(threadId)
  if (req.name) {
    if (req.specialist !== undefined && pointed !== undefined && req.specialist !== pointed) {
      return { specialist: req.specialist, contested: { session: req.name, own: req.specialist, thread: pointed } }
    }
    return { name: req.name, ...(req.specialist !== undefined && { specialist: req.specialist }) }
  }
  const own = conversationOf({ tmuxName: lastTmuxName, ...(of && { conversation: of }) })
  const conversation = own?.specialist
  // A stored policy names the id the session was born under: read it as the specialist's id now (renamed_from followed).
  const born = bornFor === undefined ? undefined : declaredSpecialist(currentHydraConfig(), bornFor)?.id ?? bornFor
  const ownSpecialist = born ?? conversation
  if (req.specialist === undefined && ownSpecialist !== undefined && pointed !== undefined && ownSpecialist !== pointed) {
    return { specialist: ownSpecialist, contested: { session: lastTmuxName, own: ownSpecialist, thread: pointed } }
  }
  const specialist = req.specialist ?? ownSpecialist ?? pointed
  const reuse = conversation === undefined && !isSpecialistName(lastTmuxName) ? { reuseName: lastTmuxName } : {}
  if (specialist === undefined) return reuse
  const lastThread = own?.id !== undefined ? lastOwnSession({ specialist: own.specialist, id: own.id })?.threadId : lastThreadOf(lastTmuxName)
  if (conversation === specialist && (lastThread ?? threadId) === threadId) return { specialist, name: lastTmuxName }
  if (pointed === specialist) return { specialist, name: specialist }
  return { specialist, ...reuse }
}

/**
 * The session that last ran as `c`'s own, live or ended (a record, else a thread's history entry): its name and thread. One that
 * carries its conversation matches by it, whatever its name; one from before that was kept, by `<specialist>_<conversation>` under
 * the specialist's current id, as it was found before.
 */
export function lastOwnSession(c: SessionConversation): { name: string; threadId: string } | undefined {
  const legacy = conversationSessionName(c.specialist, c.id)
  const ours = (e: Pick<SessionInfo, 'tmuxName' | 'conversation'>) => e.conversation ? isOwnSessionOf(e, c.specialist, c.id) : e.tmuxName === legacy
  let last: { name: string; threadId: string; at: number } | undefined
  for (const i of registry.values()) if (ours(i) && (!last || i.createdAt > last.at)) last = { name: i.tmuxName, threadId: i.threadId, at: i.createdAt }
  for (const t of threadRegistry.threads.values()) for (const h of t.sessionHistory) {
    const at = h.endedAt ?? h.startedAt
    if (ours(h) && (!last || at > last.at)) last = { name: h.tmuxName, threadId: t.threadId, at }
  }
  return last && { name: last.name, threadId: last.threadId }
}

/**
 * The conversation whose own session the thread last held, while the thread is still where that conversation lives (no later own
 * session of it ran elsewhere) and that session was not killed by a person or an agent (`killed`, `killed & destroyed`). Every other
 * end (an idle end, a crash, a [done], a handoff, any of hydra's own kills, one nobody classified) leaves it the conversation's: the
 * next message there continues it. Read from the thread's latest history entry, which outlives the record a kill deletes. Undefined
 * for a thread no conversation's session held last, for one whose specialist is no longer declared per-conversation, and for an
 * entry from before a session's conversation was kept (its id cannot be read back from the name).
 */
export function conversationInThread(threadId: string): SessionConversation | undefined {
  const r = threadConversation(threadId)
  return 'c' in r ? r.c : undefined
}

/** Why a thread is not a conversation's: its session here was killed, another session's history is latest, the conversation went on
 *  in another thread, or (asked for a held conversation) its specialist no longer keeps one per conversation. */
export type NotInThread = 'killed' | 'taken' | 'moved' | 'not per-conversation'

/**
 * The one reading behind both the router's revival and the thread's notice when a held reply is dropped: the conversation whose own
 * session last held this thread, or why there is none. With `held`, the reason is the one that applies to that conversation.
 */
export function threadConversation(threadId: string, held?: SessionConversation): { c: SessionConversation } | { why: NotInThread } {
  const last = threadRegistry.get(threadId)?.sessionHistory.at(-1)
  if (last?.endedAs === 'killed' || last?.endedAs === 'killed & destroyed') return { why: 'killed' }
  if (held && !conversationOf({ conversation: held })) return { why: 'not per-conversation' }
  const own = conversationOf(last)
  if (own?.id === undefined || (held && own.id !== held.id)) return { why: 'taken' }
  const c = { specialist: own.specialist, id: own.id }
  return lastOwnSession(c)?.threadId === threadId ? { c } : { why: 'moved' }
}

/** The thread a session of this name lives in, or last lived in (its record is gone once it is killed or reaped). */
export function lastThreadOf(name: string): string | undefined {
  const rec = registry.findByName(name)
  if (rec) return rec.threadId
  let last: { threadId: string; at: number } | undefined
  for (const t of threadRegistry.threads.values()) {
    for (const h of t.sessionHistory) {
      const at = h.endedAt ?? h.startedAt
      if (h.tmuxName === name && (!last || at > last.at)) last = { threadId: t.threadId, at }
    }
  }
  return last?.threadId
}

/** A running session that holds `name` in another thread: a revive that claims the name is refused while it runs. */
export function heldElsewhere(name: string, threadId: string): SessionInfo | undefined {
  return [...registry.values()].find(i => i.tmuxName === name && i.threadId !== threadId && occupied(occupancy(i)))
}
