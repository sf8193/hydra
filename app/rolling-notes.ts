import { foldPeer, ROLLING_MAX_THREADS, type Peer } from '../shared/rolling-notes.js'
import { rollingText, type Note } from '../infra/quiet-send.js'
import { rmSync } from 'fs'
import { join } from 'path'
import { gateway, STATE_DIR } from '../infra/config.js'
import { loadRolling, saveRolling, type SavedRolling } from '../infra/rolling-notes-store.js'
import { retrySend } from '../infra/util.js'
import { randomUUID } from 'crypto'
import type { MessageLoss } from '../gateways/gateway.js'
import { gatewayProfile } from '../shared/gateways/index.js'
import { newerMessage } from '../shared/rolling-notes.js'
import { fromOperator } from '../sessions/access.js'
import { on } from '../infra/event-bus.js'
import { nowMs } from '../shared/clock.js'

// A thread's rolling message (`[threads] session_notes = "rolling"`): the one message the thread has for the sends between sessions, a line per session.
// There is one per thread, ever. Messages posted below it (replies, other sessions' posts) leave it where it is, edited in place; only the operator writing moves it:
// A line is dropped after a day without a note (shared/rolling-notes.ts), so the message stays current.
// An edit is at most one per EDIT_GAP_MS per message; sends in between wait for the next one, so a burst is one write, not a rate limit.
// A fold is queued and never awaited: the send that made it is delivered whether or not the platform answers.
// Each thread's message and lines are saved to a file after every write and read back at the first use after a start, so a restart goes on with the same message.
// the first write after an operator post deletes it and posts the text again at the bottom, just under what they wrote; every later write edits that one.
// The newest operator message seen in each thread is kept and saved with the message, so a restart does not forget that they wrote (the Discord gateway fetches what a gap lost).

export const EDIT_GAP_MS = 5_000

type Rolling = {
  messageId?: string
  /** The newest message the operator wrote in the thread (it only moves forward). The message is moved when this is newer than it. */
  operatorAt?: string
  peers: Peer[]
  /** Older messages of the thread that could not be deleted when they were replaced; each write tries them again. */
  leftover: string[]
  shownAt: number
  /** The peers hold something the message does not yet show. */
  dirty: boolean
  /** Counts every fold: a write clears `dirty` only if no fold landed while it waited on the platform. */
  version: number
  timer?: ReturnType<typeof setTimeout>
  /** Posts and edits of one message run one after another. */
  chain: Promise<void>
}

const threads = new Map<string, Rolling>()
let loaded = false

/** What the notes touch outside this file; a test swaps them. */
export const noteDeps = {
  now: (): number => nowMs(),
  path: join(STATE_DIR, 'rolling-notes.json'),
  gapMs: EDIT_GAP_MS,
  // One message holds a note (at most ROLLING_MAX_PEERS lines of a bounded length), so it is sent whole, as the one post of its kind that is not chunked.
  // A rolling note is posted silent (it is activity to glance at, not news); a line of its own pings as it always did.
  // The nonce is made once and sent with every try, so a try whose answer was lost does not leave a second copy (Discord; the Slack gateway has no such key).
  send: async (threadId: string, text: string, silent: boolean): Promise<string> => {
    const nonce = randomUUID().slice(0, 25)
    return (await retrySend(() => gateway.send(threadId, text, { subtext: true, nonce, ...(silent && { silent }), ...(gateway.page && { keep: true }) }))).id
  },
  edit: async (threadId: string, messageId: string, text: string): Promise<unknown> => retrySend(() => gateway.edit(threadId, messageId, text, { subtext: true, ...(gateway.page && { keep: true }) })),
  /** Whether a person who wrote in a thread is the operator. */
  isOperator: (authorId: string): boolean => fromOperator({ authorId }),
  /** Deletes a message the note moves away from. */
  remove: async (threadId: string, messageId: string): Promise<unknown> => retrySend(() => gateway.delete(threadId, messageId)),
  /** Whether an edit or delete failed because the message can no longer be touched where it is: `gone` (deleted) or `closed` (its thread is archived). The only failures answered with a new post. */
  lost: (err: unknown): MessageLoss | undefined => gateway.messageLost?.(err),
  time: (at: number): string | undefined => gatewayProfile(gateway.platform).clockTime?.(new Date(at)),
  log: (msg: string): void => { process.stderr.write(`daemon: ${msg}\n`) },
}

/** Tests: forgets every thread's note and its saved file, or with `keepFile` only memory, as a restart does. */
export function _resetRollingNotes(keepFile = false): void {
  for (const t of threads.values()) if (t.timer) clearTimeout(t.timer)
  threads.clear()
  loaded = false
  if (!keepFile) rmSync(noteDeps.path, { force: true })
}

/** At the first use after a start: takes up what the file holds. */
function ensureLoaded(): void {
  if (loaded) return
  loaded = true
  for (const [threadId, s] of Object.entries(loadRolling(noteDeps.path))) {
    threads.set(threadId, { messageId: s.messageId, ...(s.operatorAt && { operatorAt: s.operatorAt }), peers: s.peers, leftover: s.leftover ?? [], shownAt: 0, dirty: false, version: 0, chain: Promise.resolve() })
  }
}

/** Writes every thread's message and lines; a file that cannot be written is logged, and the notes go on in memory. */
function persist(): void {
  const all: [string, SavedRolling][] = []
  for (const [threadId, t] of threads) if (t.messageId) all.push([threadId, { messageId: t.messageId, peers: t.peers, at: t.peers.at(-1)?.at ?? noteDeps.now(), ...(t.operatorAt && { operatorAt: t.operatorAt }), ...(t.leftover.length > 0 && { leftover: t.leftover }) }])
  const out: Record<string, SavedRolling> = Object.fromEntries(all.sort((a, b) => b[1].at - a[1].at).slice(0, ROLLING_MAX_THREADS))
  try { saveRolling(noteDeps.path, out) } catch (err) { noteDeps.log(`rolling notes: could not save ${noteDeps.path}: ${err instanceof Error ? err.message : err}`) }
}

/** Resolves once every post and edit queued so far has run. For tests. */
export const _rollingSettled = async (): Promise<void> => { await Promise.all([...threads.values()].map(t => t.chain)) }

const run = <T>(t: Rolling, fn: () => Promise<T>): Promise<T> => {
  const p = t.chain.then(fn)
  t.chain = p.then(() => {}, () => {})
  return p
}

/** Deletes a message that must go, twice if the first try fails; whether it is gone now (deleted, or already so). */
async function dropped(threadId: string, id: string): Promise<boolean> {
  let last: unknown
  for (let i = 0; i < 2; i++) {
    try { await noteDeps.remove(threadId, id); return true } catch (err) { if (noteDeps.lost(err) === 'gone') return true; last = err }
  }
  noteDeps.log(`rolling note in ${threadId}: could not delete an older message, trying again at the next write: ${last instanceof Error ? last.message : last}`)
  return false
}

/**
 * Writes what the thread's message should now say. Where the operator has written below the message it moves: deleted and posted again
 * at the bottom (one write, however many sends it carries). Otherwise it is edited, whatever else was posted below it. A message that is gone (deleted) is posted again. A
 * message in an archived thread can be neither edited nor deleted, but it still exists: the new one is posted first (a post reopens the thread)
 * and the old one deleted after, so the thread never holds two. Any other failed delete or edit leaves the message where it is, and a failed
 * delete is followed by an edit in place; the peers stay unshown after a failed edit, so the next send tries again, and no second copy is
 * posted beside a message that still exists. An old message that cannot be deleted after the new one is up is kept in `leftover`, and each write tries it again. A post that fails after the delete is tried once more; if that fails too, the thread has no
 * message and the next send posts one. A send folded in while this waited on the platform is not shown by it: it stays dirty and the write
 * queued behind this one shows it.
 */
async function show(threadId: string, t: Rolling): Promise<void> {
  const seen = t.version
  const text = rollingText(t.peers, noteDeps.time)
  const shown = () => { t.shownAt = noteDeps.now(); if (t.version === seen) t.dirty = false; persist() }
  for (const id of t.leftover.splice(0)) if (!await dropped(threadId, id)) t.leftover.push(id)
  let removed = false          // the old message no longer exists
  let closed = false           // it exists in an archived thread: it goes once the new one is up
  if (t.messageId) {
    const buried = t.operatorAt !== undefined && newerMessage(t.operatorAt, t.messageId)
    if (buried) {
      try { await noteDeps.remove(threadId, t.messageId); removed = true } catch (err) {
        const loss = noteDeps.lost(err)
        if (loss === 'gone') removed = true
        else if (loss === 'closed') closed = true
        else noteDeps.log(`rolling note in ${threadId}: could not delete it to move it, editing in place: ${err instanceof Error ? err.message : err}`)
      }
    }
    if (!removed && !closed) {
      try { await noteDeps.edit(threadId, t.messageId, text); shown(); return } catch (err) {
        const loss = noteDeps.lost(err)
        if (!loss) throw err
        removed = loss === 'gone'
        closed = loss === 'closed'
        noteDeps.log(`rolling note in ${threadId}: its message is ${loss}, posting a new one`)
      }
    }
  }
  const old = closed ? t.messageId : undefined
  if (removed) t.messageId = undefined
  try { t.messageId = await noteDeps.send(threadId, text, true) } catch (err) {
    if (!removed) throw err
    noteDeps.log(`rolling note in ${threadId}: could not post it again after deleting it, trying once more: ${err instanceof Error ? err.message : err}`)
    t.messageId = await noteDeps.send(threadId, text, true)
  }
  if (old && !await dropped(threadId, old)) t.leftover.push(old)
  shown()
}

const failed = (threadId: string) => (err: unknown): void => noteDeps.log(`rolling note in ${threadId}: ${err instanceof Error ? err.message : err}`)

/** A line of its own (awaited, as it always was), or a send folded into the thread's rolling message (queued: it resolves at once). */
export async function postNote(threadId: string, note: Note): Promise<void> {
  if (note.where === 'line') { await noteDeps.send(threadId, note.line, false); return }
  ensureLoaded()
  const t = threads.get(threadId) ?? { peers: [], leftover: [], shownAt: 0, dirty: false, version: 0, chain: Promise.resolve() }
  threads.set(threadId, t)
  t.peers = foldPeer(t.peers, note.entry)
  t.dirty = true
  t.version++
  void run(t, async () => {
    if (!t.dirty) return
    const wait = t.messageId ? t.shownAt + noteDeps.gapMs - noteDeps.now() : 0
    if (wait <= 0) return show(threadId, t)
    t.timer ??= setTimeout(() => {
      t.timer = undefined
      void run(t, async () => { if (t.dirty) await show(threadId, t) }).catch(failed(threadId))
    }, wait)
    ;(t.timer as { unref?: () => void }).unref?.()
  }).catch(failed(threadId))
}

/** The thread is gone: its message and lines go with it. A session killed on purpose does not forget them: its thread, and the one message in it, stay, and a respawn or resume goes on with them. */
export function forgetNote(threadId: string): void {
  ensureLoaded()
  const t = threads.get(threadId)
  if (!t) return
  if (t.timer) clearTimeout(t.timer)
  threads.delete(threadId)
  persist()
}

/** The operator wrote `messageId` in the thread: its message moves at the next write. Idempotent: a repeat changes nothing, and an older one never overwrites a newer (one from before the message does not make it buried). */
export function noteOperatorPost(threadId: string, messageId: string): void {
  ensureLoaded()
  const t = threads.get(threadId)
  if (!t?.messageId) return
  if (t.operatorAt === undefined || newerMessage(messageId, t.operatorAt)) { t.operatorAt = messageId; persist() }
}

/** Boot: the operator's posts the gateway hears mark their thread's message for a move, and a deleted thread's message is dropped. */
export function bindRollingNotes(): void {
  gateway.onMessageSeen?.((threadId, messageId, authorId) => { if (authorId && noteDeps.isOperator(authorId)) noteOperatorPost(threadId, messageId) })
  on('thread:destroyed', ({ threadId }) => forgetNote(threadId), 'rolling-notes: drop the saved message of a deleted thread')
}
