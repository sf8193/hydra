// What the operator put off (Later), by ask, and the chats they muted: `web-quiet.json` in the web hydra's state folder, its one owner.
// A file that cannot be read hides nothing and mutes nothing.

import { readFileSync } from 'fs'
import { join } from 'path'
import { nowMs } from '../shared/clock.js'
import { quietAfter, type QuietChange } from '../shared/quiet.js'
import type { Quiet } from '../shared/web-api.js'
import { atomicWriteFileSync } from './atomic-write.js'
import { STATE_DIR } from './config.js'

const FILE = join(STATE_DIR, 'web-quiet.json')

/** Without what is past. `muted`: where a hydra from before kept its mutes; what that one put off was kept by words, and is let go. */
export function readQuiet(file = FILE, now = nowMs()): Quiet {
  const ahead = <T extends number | null>(was: Record<string, T> | undefined) => Object.fromEntries(Object.entries(was ?? {}).filter(([, until]) => until === null || until > now))
  try {
    const was = JSON.parse(readFileSync(file, 'utf8')) as Partial<Quiet> & { muted?: Quiet['mutedThreads'] }
    return { snoozedUntil: ahead(was.snoozedUntil), mutedThreads: ahead(was.mutedThreads ?? was.muted) }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') process.stderr.write(`daemon: web: ${file} cannot be read, so nothing is put off or muted: ${(err as Error).message}\n`)
    return { snoozedUntil: {}, mutedThreads: {} }
  }
}

export const changeQuiet = (change: QuietChange, file = FILE, now = nowMs()): void =>
  atomicWriteFileSync(file, JSON.stringify(quietAfter(readQuiet(file, now), change, now)), 0o600)

/** These asks have ended, so nothing holds them put off. A failed write is only logged: it must not undo what ended them. */
export function unsnooze(ended: (askId: string) => boolean, file = FILE): void {
  const askIds = Object.keys(readQuiet(file).snoozedUntil).filter(ended)
  try { if (askIds.length) changeQuiet({ kind: 'snooze', askIds, until: 0 }, file) } catch (err) {
    process.stderr.write(`daemon: web: ${file} not written, so ${askIds.join(', ')} stays put off: ${(err as Error).message}\n`)
  }
}
