// Append-only remote transcript mirror under `<stateDir>/remote-transcripts/<host>/<claudeSessionId>.jsonl`.
// Tracks a file-generation sidecar (`<id>.jsonl.gen` = `<dev>:<ino>`) so reconnects and catch-up detect
// both in-place truncation and inode replacement instead of silently dropping or splicing bytes.
// Zero infra/config.ts import so lower tiers can stay free of gateway config.

import { appendFileSync, lstatSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'fs'
import { join } from 'path'
import { HOST_NAME_RE, LOCAL_HOST, type Host, type HostName } from '../shared/host-protocol.js'
import { decodeBytes, DEFAULT_TRANSCRIPT_PULL_BYTES, isSafeClaudeSessionId, isValidBase64, MAX_TRANSCRIPT_CHUNK_BYTES, type HostToDaemonFrame, type TranscriptCursor } from '../shared/host-wire.js'
import { isContainedNoParentSymlinks, remoteTranscriptPath, remoteTranscriptPathFor, remoteTranscriptStateDir, setRemoteTranscriptStateDir } from './remote-transcript-path.js'
import { STATE_WRITABLE } from './state-dir.js'

export { remoteTranscriptPath, remoteTranscriptPathFor, remoteTranscriptStateDir, setRemoteTranscriptStateDir }

const MAX_CATCHUP_CHUNKS = 512
const MAX_CATCHUP_RERUNS = 4
const MAX_PENDING_UNKNOWN_PER_HOST = 64

export type TranscriptChunk = {
  claudeSessionId: string
  offset: number
  bytes: Uint8Array
  gen?: string
  reset?: boolean
}

export type ApplyTranscriptResult =
  | { ok: true; nextOffset: number }
  | { ok: false; expectedOffset: number; needCatchup: boolean }

const genPathOf = (path: string): string => `${path}.gen`

function readGenSidecar(path: string): string | undefined {
  try {
    const raw = readFileSync(genPathOf(path), 'utf8').trim()
    return raw.length > 0 ? raw : undefined
  } catch {
    return undefined
  }
}

function writeGenSidecar(path: string, gen: string | undefined): void {
  const gp = genPathOf(path)
  if (gen === undefined) {
    try { unlinkSync(gp) } catch {}
    return
  }
  try {
    const st = lstatSync(gp)
    if (st.isSymbolicLink() || !st.isFile()) return
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return
  }
  writeFileSync(gp, gen, { mode: 0o600 })
}

/** Current mirrored `(offset, gen)` cursor for `(host, claudeSessionId)` (`offset: 0` when absent). */
export function remoteTranscriptState(host: HostName, claudeSessionId: string, stateDir = remoteTranscriptStateDir()): TranscriptCursor {
  const path = remoteTranscriptPath(host, claudeSessionId, stateDir)
  try {
    const st = lstatSync(path)
    if (st.isSymbolicLink() || !st.isFile()) return { offset: 0 }
    const gen = readGenSidecar(path)
    return { offset: st.size, ...(gen !== undefined && { gen }) }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { offset: 0 }
    throw err
  }
}

/** Current byte offset of a mirrored transcript (0 when absent). */
export const remoteTranscriptOffset = (host: HostName, claudeSessionId: string, stateDir = remoteTranscriptStateDir()): number =>
  remoteTranscriptState(host, claudeSessionId, stateDir).offset

/** Persisted `(offset, gen)` cursors strictly for the given live conversation IDs (no full-directory scan). */
export function remoteTranscriptCursorsFor(
  host: HostName,
  claudeSessionIds: Iterable<string>,
  stateDir = remoteTranscriptStateDir(),
): Record<string, TranscriptCursor> {
  if (!HOST_NAME_RE.test(host) || host === LOCAL_HOST) return {}
  const out: Record<string, TranscriptCursor> = {}
  for (const id of claudeSessionIds) {
    if (!isSafeClaudeSessionId(id)) continue
    try {
      const cur = remoteTranscriptState(host, id, stateDir)
      if (cur.offset > 0 || cur.gen !== undefined) out[id] = cur
    } catch {}
  }
  return out
}

/**
 * Applies a transcript byte chunk idempotently to the daemon's mirror file:
 * - Refuses symlink targets and chunks exceeding `MAX_TRANSCRIPT_CHUNK_BYTES`.
 * - Refuses non-reset chunks from a mismatched file generation, or onto held bytes of an unknown one (triggers catch-up instead of splicing).
 * - `reset: true` overwrites from offset 0 (refused when `offset !== 0`) and updates the `.gen` sidecar.
 * - Exact offset appends; overlapping offset (`< cur`) of the same generation skips held bytes and appends only any suffix.
 * - Gap (`> cur`) returns `{ ok: false, expectedOffset: cur, needCatchup: true }` without corrupting the file.
 */
export function applyTranscriptChunk(
  host: HostName,
  chunk: TranscriptChunk,
  opts?: { stateDir?: string; writable?: boolean },
): ApplyTranscriptResult {
  const stateDir = opts?.stateDir ?? remoteTranscriptStateDir()
  const path = remoteTranscriptPath(host, chunk.claudeSessionId, stateDir)
  const writable = opts?.writable ?? STATE_WRITABLE
  if (!writable) return { ok: true, nextOffset: 0 }
  const dir = join(stateDir, 'remote-transcripts', host)
  if (!isContainedNoParentSymlinks(path, stateDir, ['remote-transcripts', join('remote-transcripts', host)])) {
    return { ok: false, expectedOffset: 0, needCatchup: false }
  }
  if (!Number.isSafeInteger(chunk.offset) || chunk.offset < 0 || chunk.bytes.length > MAX_TRANSCRIPT_CHUNK_BYTES) {
    return { ok: false, expectedOffset: remoteTranscriptOffset(host, chunk.claudeSessionId, stateDir), needCatchup: false }
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 })

  let cur = 0
  let curGen: string | undefined
  try {
    const st = lstatSync(path)
    if (st.isSymbolicLink() || !st.isFile()) return { ok: false, expectedOffset: 0, needCatchup: false }
    cur = st.size
    curGen = readGenSidecar(path)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
  }

  if (chunk.reset) {
    if (chunk.offset !== 0) return { ok: false, expectedOffset: 0, needCatchup: true }
    writeFileSync(path, chunk.bytes, { mode: 0o600 })
    writeGenSidecar(path, chunk.gen)
    return { ok: true, nextOffset: chunk.bytes.length }
  }

  if (chunk.gen !== undefined && cur > 0 && chunk.gen !== curGen) {
    return { ok: false, expectedOffset: 0, needCatchup: true }
  }
  if (chunk.offset > cur) return { ok: false, expectedOffset: cur, needCatchup: true }
  // Idempotent append: exact offset writes all bytes; overlap skips already-mirrored bytes and appends only any new suffix.
  const suffix = chunk.offset === cur ? chunk.bytes : chunk.bytes.subarray(cur - chunk.offset)
  if (suffix.length > 0) appendFileSync(path, suffix, { mode: 0o600 })
  if (chunk.gen !== undefined && cur === 0 && suffix.length > 0) writeGenSidecar(path, chunk.gen)
  return { ok: true, nextOffset: cur + suffix.length }
}

export type TranscriptCatchup = {
  run: (hostName: HostName, host: Host, claudeSessionId: string) => Promise<void>
  handlePush: (hostName: HostName, host: Host, frame: Extract<HostToDaemonFrame, { type: 'push_transcript' }>) => void
  onStatusUpdated: (hostName: HostName, host: Host) => void
  cancelHost: (hostName: HostName) => void
  stop: () => void
}

/** Single-flight per `(host, claudeSessionId)` gap catch-up coordinator driven by `Host.pull({ kind: 'transcript' })`. */
export function createTranscriptCatchup(opts: {
  stateDir?: string
  writable?: boolean
  isAllowed?: (host: HostName, claudeSessionId: string, tmuxName?: string) => boolean
  onAttributed?: (host: HostName, tmuxName: string, claudeSessionId: string) => void
  log?: (line: string) => void
} = {}): TranscriptCatchup {
  const stateDir = opts.stateDir ?? remoteTranscriptStateDir()
  const writable = opts.writable ?? STATE_WRITABLE
  const isAllowed = opts.isAllowed
  const onAttributed = opts.onAttributed
  const log = opts.log ?? (line => process.stderr.write(line))
  const inFlight = new Map<string, Promise<void>>()
  const rerun = new Set<string>()
  const resetSeq = new Map<string, number>()
  const pendingUnknown = new Map<HostName, Set<string>>()
  const hostEpoch = new Map<HostName, number>()
  let stopped = false

  const epochOf = (hostName: HostName): number => hostEpoch.get(hostName) ?? 0
  const isCurrent = (hostName: HostName, epoch: number): boolean => !stopped && epochOf(hostName) === epoch

  const pullLoop = async (hostName: HostName, host: Host, claudeSessionId: string, epoch: number): Promise<void> => {
    const key = `${hostName}:${claudeSessionId}`
    for (let pass = 0; pass <= MAX_CATCHUP_RERUNS; pass++) {
      if (!isCurrent(hostName, epoch)) return
      rerun.delete(key)
      let cursor = remoteTranscriptState(hostName, claudeSessionId, stateDir)
      // Held bytes of an unknown file generation cannot be added to: read it again from the start, over them.
      let restart = cursor.offset > 0 && cursor.gen === undefined
      if (restart) cursor = { offset: 0 }
      let finishedOk = false
      for (let i = 0; i < MAX_CATCHUP_CHUNKS; i++) {
        const startReset = resetSeq.get(key) ?? 0
        const res = await host.pull({
          kind: 'transcript',
          claudeSessionId,
          offset: cursor.offset,
          ...(cursor.gen !== undefined && { expectedGen: cursor.gen }),
          maxBytes: DEFAULT_TRANSCRIPT_PULL_BYTES,
        })
        if (!isCurrent(hostName, epoch)) return
        // A reset push arrived while pull was awaiting: discard stale response and re-sync from post-reset state.
        if ((resetSeq.get(key) ?? 0) !== startReset) {
          rerun.add(key)
          finishedOk = true
          break
        }
        if (!res.ok) {
          log(`daemon: host ${hostName}: transcript catch-up refused for ${claudeSessionId}: ${res.reason}\n`)
          return
        }
        const applied = applyTranscriptChunk(
          hostName,
          { claudeSessionId, offset: res.offset, bytes: res.bytes, ...(res.gen !== undefined && { gen: res.gen }), ...((res.reset || restart) && { reset: true }) },
          { stateDir, writable },
        )
        restart = false
        if (!applied.ok) {
          log(`daemon: host ${hostName}: transcript catch-up apply failed for ${claudeSessionId} (expected ${applied.expectedOffset})\n`)
          return
        }
        cursor = { offset: applied.nextOffset, ...(res.gen !== undefined ? { gen: res.gen } : cursor.gen !== undefined ? { gen: cursor.gen } : {}) }
        if (res.eof || res.bytes.length === 0) {
          finishedOk = true
          break
        }
      }
      if (!finishedOk || !rerun.has(key)) return
    }
  }

  const run = (hostName: HostName, host: Host, claudeSessionId: string, tmuxName?: string): Promise<void> => {
    if (stopped || !isSafeClaudeSessionId(claudeSessionId) || !HOST_NAME_RE.test(hostName) || hostName === LOCAL_HOST) {
      return Promise.resolve()
    }
    if (isAllowed && !isAllowed(hostName, claudeSessionId, tmuxName)) return Promise.resolve()
    const key = `${hostName}:${claudeSessionId}`
    const existing = inFlight.get(key)
    if (existing) {
      rerun.add(key)
      return existing
    }
    const epoch = epochOf(hostName)
    const p = pullLoop(hostName, host, claudeSessionId, epoch).catch(err => {
      if (isCurrent(hostName, epoch)) {
        log(`daemon: host ${hostName}: transcript catch-up failed for ${claudeSessionId}: ${err instanceof Error ? err.message : String(err)}\n`)
      }
    }).finally(() => {
      if (inFlight.get(key) === p) {
        inFlight.delete(key)
        rerun.delete(key)
      }
    })
    inFlight.set(key, p)
    return p
  }

  const notePendingUnknown = (hostName: HostName, claudeSessionId: string): void => {
    let set = pendingUnknown.get(hostName)
    if (!set) { set = new Set(); pendingUnknown.set(hostName, set) }
    if (set.has(claudeSessionId)) return
    if (set.size >= MAX_PENDING_UNKNOWN_PER_HOST) {
      const oldest = set.values().next().value
      if (oldest !== undefined) set.delete(oldest)
    }
    set.add(claudeSessionId)
    log(`daemon: host ${hostName}: deferred unknown transcript ${claudeSessionId} until push_status confirms ownership\n`)
  }

  const handlePush = (hostName: HostName, host: Host, frame: Extract<HostToDaemonFrame, { type: 'push_transcript' }>): void => {
    if (stopped) return
    if (isAllowed && !isAllowed(hostName, frame.claudeSessionId, frame.tmuxName)) {
      notePendingUnknown(hostName, frame.claudeSessionId)
      return
    }
    if (!isValidBase64(frame.bytesB64)) {
      log(`daemon: host ${hostName}: invalid base64 in push_transcript for ${frame.claudeSessionId}\n`)
      return
    }
    const bytes = decodeBytes(frame.bytesB64)
    let res: ApplyTranscriptResult
    try {
      res = applyTranscriptChunk(
        hostName,
        { claudeSessionId: frame.claudeSessionId, offset: frame.offset, bytes, ...(frame.gen !== undefined && { gen: frame.gen }), ...(frame.reset && { reset: true }) },
        { stateDir, writable },
      )
    } catch (err) {
      log(`daemon: host ${hostName}: push_transcript failed for ${frame.claudeSessionId}: ${err instanceof Error ? err.message : String(err)}\n`)
      return
    }
    if (res.ok && frame.reset) {
      const key = `${hostName}:${frame.claudeSessionId}`
      resetSeq.set(key, (resetSeq.get(key) ?? 0) + 1)
    }
    if (frame.tmuxName && writable && (res.ok || res.needCatchup)) onAttributed?.(hostName, frame.tmuxName, frame.claudeSessionId)
    if (!res.ok && res.needCatchup) void run(hostName, host, frame.claudeSessionId, frame.tmuxName)
  }

  const onStatusUpdated = (hostName: HostName, host: Host): void => {
    if (stopped || !isAllowed) return
    const set = pendingUnknown.get(hostName)
    if (!set || set.size === 0) return
    for (const id of [...set]) {
      if (!isAllowed(hostName, id)) continue
      set.delete(id)
      void run(hostName, host, id)
    }
    if (set.size === 0) pendingUnknown.delete(hostName)
  }

  const cancelHost = (hostName: HostName): void => {
    hostEpoch.set(hostName, epochOf(hostName) + 1)
    pendingUnknown.delete(hostName)
    const prefix = `${hostName}:`
    for (const key of [...inFlight.keys()]) {
      if (key.startsWith(prefix)) inFlight.delete(key)
    }
    for (const key of [...rerun]) {
      if (key.startsWith(prefix)) rerun.delete(key)
    }
    for (const key of [...resetSeq.keys()]) {
      if (key.startsWith(prefix)) resetSeq.delete(key)
    }
  }

  const stop = (): void => {
    stopped = true
    rerun.clear()
    pendingUnknown.clear()
    inFlight.clear()
  }

  return { run, handlePush, onStatusUpdated, cancelHost, stop }
}
