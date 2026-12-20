import { foldPeer, type Peer } from '../shared/rolling-notes.js'
import { rollingText, type Note } from '../infra/quiet-send.js'
import { gateway } from '../infra/config.js'
import { retrySend } from '../infra/util.js'
import { gatewayProfile } from '../shared/gateways/index.js'

// A thread's rolling message (`[threads] session_notes = "rolling"`): one message the sends between sessions rewrite in place, a line per session.
// A new one starts only after the operator has written in the thread, so it sits beside what they read; until then the current one is edited.
// An edit is at most one per EDIT_GAP_MS per message; sends in between wait for the next one, so a burst is one edit, not a rate limit.
// A fold is queued and never awaited: the send that made it is delivered whether or not the platform answers.

export const EDIT_GAP_MS = 5_000

type Rolling = {
  messageId?: string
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

/** What the notes touch outside this file; a test swaps them. */
export const noteDeps = {
  now: (): number => Date.now(),
  gapMs: EDIT_GAP_MS,
  // One message holds a note (at most ROLLING_MAX_PEERS lines of a bounded length), so it is sent whole, as the one post of its kind that is not chunked.
  send: async (threadId: string, text: string): Promise<string> => (await retrySend(() => gateway.send(threadId, text, { subtext: true }))).id,
  edit: async (threadId: string, messageId: string, text: string): Promise<unknown> => retrySend(() => gateway.edit(threadId, messageId, text, { subtext: true })),
  /** Whether an edit failed because the message can no longer be edited where it is (deleted, or its thread archived): the only failure answered with a new post. */
  lost: (err: unknown): boolean => gateway.messageLost?.(err) === true,
  time: (at: number): string | undefined => gatewayProfile(gateway.platform).relativeTime?.(new Date(at)),
  log: (msg: string): void => { process.stderr.write(`daemon: ${msg}\n`) },
}

export function _resetRollingNotes(): void {
  for (const t of threads.values()) if (t.timer) clearTimeout(t.timer)
  threads.clear()
}

/** Resolves once every post and edit queued so far has run. For tests. */
export const _rollingSettled = async (): Promise<void> => { await Promise.all([...threads.values()].map(t => t.chain)) }

const run = <T>(t: Rolling, fn: () => Promise<T>): Promise<T> => {
  const p = t.chain.then(fn)
  t.chain = p.then(() => {}, () => {})
  return p
}

/**
 * Writes what the thread's message should now say: an edit of it, or a new message when it has none or can no longer be edited where it is
 * (deleted, or its thread archived: a send reopens a live session's thread, so the notes stay in view). Any other failed edit leaves the
 * message as it is and the peers unshown, so the next send tries again; no second copy is posted beside a message that still exists.
 * A send folded in while this waited on the platform is not shown by it: it stays dirty and the write queued behind this one shows it.
 */
async function show(threadId: string, t: Rolling): Promise<void> {
  const seen = t.version
  const text = rollingText(t.peers, noteDeps.time)
  const shown = () => { t.shownAt = noteDeps.now(); if (t.version === seen) t.dirty = false }
  if (t.messageId) {
    try { await noteDeps.edit(threadId, t.messageId, text); shown(); return } catch (err) {
      if (!noteDeps.lost(err)) throw err
      noteDeps.log(`rolling note in ${threadId}: its message is gone or closed, posting a new one`)
    }
  }
  t.messageId = await noteDeps.send(threadId, text)
  shown()
}

const failed = (threadId: string) => (err: unknown): void => noteDeps.log(`rolling note in ${threadId}: ${err instanceof Error ? err.message : err}`)

/** A line of its own (awaited, as it always was), or a send folded into the thread's rolling message (queued: it resolves at once). */
export async function postNote(threadId: string, note: Note): Promise<void> {
  if (note.where === 'line') { await noteDeps.send(threadId, note.line); return }
  const t = threads.get(threadId) ?? { peers: [], shownAt: 0, dirty: false, version: 0, chain: Promise.resolve() }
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

/** The operator wrote in this thread: what waits is shown now, and the next note starts a new message below what they wrote. */
export function noteOperatorPost(threadId: string): void {
  const t = threads.get(threadId)
  if (!t) return
  threads.delete(threadId)
  if (t.dirty) void run(t, () => show(threadId, t)).catch(failed(threadId))
}
