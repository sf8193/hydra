// What a web chat's history needs that no other record keeps: which engine conversations each session has had (a /clear starts a new one and
// the session's record holds only one id), and which sessions have replied in a chat that is not theirs.

import { readFileSync, renameSync } from 'fs'
import { join } from 'path'
import { atomicWriteFileSync } from './atomic-write.js'
import { STATE_DIR } from './config.js'
import type { ProviderId } from '../engines/engine-adapter.js'
import type { HostName } from '../shared/host-protocol.js'

const path = join(STATE_DIR, 'web-conversations.json')

/** A session that replied in a chat that is not its own: what its history takes to read, kept since the session may end. */
export type Visitor = { sessionId: string; tmuxName: string; engine: ProviderId; codexHomeName?: string; host?: HostName }
type Saved = { conversations?: Record<string, string[]>; visitors?: Record<string, Visitor[]> }

const log = (what: string): void => { process.stderr.write(`daemon: web chats: ${what}\n`) }

/** Held in memory once read, so a write that fails costs only what a restart would forget. */
let held: Saved | undefined
function load(): Saved {
  if (held) return held
  try { return held = JSON.parse(readFileSync(path, 'utf8')) as Saved } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      log(`${path} can't be read (${err}); kept aside as ${path}.damaged`)
      try { renameSync(path, `${path}.damaged`) } catch (e) { log(`could not move it: ${e}`) }
    }
    return held = {}
  }
}
function save(saved: Saved): void {
  held = saved
  try { atomicWriteFileSync(path, JSON.stringify(saved)) } catch (err) { log(`could not save ${path}: ${err}`) }
}

/** Notes the ids `key`'s session is seen under and returns every one it has had, oldest first. */
export function conversationsOf(key: string, ...seen: (string | undefined)[]): string[] {
  const saved = load()
  const had = saved.conversations?.[key] ?? []
  const fresh = [...new Set(seen)].filter((id): id is string => !!id && !had.includes(id))
  if (!fresh.length) return had
  // ponytail: never pruned, a few ids a session.
  save({ ...saved, conversations: { ...saved.conversations, [key]: [...had, ...fresh] } })
  return [...had, ...fresh]
}

export const visitorsOf = (thread: string): Visitor[] => load().visitors?.[thread] ?? []

export function noteVisitor(thread: string, visitor: Visitor): void {
  const had = visitorsOf(thread)
  if (had.some(v => v.sessionId === visitor.sessionId)) return
  const saved = load()
  save({ ...saved, visitors: { ...saved.visitors, [thread]: [...had, visitor] } })
}
