// Bounded single-file reader for `LocalHost.pull({ kind: 'file' })`.
// No infra/config.ts import so remote `hydra host connect` runs without Discord/Slack tokens.

import { closeSync, constants, fstatSync, openSync, readSync, realpathSync, statSync } from 'fs'
import { basename, isAbsolute } from 'path'
import { MAX_ATTACHMENT_BYTES } from '../../shared/constants.js'
import type { PullAnswer } from '../../shared/host-protocol.js'
import { isUnder } from '../path-containment.js'

const MIN_CHUNK_BYTES = 4096
const MAX_CHUNK_BYTES = 1024 * 1024

/**
 * Reads one regular file strictly outside `stateDir` and within `min(maxBytes, MAX_ATTACHMENT_BYTES)`.
 * Opens non-blocking (so FIFOs never hang), verifies `fstatSync().isFile()`, checks realpath `ino`/`dev`
 * against TOCTOU symlink swaps, and bounds bytes read from the open fd. Refuses outside input as data.
 */
export function pullPlainFile(path: string, maxBytes: number, stateDir: string): PullAnswer['file'] {
  if (!isAbsolute(path)) return { ok: false, reason: `${path} is not an absolute path` }
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) return { ok: false, reason: 'maxBytes must be a positive integer' }
  const limit = Math.min(maxBytes, MAX_ATTACHMENT_BYTES)

  let fd: number
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK)
  } catch (err) {
    return { ok: false, reason: `cannot open ${path}: ${err instanceof Error ? err.message : String(err)}` }
  }
  try {
    const st = fstatSync(fd)
    if (!st.isFile()) return { ok: false, reason: `${path} is not a regular file` }
    if (st.nlink > 1) return { ok: false, reason: `refusing to send hardlinked file: ${path}` }
    if (st.size > limit) {
      return { ok: false, reason: `file too large: ${path} (${(st.size / 1024 / 1024).toFixed(1)}MB, max ${limit / 1024 / 1024}MB)` }
    }
    let resolved: string
    let nowSt: ReturnType<typeof statSync>
    try {
      resolved = realpathSync(path)
      nowSt = statSync(resolved)
    } catch {
      return { ok: false, reason: `${path} changed while it was being read` }
    }
    if (nowSt.ino !== st.ino || nowSt.dev !== st.dev) {
      return { ok: false, reason: `${path} changed while it was being read` }
    }
    // Deny the entire state dir unconditionally (protects .env, hydra.toml, tokens, spawn prompts, host identities).
    if (isUnder(resolved, stateDir, { realpath: true })) {
      return { ok: false, reason: `refusing to send channel state: ${path}` }
    }

    const chunkSize = Math.min(Math.max(st.size, MIN_CHUNK_BYTES), MAX_CHUNK_BYTES, limit + 1)
    const scratch = Buffer.allocUnsafe(chunkSize)
    const chunks: Buffer[] = []
    let total = 0
    try {
      while (total <= limit) {
        const want = Math.min(scratch.length, limit + 1 - total)
        const n = readSync(fd, scratch, 0, want, null)
        if (n === 0) break
        total += n
        if (total > limit) {
          return { ok: false, reason: `file too large: ${path} (exceeds ${limit / 1024 / 1024}MB)` }
        }
        chunks.push(Buffer.from(scratch.subarray(0, n)))
      }
    } catch (err) {
      return { ok: false, reason: `cannot read ${path}: ${err instanceof Error ? err.message : String(err)}` }
    }
    const buf = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total)
    const data = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
    return { ok: true, file: { name: basename(resolved), data } }
  } finally {
    closeSync(fd)
  }
}
