// `web-reader.json` in the web hydra's state folder, the one owner of what the operator has read, opened and not sent (shared/web-reader.ts).
// A file that cannot be understood is moved aside and read as empty; one that cannot be opened is left alone, and nothing is written over it.

import { readFileSync, renameSync } from 'fs'
import { join } from 'path'
import { nowMs } from '../shared/clock.js'
import type { Reader } from '../shared/web-reader.js'
import { atomicWriteFileSync } from './atomic-write.js'
import { STATE_DIR } from './config.js'

export const READER_FILE = join(STATE_DIR, 'web-reader.json')
export const READER_MAX_BYTES = 1024 * 1024

const isMap = (v: unknown): v is Record<string, Record<string, unknown>> => !!v && typeof v === 'object' && !Array.isArray(v) && Object.values(v).every(e => !!e && typeof e === 'object')

export function readReader(file = READER_FILE): Reader {
  let text: string
  try { text = readFileSync(file, 'utf8') } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { seen: {}, drafts: {} }
    throw err
  }
  try {
    const was = JSON.parse(text) as Reader
    if (isMap(was.seen) && isMap(was.drafts) && Object.values(was.drafts).every(d => typeof d.text === 'string' && typeof d.rev === 'number' && Array.isArray(d.others) && Array.isArray(d.ids))
      // Absent in a file written before openings were counted.
      && (was.opened === undefined || isMap(was.opened) && Object.values(was.opened).every(o => typeof o.score === 'number' && typeof o.at === 'number'))) return was
  } catch {}
  const aside = `${file}.broken-${nowMs()}`
  renameSync(file, aside)
  process.stderr.write(`daemon: web: ${file} cannot be read, so it is kept as ${aside} and a new one started\n`)
  return { seen: {}, drafts: {} }
}

/** False when it would grow past its limit, and nothing is written. */
export function writeReader(reader: Reader, file = READER_FILE): boolean {
  const text = JSON.stringify(reader)
  if (Buffer.byteLength(text) > READER_MAX_BYTES) return false
  atomicWriteFileSync(file, text, 0o600)
  return true
}
