// What hydra posts into a web chat that no agent's log holds, one small file a thread: a run's posts (app/protocol/run-posts.ts) and the
// lines about a session's traffic with Slack and other sessions. Web stores no message of its own, so without this a reload loses them.
// The folder keeps the name it had when only runs used it, so what is on disk is still read.

import { mkdirSync, readFileSync } from 'fs'
import { join } from 'path'
import type { ChatAuthor } from '../shared/chat-entry.js'
import { nowDate, nowMs } from '../shared/clock.js'
import { CHAT_KEPT_DAYS } from '../shared/constants.js'
import { DAY_MS } from '../shared/day-files.js'
import { isWebThread } from '../shared/specialist-name.js'
import { atomicWriteFileSync } from './atomic-write.js'
import { STATE_DIR, STATE_WRITABLE } from './state-dir.js'

/** `line`: one of the gateway's own to change: an edit or a delete of its message does the same here. */
export type KeptPost = { id: string; at: string; from?: ChatAuthor; text: string; line?: true; /** When a line was last rewritten: its age counts from then, its place from `at`. */ changed?: string }
export type Kept = { posts: KeptPost[]; struck: { id: string; at: string }[] }

/** An older post goes at the thread's next write. */
const KEPT_MS = CHAT_KEPT_DAYS * DAY_MS
const dir = () => join(STATE_DIR, 'web-run-posts')
const fileOf = (thread: string) => join(dir(), `${thread}.json`)

export function loadKept(thread: string): Kept {
  if (!isWebThread(thread)) return { posts: [], struck: [] }
  try { return JSON.parse(readFileSync(fileOf(thread), 'utf8')) as Kept } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') process.stderr.write(`daemon: the kept posts of ${thread} can't be read: ${err}\n`)
    return { posts: [], struck: [] }
  }
}

function save(thread: string, { posts, struck }: Kept): void {
  if (!STATE_WRITABLE || !isWebThread(thread)) return
  const fresh = (e: { at: string; changed?: string }) => nowMs() - Date.parse(e.changed ?? e.at) < KEPT_MS
  try {
    mkdirSync(dir(), { recursive: true })
    atomicWriteFileSync(fileOf(thread), JSON.stringify({ posts: posts.filter(fresh), struck: struck.filter(fresh) }))
  } catch (err) { process.stderr.write(`daemon: the kept posts of ${thread} were not saved: ${err}\n`) }
}

/** Adds what the thread's file does not hold yet, so a second write of one post changes nothing. */
export function keepPosts(thread: string, posts: readonly KeptPost[] = []): void {
  if (!posts.length) return
  const saved = loadKept(thread)
  const had = new Set([...saved.posts, ...saved.struck].map(p => p.id))
  save(thread, { ...saved, posts: [...saved.posts, ...posts.filter(p => !had.has(p.id))] })
}

/** The message was deleted at a run's end: it stays gone, though an agent's log may still hold it. */
export function strike(thread: string, id: string): void {
  const saved = loadKept(thread)
  save(thread, { posts: saved.posts.filter(p => p.id !== id), struck: [...saved.struck, { id, at: nowDate().toISOString() }] })
}

/**
 * A line was edited (`text`) or deleted (none); any other message is left alone. `add`: it is a line whether or not it is held yet, as
 * a rolling note's message is that was posted before lines were kept, or whose copy has aged out.
 */
export function changeLine(thread: string, id: string, text?: string, add = false): void {
  const saved = loadKept(thread)
  const at = nowDate().toISOString()
  const held = saved.posts.some(p => p.id === id && p.line)
  if (!held && (text === undefined || !add || saved.posts.some(p => p.id === id))) return
  save(thread, { ...saved, posts: held
    ? saved.posts.flatMap(p => p.id !== id ? [p] : text === undefined ? [] : [{ ...p, text, changed: at }])
    : [...saved.posts, { id, at, text: text!, line: true }] })
}
