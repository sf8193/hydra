// What makes a message from the page go once, and only to what it was written for. The page may hold one for hours, and send it again.

import { existsSync, readFileSync } from 'fs'
import { atomicWriteFileSync } from '../infra/atomic-write.js'
import type { BoardResponse, PostRequest } from '../shared/web-api.js'
import { waiting } from '../web/tree.js'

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

/** Why a message must no longer go, or nothing. */
export function overtaken({ board, threads, own, crashed, starting }: BoardResponse, thread: string, { session, asks }: Pick<PostRequest, 'session' | 'asks'>): string | undefined {
  if (session && !(own.includes(session) && threads[session] === thread && !crashed.includes(session))) return 'the session it was written to has ended'
  if (!asks?.length) return undefined
  const open = waiting(board, new Set(starting), new Set(crashed)).filter(w => threads[w.id] === thread).flatMap(w => w.asks)
  return asks.some(ask => open.includes(ask)) ? undefined : 'the question it answers is no longer open'
}
