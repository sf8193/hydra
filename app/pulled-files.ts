import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { basename, join } from 'path'
import { INBOX_DIR } from '../infra/config.js'
import { CONFINED_SEND_PREFIX } from '../shared/constants.js'

/**
 * Files a host sent back (`pull`), written as 0600 copies in a folder of the daemon's own (under the state folder, which a write-confined session cannot read): the gateway opens the
 * copy, never the session's path. Names are unique within one answer (the host owns that), so each copy keeps its name. `cleanup` removes them once the send has settled.
 */
export function stagePulled(files: readonly { name: string; data: Uint8Array }[]): { files: string[]; cleanup: () => void } {
  mkdirSync(INBOX_DIR, { recursive: true, mode: 0o700 })
  const dir = mkdtempSync(join(INBOX_DIR, CONFINED_SEND_PREFIX))
  const cleanup = () => rmSync(dir, { recursive: true, force: true })
  try {
    return { files: files.map(f => { const path = join(dir, basename(f.name)); writeFileSync(path, f.data, { mode: 0o600, flag: 'wx' }); return path }), cleanup }
  } catch (err) { cleanup(); throw err }
}
