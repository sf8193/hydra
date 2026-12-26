// What makes a message from the page go once, and only to what it was written for. The page may hold one for hours, and send it again.

import { existsSync, readFileSync } from 'fs'
import { atomicWriteFileSync } from '../infra/atomic-write.js'
import type { BoardResponse, PostRequest } from '../shared/web-api.js'
import { runningIn, waiting } from '../web/tree.js'

/** How many sends are remembered: far more than a page can hold unsent. */
const REMEMBERED = 500

/** The id of each message sent, by chat and key, kept on disk so a restart does not send one again. */
export function sentOnce(file: string) {
  let done: Map<string, string> = new Map()
  try { if (existsSync(file)) done = new Map(JSON.parse(readFileSync(file, 'utf8'))) } catch (err) {
    process.stderr.write(`daemon: web: the record of sent messages can't be read, so one could repeat: ${err}\n`)
  }
  return {
    get: (key: string) => done.get(key),
    put(key: string, id: string) {
      done.set(key, id)
      if (done.size > REMEMBERED) done.delete(done.keys().next().value!)
      try { atomicWriteFileSync(file, JSON.stringify([...done]), 0o600) } catch (err) {
        process.stderr.write(`daemon: web: the record of sent messages can't be saved: ${err}\n`)
      }
    },
  }
}

/** What hydra knows beside the board. */
export type Lineage = {
  /** The agent's own conversation of a session: a resumed one keeps it, under a new session id. */
  conversationOf: (thread: string, session: string) => string | undefined
  /** Past the time a restart takes to bring sessions back. */
  settled: () => boolean
  /** The last session the chat had, running or not. */
  lastIn: (thread: string) => string | undefined
}

/** Why a message must no longer go, `later` when it can't be told yet, or nothing. `afterWent`: see PostRequest.after. */
export function overtaken(res: BoardResponse, thread: string, { session, asks }: Pick<PostRequest, 'session' | 'asks'>, { conversationOf, settled, lastIn }: Lineage, afterWent = false): { why: string } | 'later' | undefined {
  const { board, threads, crashed, starting } = res
  const running = runningIn(res, thread)
  const to = typeof session === 'object' ? session.crashed : session
  if (to) {
    const was = conversationOf(thread, to)
    const same = (id: string | undefined) => id !== undefined && (id === to || (was !== undefined && conversationOf(thread, id) === was))
    // Still down with nobody after it: this message is what brings it back. Not told from the board, which drops a crash once it is seen.
    const revives = typeof session === 'object' && !running.length && same(lastIn(thread))
    if (!revives && !running.some(same)) {
      // A resumed session names its conversation only once it connects.
      const coming = running.some(id => starting.includes(id) && conversationOf(thread, id) === undefined)
      return coming || (!running.length && !settled()) ? 'later' : { why: 'the session it was written to has ended' }
    }
  }
  if (!asks?.length || afterWent) return undefined
  const open = waiting(board, new Set(starting), new Set(crashed)).filter(w => threads[w.id] === thread).flatMap(w => w.asks)
  return asks.some(ask => open.includes(ask)) ? undefined : { why: 'the question it answers is no longer open' }
}
