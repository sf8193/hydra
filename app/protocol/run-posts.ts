// Web keeps nothing hydra posts, and a run's round posts, status and closing lines are in no agent's log. So the run owns them: they are in
// its file while it runs, and what its end leaves is in one small file a thread. On Discord and Slack none of this does anything.

import { mkdirSync, readFileSync } from 'fs'
import { join } from 'path'
import { atomicWriteFileSync } from '../../infra/atomic-write.js'
import { gateway, STATE_DIR, STATE_WRITABLE } from '../../infra/config.js'
import { safeSend } from '../../infra/util.js'
import type { InboundMessage } from '../../gateways/gateway.js'
import type { RunPost } from '../../sessions/run-store.js'
import type { ChatAuthor } from '../../shared/chat-entry.js'
import { registerRunLineKeeper } from '../../sessions/protocol-registry.js'
import { nowDate, nowMs } from '../../shared/clock.js'
import { CHAT_KEPT_DAYS } from '../../shared/constants.js'
import { DAY_MS } from '../../shared/day-files.js'
import { persistRun } from './persist.js'
import { getRunByThread, isTerminal, runs, type ProtocolRun } from './state.js'

type Saved = { posts: RunPost[]; struck: { id: string; at: string }[] }

/** An older post goes at the thread's next write. */
const KEPT_MS = CHAT_KEPT_DAYS * DAY_MS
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

const posted = (id: string, text: string, from?: ChatAuthor): RunPost => ({ id, at: nowDate().toISOString(), ...(from && { from }), text })

/** Holds a post with the thread's live run, else in the thread's file. */
function keep(run: ProtocolRun | undefined, thread: string, post: RunPost): void {
  if (!run || isTerminal(run) || runs.get(run.id) !== run) return keepPosts(thread, [post])
  ;(run.posts ??= []).push(post)
  persistRun(run)
}

/**
 * A post into a run's thread. `tracked`: the run's own, which its end saves and strikes; `stays`: saved, not struck. The ids are on the
 * run before it is saved, so a restart right after still knows the post as the run's.
 */
export async function runSend(run: ProtocolRun, text: string, opts: { from?: ChatAuthor; files?: string[]; tracked?: boolean; stays?: boolean } = {}): Promise<string[]> {
  const ids = await safeSend(run.threadId, text, { ...(opts.files && { files: opts.files }), ...(gateway.page && opts.from && { author: opts.from }) })
  if (opts.tracked) run.messageIds.push(...ids)
  if (opts.stays) (run.stayInThread ??= []).push(...ids)
  if (gateway.page && ids[0]) {
    keep(run, run.threadId, posted(ids[0], text, opts.from))
    // The row wears the run's round, which only a read of the board shows.
    gateway.page.redraw()
  }
  return ids
}

/** A line about a run into a thread that has none running. */
export async function lineSend(thread: string, text: string): Promise<void> {
  const ids = await safeSend(thread, text).catch(() => [])
  if (gateway.page && ids[0]) keepPosts(thread, [posted(ids[0], text)])
}

/** A line posted beside a live run that is not its own, such as a guest's spawn line: kept, never struck. */
// To the thread's file only: saving the run here would, during a boot resume, write it before its guests are back.
registerRunLineKeeper((thread, id, text) => {
  if (gateway.page && getRunByThread(thread)) keepPosts(thread, [posted(id, text)])
})

/** The operator's words that hydra takes for a run, its commands among them, are in no agent's log. */
export function keepCommand(msg: InboundMessage): void {
  if (gateway.page) keepPosts(msg.channelId, [{ id: msg.id, at: msg.createdAt.toISOString(), from: { who: 'operator' }, text: msg.content }])
}
