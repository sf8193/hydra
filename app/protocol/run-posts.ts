// Web keeps nothing hydra posts, and a run's round posts, status and closing lines are in no agent's log. So the run owns them: they are in
// its file while it runs, and what its end leaves is in one small file a thread. On Discord and Slack none of this does anything.

import { mkdirSync, readFileSync } from 'fs'
import { join } from 'path'
import { atomicWriteFileSync } from '../../infra/atomic-write.js'
import { gateway, STATE_DIR, STATE_WRITABLE } from '../../infra/config.js'
import { safeSend } from '../../infra/util.js'
import type { ChatAuthor } from '../../shared/chat-entry.js'
import { nowDate, nowMs } from '../../shared/clock.js'
import { persistRun } from './persist.js'
import { getRunByThread, isTerminal, runs, type ProtocolRun } from './state.js'

/** `from` absent: hydra's own line. */
export type RunPost = { id: string; at: string; from?: ChatAuthor; text: string }
type Saved = { posts: RunPost[]; struck: { id: string; at: string }[] }

/** As long as a chat is kept. */
const KEPT_MS = 30 * 24 * 60 * 60_000
const fileOf = (thread: string) => join(STATE_DIR, 'web-run-posts', `${thread}.json`)

function load(thread: string): Saved {
  try { return JSON.parse(readFileSync(fileOf(thread), 'utf8')) as Saved } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') process.stderr.write(`daemon: the run posts of ${thread} can't be read: ${err}\n`)
    return { posts: [], struck: [] }
  }
}

function save(thread: string, { posts, struck }: Saved): void {
  if (!STATE_WRITABLE || !gateway.isThreadId(thread)) return
  const fresh = (e: { at: string }) => nowMs() - Date.parse(e.at) < KEPT_MS
  try {
    mkdirSync(join(STATE_DIR, 'web-run-posts'), { recursive: true })
    atomicWriteFileSync(fileOf(thread), JSON.stringify({ posts: posts.filter(fresh), struck: struck.filter(fresh) }))
  } catch (err) { process.stderr.write(`daemon: the run posts of ${thread} were not saved: ${err}\n`) }
}

/** Adds what the thread's file does not hold yet, so a second write of one run changes nothing. */
export function keepPosts(thread: string, posts: readonly RunPost[] = []): void {
  if (!posts.length) return
  const saved = load(thread)
  const had = new Set([...saved.posts, ...saved.struck].map(p => p.id))
  save(thread, { ...saved, posts: [...saved.posts, ...posts.filter(p => !had.has(p.id))] })
}

/** The message was deleted at the run's end: it stays gone, though an agent's log may still hold it. */
export function strikePost(thread: string, id: string): void {
  if (!gateway.page) return
  const saved = load(thread)
  save(thread, { posts: saved.posts.filter(p => p.id !== id), struck: [...saved.struck, { id, at: nowDate().toISOString() }] })
}

export function runPosts(thread: string): { posts: RunPost[]; struck: Set<string> } {
  const saved = load(thread)
  const had = new Set(saved.posts.map(p => p.id))
  const live = getRunByThread(thread)?.posts ?? []
  return { posts: [...saved.posts, ...live.filter(p => !had.has(p.id))], struck: new Set(saved.struck.map(s => s.id)) }
}

/** A post into a run's thread, which the run also keeps where the platform does not. */
export async function runSend(run: ProtocolRun, text: string, opts: { from?: ChatAuthor; files?: string[] } = {}): Promise<string[]> {
  const ids = await safeSend(run.threadId, text, { ...(opts.files && { files: opts.files }), ...(gateway.page && opts.from && { author: opts.from }) })
  if (!gateway.page || !ids[0]) return ids
  const post: RunPost = { id: ids[0], at: nowDate().toISOString(), ...(opts.from && { from: opts.from }), text }
  // A run that is over has no file of its own left to hold it.
  if (isTerminal(run) || runs.get(run.id) !== run) keepPosts(run.threadId, [post])
  else {
    (run.posts ??= []).push(post)
    persistRun(run)
  }
  return ids
}
