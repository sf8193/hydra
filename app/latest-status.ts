// `[threads] latest_status`: the closing words of a turn that posted nothing are shown where the operator reads the chat. Here hydra
// says what the one rule (shared/closing-turn.ts) is told about a session, and keeps the one status message of a platform that shows
// the words as a message.
// A page hydra draws itself shows them from the same rule (app/web-chat.ts).

import { bytesOf } from '../infra/usage.js'
import { readFileSync, rmSync } from 'fs'
import { join } from 'path'
import { gateway, STATE_DIR } from '../infra/config.js'
import { atomicWriteFileSync } from '../infra/atomic-write.js'
import { latestStatusEnabled } from '../infra/hydra-config.js'
import { registry, threadRegistry, type SessionInfo } from '../sessions/registry.js'
import { operatorAloneIn } from '../sessions/access.js'
import { confinedToWorkdir } from '../sessions/tool-surface.js'
import { resolveEngine, withOneReadPerEngine } from '../sessions/engine-instances.js'
import { safeSend } from '../infra/util.js'
import { owesChatReply } from './reply-guard.js'
import { wordsSentAt } from './words-sent.js'
import { defuseAt } from '../shared/text.js'
import { decideClosingStatus, mayShowClosing, type ClosingTurn } from '../shared/closing-turn.js'

/** Room for the header under the shortest message limit a gateway takes. */
const MAX_CHARS = 1500

type Posted = { ids: string[]; body: string }
// Each thread's status message, kept on disk: a restart goes on with the same one, and repeats no words.
// ponytail: never pruned, one small entry a thread that had a status.
const file = () => join(STATE_DIR, 'latest-status.json')
let posted: Map<string, Posted> | undefined
const kept = (): Map<string, Posted> => {
  if (posted) return posted
  try { posted = new Map(Object.entries(JSON.parse(readFileSync(file(), 'utf8')) as Record<string, Posted>)) } catch { posted = new Map() }
  return posted
}
const keep = (thread: string, status: Posted): void => {
  kept().set(thread, status)
  atomicWriteFileSync(file(), JSON.stringify(Object.fromEntries(kept())))
}
const chains = new Map<string, Promise<unknown>>()
/** The turn end and log size last read, by session: a log is read once for each. */
const seen = new Map<string, string>()

/** The turn whose words to show in `thread` for this session, or null. `read` (the engine's log) is asked only where they could show. */
export function shownClosing(thread: string, sessionId: string, visitor: true | undefined, read: () => ClosingTurn | null | undefined): ClosingTurn | null {
  const info = registry.get(sessionId)
  const meta = threadRegistry.get(thread)
  // An ended session is judged by what its thread kept of it; one the thread never had shows nothing.
  const record = info ?? meta?.sessionHistory.findLast(h => h.sessionId === sessionId)
  // A page hydra draws is opened by the operator alone, and draws no relay: its chat is the logs.
  const page = gateway.closingStatus === 'chat'
  const opts = {
    enabled: latestStatusEnabled(),
    operatorOnly: page || operatorAloneIn(meta),
    ownSession: !visitor && sessionId !== 'main' && !!record && (!info || info.sessionType === 'thread_owner') && !confinedToWorkdir(record),
    // For ever while a reply is owed: the guard relays those words.
    sentUntil: page ? 0 : owesChatReply(sessionId) ? Infinity : wordsSentAt(sessionId),
  }
  return mayShowClosing(opts) ? decideClosingStatus(read(), opts) : null
}

/** Queued, never awaited: a slow platform holds nothing up. */
function post(info: SessionInfo, turn: ClosingTurn): void {
  // The text was never written for a chat: a mention in it must not ping.
  const defused = defuseAt(turn.text.trim())
  const safe = gateway.defuseMentions?.(defused) ?? defused
  const body = `Latest from ${info.tmuxName}:\n${safe.length > MAX_CHARS ? `${safe.slice(0, MAX_CHARS)}…` : safe}`
  const show = async () => {
    const prev = kept().get(info.threadId)
    if (prev?.body === body) return
    const old = prev?.ids ?? []
    // A message that cannot be deleted is kept, and tried again at the next one.
    const remove = async (ids: string[]): Promise<string[]> => {
      const left: string[] = []
      for (const id of ids) await gateway.delete(info.threadId, id).catch(err => {
        if (gateway.messageLost?.(err) === 'gone') return
        left.push(id); process.stderr.write(`daemon: latest status: could not delete ${id}: ${err}\n`)
      })
      return left
    }
    const last = old.at(-1)
    if (gateway.closingStatus === 'edit' && last) {
      // Refused for any reason (deleted, too old to edit): posted anew below, and the old one deleted.
      const edited = await gateway.edit(info.threadId, last, body).then(() => true, err => {
        process.stderr.write(`daemon: latest status: could not edit ${last}: ${err}\n`)
        return false
      })
      if (edited) return keep(info.threadId, { ids: [...await remove(old.slice(0, -1)), last], body })
    }
    // Posted again, silently, so it is always the bottom message; the older one goes only once the new one is up.
    // Formatting can split it: every part is tracked.
    const ids = await safeSend(info.threadId, body, { silent: true, unfurl: false, author: 'in-log' })
    if (ids.length) keep(info.threadId, { ids: [...await remove(old), ...ids], body })
  }
  chains.set(info.threadId, (chains.get(info.threadId) ?? Promise.resolve()).then(show).catch(err => process.stderr.write(`daemon: latest status: ${err}\n`)))
}

/**
 * Posts the closing words of each thread's own session whose turn has ended. `since`: when this daemon started, so a restart posts no
 * turn a second time.
 */
export function pollClosingStatus(since: number): void {
  const how = gateway.closingStatus
  if ((how !== 'repost' && how !== 'edit') || !latestStatusEnabled()) return
  // An engine that can share one read of its state across the pass does: the pass only posts words. A check before acting on a session reads afresh (session-health).
  withOneReadPerEngine(() => {
    for (const info of registry.values()) {
      try {
        const engine = info.adapter ?? resolveEngine(info.engine)
        // A relaunched session is a new record on the old log: words said before it were the last record's to post.
        const from = Math.max(since, info.createdAt)
        const turn = shownClosing(info.threadId, info.sessionId, undefined, () => {
          const ended = engine.turnEndedAt(info)
          if (ended === undefined || ended < from) return null
          // The log can be written after the engine says the turn ended: a change in either is another look.
          const mark = `${ended}:${bytesOf(engine.logPath?.(info))}`
          if (seen.get(info.sessionId) === mark) return null
          seen.set(info.sessionId, mark)
          return engine.closingTurn({ ...info, claudeSessionId: engine.conversationNow?.(info) ?? info.claudeSessionId }, info.threadId)
        })
        if (turn && Date.parse(turn.at) >= from - from % (engine.closingTimePrecisionMs ?? 1)) post(info, turn)
      } catch (err) { process.stderr.write(`daemon: latest status: ${info.tmuxName}: ${err}\n`) }
    }
  })
}

/** Resolves once every queued post has run. For tests. */
export const _latestSettled = async (): Promise<void> => { await Promise.all(chains.values()) }

/** Clears in-memory latest-status tracking. For tests. */
export const _resetLatestStatusForTesting = (): void => { posted = undefined; chains.clear(); seen.clear(); rmSync(file(), { force: true }) }
/** As a restart leaves it: only what is on disk. */
export const _restartLatestStatusForTesting = (): void => { posted = undefined; chains.clear(); seen.clear() }
