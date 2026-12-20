import { foldPeer, newerMessage, type Peer } from '../shared/rolling-notes.js'
import { rollingText, type Note } from '../infra/quiet-send.js'
import { rmSync } from 'fs'
import { join } from 'path'
import { gateway, STATE_DIR } from '../infra/config.js'
import { loadRolling, saveRolling, SAVED_TTL_MS, type SavedRolling } from '../infra/rolling-notes-store.js'
import { retrySend } from '../infra/util.js'
import { gatewayProfile } from '../shared/gateways/index.js'
import { noteTail, tailOf } from '../infra/thread-tail.js'
import { on } from '../infra/event-bus.js'
import { fromOperator } from '../sessions/access.js'

// A thread's rolling message (`[threads] session_notes = "rolling"`): one message the sends between sessions rewrite in place, a line per session.
// A new one starts only after the operator has written in the thread, so it sits beside what they read; until then the current one is edited.
// An edit is at most one per EDIT_GAP_MS per message; sends in between wait for the next one, so a burst is one edit, not a rate limit.
// A fold is queued and never awaited: the send that made it is delivered whether or not the platform answers.
// Each thread's stretch is saved to a file after every write and read back at the first use after a start, so a restart goes on with the same message.
// The message stays where the operator is looking: when anything has been posted below it, a write deletes it and posts the text again at the bottom.
// What the thread holds after a restart is unknown until a message in it is seen or sent, so the first write of a restored message moves it.

export const EDIT_GAP_MS = 5_000
const CLOSED_WAIT_MS = 10_000

type Rolling = {
  messageId?: string
  /** Read from the file: the thread's newest message is not known until one is seen or sent. */
  restored?: boolean
  /** The operator wrote after this message: its stretch is over, and no write moves it below what they wrote. */
  closed?: boolean
  /** Settles when a move in progress (the delete and the post again) is done. */
  moving?: Promise<void>
  peers: Peer[]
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
/** The newest operator message that ended a stretch, per thread: a repeat or an older one changes nothing, and a late one still ends it. Saved with the stretches. */
const closes = new Map<string, { id: string; at: number }>()
/** The move a closed stretch still has in progress: the next stretch of its thread starts behind it (for at most `closedWaitMs`), so a delete in flight never lands below the new message. */
const closedMoves = new Map<string, Promise<void>>()

/** `p`, or the end of `ms`: a stuck write does not hold up what comes after. */
const withinMs = (p: Promise<void>, ms: number): Promise<void> => new Promise<void>(resolve => {
  const timer = setTimeout(resolve, ms)
  ;(timer as { unref?: () => void }).unref?.()
  void p.then(() => { clearTimeout(timer); resolve() })
})
let loaded = false

/** What the notes touch outside this file; a test swaps them. */
export const noteDeps = {
  now: (): number => Date.now(),
  path: join(STATE_DIR, 'rolling-notes.json'),
  gapMs: EDIT_GAP_MS,
  /** How long a new stretch waits for the closed one's move in progress. */
  closedWaitMs: CLOSED_WAIT_MS,
  // One message holds a note (at most ROLLING_MAX_PEERS lines of a bounded length), so it is sent whole, as the one post of its kind that is not chunked.
  // A rolling note is posted silent (it is activity to glance at, not news); a line of its own pings as it always did.
  send: async (threadId: string, text: string, silent: boolean): Promise<string> => (await retrySend(() => gateway.send(threadId, text, { subtext: true, ...(silent && { silent }) }))).id,
  edit: async (threadId: string, messageId: string, text: string): Promise<unknown> => retrySend(() => gateway.edit(threadId, messageId, text, { subtext: true })),
  /** The newest message the thread is known to hold (infra/thread-tail.ts); none known reads as the note's own. */
  newest: (threadId: string): string | undefined => tailOf(threadId),
  /** Deletes a message the note moves away from. */
  remove: async (threadId: string, messageId: string): Promise<unknown> => retrySend(() => gateway.delete(threadId, messageId)),
  /** Whether an edit failed because the message can no longer be edited where it is (deleted, or its thread archived): the only failure answered with a new post. */
  lost: (err: unknown): boolean => gateway.messageLost?.(err) === true,
  time: (at: number): string | undefined => gatewayProfile(gateway.platform).relativeTime?.(new Date(at)),
  /** Whether a person who wrote in a thread is the operator. */
  isOperator: (authorId: string): boolean => fromOperator({ authorId }),
  log: (msg: string): void => { process.stderr.write(`daemon: ${msg}\n`) },
}

/** Tests: forgets every thread's note and its saved file, or with `keepFile` only memory, as a restart does. */
export function _resetRollingNotes(keepFile = false): void {
  for (const t of threads.values()) if (t.timer) clearTimeout(t.timer)
  threads.clear()
  closedMoves.clear()
  closes.clear()
  loaded = false
  if (!keepFile) rmSync(noteDeps.path, { force: true })
}

/** At the first use after a start: takes up what the file holds. */
function ensureLoaded(): void {
  if (loaded) return
  loaded = true
  const saved = loadRolling(noteDeps.path, noteDeps.now())
  for (const [threadId, c] of Object.entries(saved.closes)) closes.set(threadId, c)
  for (const [threadId, s] of Object.entries(saved.threads)) {
    threads.set(threadId, { messageId: s.messageId, restored: true, peers: s.peers, shownAt: 0, dirty: false, version: 0, chain: Promise.resolve() })
  }
}

/** Writes every thread's stretch; a file that cannot be written is logged, and the notes go on in memory. */
function persist(): void {
  const out: Record<string, SavedRolling> = {}
  for (const [threadId, t] of threads) if (t.messageId) out[threadId] = { messageId: t.messageId, peers: t.peers, at: t.peers.at(-1)?.at ?? noteDeps.now() }
  const kept = Object.fromEntries([...closes].filter(([, c]) => noteDeps.now() - c.at <= SAVED_TTL_MS))
  try { saveRolling(noteDeps.path, out, kept) } catch (err) { noteDeps.log(`rolling notes: could not save ${noteDeps.path}: ${err instanceof Error ? err.message : err}`) }
}

/** Resolves once every post and edit queued so far has run. For tests. */
export const _rollingSettled = async (): Promise<void> => { await Promise.all([...threads.values()].map(t => t.chain)) }

const run = <T>(t: Rolling, fn: () => Promise<T>): Promise<T> => {
  const p = t.chain.then(fn)
  t.chain = p.then(() => {}, () => {})
  return p
}

/**
 * Writes what the thread's message should now say. Where the message is no longer the newest in the thread it moves (unless the stretch is closed: the
 * operator has written, so a write still waiting, or queued, edits in place and the message stays above their post as the record): deleted and posted again
 * at the bottom (one write, however many sends it carries). Where it is, it is edited. A message that can no longer be edited where it is
 * (deleted, or its thread archived: a send reopens a live session's thread) is posted again. Any other failed delete or edit leaves the
 * message where it is, and a failed delete is followed by an edit in place; the peers stay unshown after a failed edit, so the next send tries
 * again, and no second copy is posted beside a message that still exists. A post that fails after the delete is tried once more; if that fails too, the
 * thread has no message and the next send posts one. A send folded in while this waited on the platform is not shown by
 * it: it stays dirty and the write queued behind this one shows it.
 */
async function show(threadId: string, t: Rolling): Promise<void> {
  let endMove = () => {}
  try { await write(threadId, t, resolve => { endMove = resolve }) } finally { endMove(); t.moving = undefined }
}

/** One write; `onMove` is handed the way to end the move it starts (a delete and a post again), if it starts one. */
async function write(threadId: string, t: Rolling, onMove: (end: () => void) => void): Promise<void> {
  const seen = t.version
  const text = rollingText(t.peers, noteDeps.time)
  const shown = () => { t.shownAt = noteDeps.now(); if (t.version === seen) t.dirty = false; persist() }
  let deleted = false
  if (t.messageId) {
    const newest = noteDeps.newest(threadId)
    const buried = !t.closed && (newest === undefined ? t.restored === true : newest !== t.messageId)
    if (buried) {
      t.moving = new Promise<void>(resolve => onMove(resolve))
      try { await noteDeps.remove(threadId, t.messageId); deleted = true } catch (err) {
        if (noteDeps.lost(err)) deleted = true   // already gone, or closed over: a new message is the only place it can show
        else noteDeps.log(`rolling note in ${threadId}: could not delete it to move it, editing in place: ${err instanceof Error ? err.message : err}`)
      }
    }
    if (deleted) t.messageId = undefined
    else {
      try { await noteDeps.edit(threadId, t.messageId, text); shown(); return } catch (err) {
        if (!noteDeps.lost(err)) throw err
        noteDeps.log(`rolling note in ${threadId}: its message is gone or closed, posting a new one`)
      }
    }
  }
  try { t.messageId = await noteDeps.send(threadId, text, true) } catch (err) {
    if (!deleted) throw err
    noteDeps.log(`rolling note in ${threadId}: could not post it again after deleting it, trying once more: ${err instanceof Error ? err.message : err}`)
    t.messageId = await noteDeps.send(threadId, text, true)
  }
  t.restored = false
  shown()
}

const failed = (threadId: string) => (err: unknown): void => noteDeps.log(`rolling note in ${threadId}: ${err instanceof Error ? err.message : err}`)

/** A line of its own (awaited, as it always was), or a send folded into the thread's rolling message (queued: it resolves at once). */
export async function postNote(threadId: string, note: Note): Promise<void> {
  if (note.where === 'line') { await noteDeps.send(threadId, note.line, false); return }
  ensureLoaded()
  const t = threads.get(threadId) ?? { peers: [], shownAt: 0, dirty: false, version: 0, chain: withinMs(closedMoves.get(threadId) ?? Promise.resolve(), noteDeps.closedWaitMs) }
  closedMoves.delete(threadId)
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

/** The operator wrote in this thread (the gateway heard them; the router does not say it again): what waits is shown now, and the next note starts a new message below what they wrote. */
export function noteOperatorPost(threadId: string): void {
  ensureLoaded()
  const t = threads.get(threadId)
  if (!t) return
  t.closed = true
  threads.delete(threadId)
  persist()
  if (t.dirty) void run(t, async () => { if (t.dirty) await show(threadId, t) }).catch(failed(threadId))   // a write ahead of this one may have shown it all
  if (t.moving) closedMoves.set(threadId, t.moving)
}

/** A session ended on purpose: its thread's saved stretch goes with it. */
export function forgetNote(threadId: string): void {
  ensureLoaded()
  const t = threads.get(threadId)
  if (!t) return
  if (t.timer) clearTimeout(t.timer)
  threads.delete(threadId)
  persist()
}

/** Boot: what the gateway sees in a thread keeps the newest message known, and a killed session's stretch is dropped. */
export function bindRollingNotes(): void {
  gateway.onMessageSeen?.((threadId, messageId, authorId) => {
    noteTail(threadId, messageId)
    // The operator's message closes the stretch as soon as the gateway hears it. It counts if it is newer than the last one that closed a stretch here, however late it arrives:
    // a repeat or an older replay changes nothing, and a message posted after theirs heard first does not stop it.
    if (!authorId || !noteDeps.isOperator(authorId)) return
    ensureLoaded()
    const last = closes.get(threadId)?.id
    if (last !== undefined && !newerMessage(messageId, last)) return
    closes.set(threadId, { id: messageId, at: noteDeps.now() })
    noteOperatorPost(threadId)
    persist()
  })
  on('session:death', ({ threadId, deliberate }) => { if (deliberate) forgetNote(threadId) }, 'rolling-notes: drop the saved stretch of a session killed on purpose')
}
