/**
 * An operator's message in a specialist's own thread while no session is home there.
 *
 * The specialist hands something to the operator in its thread; the operator answers; the session has ended. The
 * answer is the specialist's, so it never goes to main. It waits here, the specialist is started by the rule
 * (ensureSpecialist: the one fill every delivery to a specialist uses, with its lock and its back-off), and the
 * message is delivered to the new session as an ordinary message in its thread.
 *
 * A specialist's own thread is either its declared one (specialistForThread) or, for a per-conversation specialist, a
 * conversation's thread its own session last held, unless a person or an agent killed it (conversationInThread). There the conversation's
 * session is started again the way any delivery to the conversation starts it (ensureConversation: its name, its last
 * thread, `max_sessions`), so the answer lands in the conversation it belongs to.
 *
 * Held means: written to `<state>/held-for-specialist.json` before anything is tried, and retried while the specialist
 * cannot start (booting, busy, backing off after failed starts). A daemon restart keeps what is held: the daemon
 * reads it back before its gateway starts (`loadHeld`) and starts each specialist again once it is up (`drainRestored`),
 * and the retry and the expiry run from the stored times. A message is removed only once it is delivered or said to be
 * undelivered: a start that can never succeed, or one that has not succeeded after MAX_HOLD_MS, is said in the thread
 * with what to do. A message that was delivered when the daemon went down, before its removal was written, is delivered
 * once more.
 *
 * What the operator ends ends: an explicit kill drops the messages waiting for its thread and says so once. For a specialist's
 * declared thread that is any `session:death` with `deliberate`; for a conversation's thread, only an end `threadConversation`
 * reads as `killed` (the reading the router revives by). A crash, a handoff, a refill, a respawn, a resumable idle end and a kill
 * hydra itself caused (`killed by hydra`) keep them.
 */
import { copyFileSync, existsSync, readFileSync, renameSync } from 'fs'
import { join } from 'path'
import type { InboundMessage } from '../gateways/gateway.js'
import type { SessionInfo } from '../sessions/registry.js'
import { gateway, STATE_DIR } from '../infra/config.js'
import { markOperatorWrote } from '../infra/home-status.js'
import { fromOperator } from '../sessions/access.js'
import { ensureSpecialist, SpecialistError } from './specialist-deliver.js'
import { ensureConversation } from './targets.js'
import { threadConversation, conversationInThread, lastOwnSession, type NotInThread } from './revive-identity.js'
import { specialistForThread } from '../sessions/specialists.js'
import { atomicWriteFileSync, safeSend } from '../infra/util.js'
import { on } from '../infra/event-bus.js'
import { nowMs } from '../shared/clock.js'

export const RETRY_MS = 30_000
export const MAX_HOLD_MS = 60 * 60_000

const file = () => join(STATE_DIR, 'held-for-specialist.json')

/**
 * Whom an operator's message in a thread with no session home is held for: a specialist, in its declared thread; or one conversation
 * (`conversationId`) of a per-conversation specialist, in the thread that conversation's own session last held. The router and every retry ask whoseThread.
 */
export type HeldFor = { specialist: string; conversationId?: string }
export function whoseThread(threadId: string): HeldFor | undefined {
  const specialist = specialistForThread(threadId)
  if (specialist) return { specialist }
  const c = conversationInThread(threadId)
  return c && { specialist: c.specialist, conversationId: c.id }
}

/** Test seams: the start, the clock and the timer. */
export const specialistThreadDeps = {
  ensure: async (name: string, initiator: string, conversationId?: string): Promise<SessionInfo> => {
    if (conversationId === undefined) return (await ensureSpecialist(name, initiator)).info
    const r = await ensureConversation(name, conversationId, initiator)
    if ('ok' in r) throw new SpecialistError(r.failure)
    return r.info
  },
  now: () => nowMs(),
  after: (ms: number, fn: () => void): void => { setTimeout(fn, ms).unref?.() },
  say: (threadId: string, text: string, replyTo?: string): Promise<unknown> => safeSend(threadId, text, replyTo ? { replyTo } : undefined),
}

type Held = { msg: InboundMessage; at: number }
/** `conversationId`: the conversation whose thread this is, absent for a specialist's declared thread. `waiting`: a retry is scheduled
 *  (one at a time); `lastError`: why the last start failed. Only `specialist`, `conversationId`, `items`, `told` and `lastError` are stored. */
type Hold = HeldFor & { items: Held[]; draining: boolean; waiting: boolean; told: boolean; lastError: string }

let holds = new Map<string, Hold>()
let deliver: ((msg: InboundMessage, info: SessionInfo) => Promise<void>) | undefined

/** The router says how a message lands in a started session (its ordinary thread path); restored messages land the same way. */
export function setHeldDelivery(fn: (msg: InboundMessage, info: SessionInfo) => Promise<void>): void { deliver = fn }

/** Whom an answer is being held for in this thread, while any is (a thread's messages keep their order). */
export function holdingFor(threadId: string): HeldFor | undefined {
  const h = holds.get(threadId)
  return h && { specialist: h.specialist, ...(h.conversationId !== undefined && { conversationId: h.conversationId }) }
}

/** How many messages wait in this thread for its specialist to start (tests read it). */
export function heldCount(threadId: string): number { return holds.get(threadId)?.items.length ?? 0 }

/** Test seam: forget everything held, in memory and on disk. */
export function _resetHeld(): void { holds = new Map(); persist() }

/** Test seam: the daemon went down. Memory is gone; the file stays. */
export function _forgetMemory(): void { holds = new Map() }

function persist(): void {
  try {
    const out: Record<string, HeldFor & { told: boolean; lastError: string; items: Held[] }> = {}
    for (const [threadId, h] of holds) if (h.items.length) out[threadId] = { specialist: h.specialist, ...(h.conversationId !== undefined && { conversationId: h.conversationId }), told: h.told, lastError: h.lastError, items: h.items }
    atomicWriteFileSync(file(), JSON.stringify(out, null, 2) + '\n')
  } catch (err) {
    process.stderr.write(`daemon: could not write the messages waiting for specialists (${file()}): ${err}\n`)
  }
}

/**
 * Boot, before the gateway starts: read what was held when the daemon last stopped into memory, so a message held once the
 * gateway is up joins it instead of writing over the file. drainRestored starts the specialists once the gateway is up (a start
 * and a post need it). What is already held in memory is kept.
 */
export function loadHeld(): number {
  if (!existsSync(file())) return 0
  let raw: Record<string, unknown>
  try {
    raw = JSON.parse(readFileSync(file(), 'utf8'))
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('not an object')
  } catch (err) {
    // Unreadable: set it aside before anything writes over it, and say so. Boot goes on.
    const aside = file() + '.corrupt'
    try { renameSync(file(), aside) } catch {}
    process.stderr.write(`daemon: the messages waiting for specialists could not be read (${err}); the file is kept as ${aside}, and those messages are not delivered\n`)
    return 0
  }
  let n = 0
  let bad = 0
  for (const [threadId, r] of Object.entries(raw)) {
    try {
      const e = r as { specialist: string; conversationId?: unknown; told: boolean; lastError: string; items: { msg: InboundMessage; at: number }[] }
      if (holds.has(threadId)) continue
      if (typeof e.specialist !== 'string' || !Array.isArray(e.items)) throw new Error('no specialist or items')
      const items = e.items.map(i => {
        const createdAt = new Date(i.msg.createdAt)
        if (typeof i.msg.id !== 'string' || typeof i.msg.channelId !== 'string' || typeof i.at !== 'number' || Number.isNaN(createdAt.getTime())) throw new Error('a message is malformed')
        return { at: i.at, msg: { ...i.msg, createdAt } }
      })
      if (!items.length) continue
      const hold: Hold = { specialist: e.specialist, ...(typeof e.conversationId === 'string' && { conversationId: e.conversationId }), items, draining: false, waiting: false, told: !!e.told, lastError: String(e.lastError ?? 'not started yet') }
      holds.set(threadId, hold)
      n += items.length
      process.stderr.write(`daemon: restored ${items.length} message(s) for specialist ${e.specialist} in thread ${threadId}\n`)
    } catch (err) {
      bad++
      process.stderr.write(`daemon: skipped a malformed entry for thread ${threadId} in the messages waiting for specialists: ${err}\n`)
    }
  }
  // The next write replaces the file: keep the original when any entry was skipped.
  if (bad) {
    const aside = file() + '.corrupt'
    try { copyFileSync(file(), aside); process.stderr.write(`daemon: the original file is kept as ${aside}\n`) } catch {}
  }
  return n
}

/** Boot, once the gateway is up: start each held thread's specialist that no new message has started already. */
export function drainRestored(): void {
  for (const [threadId, hold] of holds) if (!hold.draining && !hold.waiting) void drain(threadId, hold)
}

/** Test seam: both boot steps at once, for a test that starts no gateway. */
export function _restoreHeldForTesting(): number { const n = loadHeld(); drainRestored(); return n }

/**
 * Hold `msg` for `specialist` (the one whose thread `threadId` is; with `conversationId`, that conversation's own session), start it,
 * and deliver it to its session. Messages in one thread are delivered in the order they arrived. Returns at once; the start and the delivery follow.
 */
export function holdForSpecialist(threadId: string, specialist: string, msg: InboundMessage, conversationId?: string): void {
  const hold: Hold = holds.get(threadId) ?? { specialist, ...(conversationId !== undefined && { conversationId }), items: [], draining: false, waiting: false, told: false, lastError: 'not started yet' }
  holds.set(threadId, hold)
  hold.items.push({ msg, at: specialistThreadDeps.now() })
  persist()
  // While a retry is pending the message waits for it: one retry chain per thread, one start at a time.
  if (!hold.draining && !hold.waiting) void drain(threadId, hold)
}

/** `hold` is done with. One made since, for a message written after a kill, stays. */
function release(threadId: string, hold: Hold): void {
  if (holds.get(threadId) === hold) holds.delete(threadId)
  persist()
}

async function drain(threadId: string, hold: Hold): Promise<void> {
  hold.draining = true
  try {
    expire(threadId, hold)
    if (!hold.items.length) { release(threadId, hold); return }
    // The thread may belong to another specialist now, or to none (hydra.toml changed, or the conversation's session was killed, while the messages waited).
    const owner = whoseThread(threadId)
    if (!owner) {
      const dropped = hold.items.length
      hold.items = []
      release(threadId, hold)
      const them = dropped === 1 ? 'it' : 'them'
      await tell(threadId, hold, hold.conversationId !== undefined
        ? await notInThread(threadId, hold, hold.conversationId, dropped)
        : `⚠️ This thread is no longer ${hold.specialist}'s. ${count(dropped)} not delivered. Check \`hydra specialist list\`, then send ${them} to whoever answers here now.`)
      return
    }
    hold.specialist = owner.specialist
    if (owner.conversationId !== undefined) hold.conversationId = owner.conversationId; else delete hold.conversationId
    let info: SessionInfo
    try {
      info = await specialistThreadDeps.ensure(hold.specialist, `thread:${threadId}`, hold.conversationId)
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err)
      hold.lastError = forThread(reason, hold)
      process.stderr.write(`daemon: specialist ${hold.specialist}: could not start for a message in its thread ${threadId}: ${reason}\n`)
      // 3: refused outright (no channel to open a thread in, another session holds its name); 8: no such specialist. Waiting changes nothing.
      // A conversation at max_sessions (5) waits like any start that cannot run yet.
      if (err instanceof SpecialistError && (err.failure.kind === 'gone' || err.failure.kind === 'no-specialist')) {
        // Cleared before telling: a message that arrives meanwhile starts a hold of its own.
        const dropped = hold.items.length
        hold.items = []
        release(threadId, hold)
        await tell(threadId, hold, `⚠️ ${hold.lastError}. ${count(dropped)} not delivered. Check \`hydra specialist show ${hold.specialist}\`, then send ${dropped === 1 ? 'it' : 'them'} again.`)
        return
      }
      const first = !hold.told
      hold.told = true
      persist()
      if (first) {
        await tell(threadId, hold, `⏳ ${who(hold)} is not running and could not be started yet: ${hold.lastError}. Messages sent here wait for it. I retry every ${RETRY_MS / 1000}s for up to ${MAX_HOLD_MS / 60_000} minutes, then say so here.`)
      }
      hold.waiting = true
      specialistThreadDeps.after(RETRY_MS, () => {
        hold.waiting = false
        if (holds.get(threadId) === hold && !hold.draining) void drain(threadId, hold)
      })
      return
    }
    // Started. What arrives while this runs joins the loop, in order. An item leaves the file only once delivered.
    while (hold.items.length) {
      const item = hold.items[0]
      try {
        if (!deliver) throw new Error('no delivery is set')
        const deliveredAt = nowMs()
        await deliver(item.msg, info)
        if (fromOperator(item.msg)) markOperatorWrote(info, deliveredAt, item.msg.id)   // only the Home board: a held message changes neither the idle reaper nor the login fallback
      } catch (err) {
        process.stderr.write(`daemon: specialist ${hold.specialist}: could not deliver a waiting message to ${info.tmuxName}: ${err}\n`)
        await tell(threadId, hold, `⚠️ ${who(hold)} started, but your message could not be delivered to it: ${err instanceof Error ? err.message : err}. Send it again.`, item.msg.id)
      }
      hold.items.shift()
      persist()
    }
    release(threadId, hold)
  } finally {
    hold.draining = false
  }
}

/**
 * A kill of the session in this thread: the messages waiting for its specialist are dropped, once, and the thread is told. A
 * conversation's thread drops them only when the conversation stays ended (`threadConversation`'s `killed`: the one reading the router
 * revives by); a kill hydra itself caused leaves the conversation the thread's, so what waits is kept and the next start delivers it.
 */
function dropOnKill(threadId: string): void {
  const hold = holds.get(threadId)
  if (!hold) return
  if (hold.conversationId !== undefined) {
    const r = threadConversation(threadId, { specialist: hold.specialist, id: hold.conversationId })
    if (!('why' in r) || r.why !== 'killed') return
  }
  const dropped = hold.items.length
  hold.items = []
  holds.delete(threadId)   // an attempt already running finds nothing to deliver, and no retry is left
  persist()
  const again = dropped === 1 ? 'it' : 'them'
  if (dropped) void (async () => tell(threadId, hold, hold.conversationId !== undefined
    ? await notInThread(threadId, hold, hold.conversationId, dropped)
    : `⚠️ ${hold.specialist} was ended on purpose, so ${count(dropped)} not delivered. Send ${again} again to start it, or run \`hydra spawn --specialist ${hold.specialist}\`.`))()
}
export function bindSpecialistThreadDrop(): void {
  on('session:death', ({ threadId, deliberate }) => { if (deliberate) dropOnKill(threadId) }, 'specialist-thread: drop the messages waiting for a specialist, or a conversation, that the operator killed')
}

function expire(threadId: string, hold: Hold): void {
  const cutoff = specialistThreadDeps.now() - MAX_HOLD_MS
  const gone = hold.items.filter(i => i.at < cutoff)
  if (!gone.length) return
  hold.items = hold.items.filter(i => i.at >= cutoff)
  persist()
  void tell(threadId, hold, `⚠️ ${who(hold)} did not start within ${MAX_HOLD_MS / 60_000} minutes (last error: ${hold.lastError}). ${count(gone.length)} not delivered. Fix why it will not start (\`hydra specialist show ${hold.specialist}\`), then send ${gone.length === 1 ? 'it' : 'them'} again.`)
}

/** Who the thread is told about: the specialist, or its session for this conversation. */
const who = (h: HeldFor): string => h.conversationId !== undefined ? `${h.specialist}'s session for this conversation` : h.specialist

const count = (n: number): string => `${n} message${n === 1 ? ' was' : 's were'}`

/** The notice for messages held for a conversation whose thread this no longer is: the one reason that applies, and what to do. */
async function notInThread(threadId: string, hold: HeldFor, conversationId: string, dropped: number): Promise<string> {
  const r = threadConversation(threadId, { specialist: hold.specialist, id: conversationId })
  const why: NotInThread = 'why' in r ? r.why : 'taken'   // an owner found here is not this hold's: as taken
  const again = dropped === 1 ? 'it' : 'them'
  switch (why) {
    case 'killed': return `⚠️ ${who(hold)} was killed, so ${count(dropped)} not delivered. Type \`resume\` here to continue the conversation, then send ${again} again.`
    case 'taken': return `⚠️ Another session has this thread now, so ${count(dropped)} not delivered to ${who(hold)}. Send ${again} again to whoever answers here.`
    case 'moved': {
      const there = lastOwnSession({ specialist: hold.specialist, id: conversationId })?.threadId
      const where = there === undefined ? 'another thread' : gateway.threadMention?.(there) || await gateway.getThreadUrl(there) || 'another thread'
      return `⚠️ This conversation went on in ${where}, so ${count(dropped)} not delivered here. Send ${again} there.`
    }
    case 'not per-conversation': return `⚠️ ${hold.specialist} no longer keeps a session per conversation, so ${count(dropped)} not delivered. Check \`hydra specialist show ${hold.specialist}\`, then send ${again} again.`
  }
}

/** A start's refusal, worded for the thread: the session's name is not a specialist's, the conversation's id means nothing there, and
 *  a conversation is not replaced by killing its session. Kept as the hold's `lastError`, so every notice shows it so. */
function forThread(reason: string, hold: HeldFor): string {
  if (hold.conversationId === undefined) return reason
  return reason.replace(/^specialist "[^"]*": /, '').replace(/^specialist ("[^"]*") /, '$1 ').replace(/; kill it first to replace it$/, '').replaceAll(hold.conversationId, 'this conversation')
}
export function _forThreadForTesting(reason: string, hold: HeldFor): string {
  return forThread(reason, hold)
}

async function tell(threadId: string, hold: Hold, text: string, replyTo?: string): Promise<void> {
  try { await specialistThreadDeps.say(threadId, text, replyTo) } catch (err) {
    process.stderr.write(`daemon: specialist ${hold.specialist}: could not tell thread ${threadId}: ${err}\n`)
  }
}
