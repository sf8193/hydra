// Which engine conversations each session has had. A /clear starts a new one and the session's record holds only one id, so the earlier
// ones would be lost to the chat.

import { readFileSync } from 'fs'
import { join } from 'path'
import { atomicWriteFileSync } from './atomic-write.js'
import { STATE_DIR } from './config.js'

const path = join(STATE_DIR, 'web-conversations.json')

/** Notes the ids `key`'s session is seen under and returns every one it has had, oldest first. */
export function conversationsOf(key: string, ...seen: (string | undefined)[]): string[] {
  let all: Record<string, string[]> = {}
  try { all = JSON.parse(readFileSync(path, 'utf8')) } catch {}
  const had = all[key] ?? []
  const fresh = [...new Set(seen)].filter((id): id is string => !!id && !had.includes(id))
  if (!fresh.length) return had
  // ponytail: never pruned, a few ids a session.
  atomicWriteFileSync(path, JSON.stringify({ ...all, [key]: [...had, ...fresh] }))
  return [...had, ...fresh]
}
