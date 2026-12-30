// What the operator put off (Later) or muted, by chat: `web-quiet.json` in the web hydra's state folder, its one owner.
// A file that cannot be read hides nothing and mutes nothing.

import { readFileSync } from 'fs'
import { join } from 'path'
import { nowMs } from '../shared/clock.js'
import { quietAfter } from '../shared/quiet.js'
import type { Quiet, QuietRequest } from '../shared/web-api.js'
import { atomicWriteFileSync } from './atomic-write.js'
import { STATE_DIR } from './config.js'

const FILE = join(STATE_DIR, 'web-quiet.json')

/** Without what is past. */
export function readQuiet(file = FILE, now = nowMs()): Quiet {
  const quiet: Quiet = { later: {}, muted: {} }
  try {
    const was = JSON.parse(readFileSync(file, 'utf8')) as Partial<Quiet>
    for (const [thread, asks] of Object.entries(was.later ?? {})) {
      const kept = Object.entries(asks).filter(([, until]) => until > now)
      if (kept.length) quiet.later[thread] = Object.fromEntries(kept)
    }
    for (const [thread, sessions] of Object.entries(was.done ?? {})) if (Object.keys(sessions).length) (quiet.done ??= {})[thread] = sessions
    for (const [thread, until] of Object.entries(was.muted ?? {})) if (until === null || until > now) quiet.muted[thread] = until
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') process.stderr.write(`daemon: web: ${file} cannot be read, so nothing is put off or muted: ${(err as Error).message}\n`)
  }
  return quiet
}

const save = (quiet: Quiet, file: string) => atomicWriteFileSync(file, JSON.stringify(quiet), 0o600)

/** `ended`: chats whose put-off questions are dropped on the way. A mute stays: the chat may get its session back. */
export function changeQuiet(change: QuietRequest, ended: (thread: string) => boolean = () => false, file = FILE, now = nowMs()): void {
  const quiet = quietAfter(readQuiet(file, now), change, now)
  for (const thread of Object.keys(quiet.later)) if (ended(thread)) delete quiet.later[thread]
  for (const thread of Object.keys(quiet.done ?? {})) if (ended(thread)) delete quiet.done![thread]
  save(quiet, file)
}

/** The operator wrote or tapped there: what they put off is in front of them again. `forgetDone`: the chat-wide Done, which also forgets what was cleared one by one. */
export function answeredLater(thread: string, file = FILE, forgetDone = false): void {
  const quiet = readQuiet(file)
  const { [thread]: _put, ...later } = quiet.later
  const next = forgetDone ? quietAfter(quiet, { kind: 'done', thread }, nowMs()) : { ...quiet, later }
  // It runs between a send and the record of it, so a failed write is only logged.
  try { if (quiet.later[thread] || (forgetDone && quiet.done?.[thread])) save(next, file) } catch (err) {
    process.stderr.write(`daemon: web: ${file} not written, so ${thread} stays put off: ${(err as Error).message}\n`)
  }
}
