// Everything under STATE_DIR/nats is a secret or chat content (a worker's server config holds its leaf seed): folder 0700, files 0600.

import { chmodSync, lstatSync, mkdirSync } from 'fs'
import { join } from 'path'
import { atomicWriteFileSync } from './atomic-write.js'
import { natsDir } from '../shared/nats-config.js'

/** The nats-server config's file name in STATE_DIR/nats. */
export const SERVER_CONF = 'server.conf'

/** Writes each file into STATE_DIR/nats (0600), making the folder 0700 first. */
export function writeNatsFiles(stateDir: string, files: Record<string, string>): void {
  const dir = natsDir(stateDir)
  const bad = Object.keys(files).find(n => n.includes('/') || n === '..' || n === '.' || n === '')
  if (bad !== undefined) throw new Error(`${JSON.stringify(bad)} is not a plain file name`)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (!lstatSync(dir).isDirectory()) throw new Error(`${dir} is not a plain folder`)
  chmodSync(dir, 0o700)
  for (const [name, text] of Object.entries(files)) atomicWriteFileSync(join(dir, name), text, 0o600)
}

const octal = (mode: number) => (mode & 0o777).toString(8).padStart(3, '0')

/** Why nats must not start on these files (named relative to STATE_DIR/nats): one is missing, not a plain file, not ours, or open to group or others. */
export function natsFilesRefusal(stateDir: string, names: readonly string[]): string | undefined {
  const dir = natsDir(stateDir)
  const uid = process.getuid!()
  const entries: Array<[string, boolean]> = [[dir, true], ...names.map(n => [join(dir, n), false] as [string, boolean])]
  for (const [path, isDir] of entries) {
    const st = lstatSync(path, { throwIfNoEntry: false })
    if (!st) return `${path} is missing`
    if (isDir ? !st.isDirectory() : !st.isFile()) return `${path} is not a plain ${isDir ? 'folder' : 'file'}`
    if (st.uid !== uid) return `${path} belongs to another user`
    if ((st.mode & 0o077) !== 0) return `${path} is mode ${octal(st.mode)}; it holds secrets, so make it ${isDir ? '700' : '600'}`
  }
  return undefined
}
