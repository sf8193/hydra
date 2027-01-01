// Far-side Claude `.jsonl` transcript watcher driven by `cli/host-connect.ts`.
// Tracks `/clear` session-ID switches for Hydra-owned tmux sessions (via `engines/claude-status.ts`),
// detects truncation and inode rotation (`gen` / `reset: true`), seeds cursors lazily from `hello_ack`,
// pushes 150ms-debounced bounded byte chunks, and flushes before `Host.stop`.
// Zero infra/config.ts or infra/remote-transcripts.ts import so workers stay decoupled from daemon cache.

import { existsSync, statSync, watch, type FSWatcher } from 'fs'
import { join } from 'path'
import { readClaudeStatus, withOneStatusRead } from '../../engines/claude-status.js'
import { DEFAULT_TRANSCRIPT_PULL_BYTES, encodeBytes, isSafeClaudeSessionId, MAX_TRANSCRIPT_CHUNK_BYTES, transcriptGenOf, type TranscriptCursor } from '../../shared/host-wire.js'
import { readRange, transcriptPathFor } from '../usage.js'

const DEFAULT_DEBOUNCE_MS = 150
const DEFAULT_POLL_MS = 1_000

export type TranscriptPushPayload = {
  claudeSessionId: string
  offset: number
  bytesB64: string
  gen?: string
  reset?: boolean
  tmuxName?: string
}

export type TranscriptMirrorOptions = {
  claudeConfigDir: string
  /** Returns Hydra-owned tmux session names (`LocalHost.hydraTmuxNames()`). Non-Hydra Claude processes are ignored. */
  tmuxNames: () => Iterable<string>
  /** Optional ownership predicate allowing one-shot reconnect flush of seeded pre-`/clear` or exited IDs. */
  ownsTranscriptId?: (claudeSessionId: string) => boolean
  /** Called whenever a live Hydra tmux session is seen under a conversation ID (including post-`/clear`). */
  onConversation?: (tmuxName: string, claudeSessionId: string) => void
  send: (payload: TranscriptPushPayload) => boolean
  debounceMs?: number
  pollMs?: number
  chunkBytes?: number
  log?: (line: string) => void
}

type TrackedFile = {
  path: string
  offset: number
  gen?: string
  tmuxName: string
}

/**
 * Watches far `<claudeConfigDir>/sessions` and `<claudeConfigDir>/projects` and streams
 * newly appended transcript bytes for Hydra-owned tmux sessions over WSS via `opts.send`.
 */
export class TranscriptMirror {
  private readonly sessionsDir: string
  private readonly projectsDir: string
  private readonly debounceMs: number
  private readonly pollMs: number
  private readonly chunkBytes: number
  private readonly log: (line: string) => void
  private readonly seeded = new Map<string, TranscriptCursor>()
  private readonly tracked = new Map<string, TrackedFile>()
  private readonly byTmux = new Map<string, Set<string>>()
  private sessionsWatcher: FSWatcher | undefined
  private projectsWatcher: FSWatcher | undefined
  private debounceTimer: ReturnType<typeof setTimeout> | undefined
  private pollTimer: ReturnType<typeof setInterval> | undefined
  private stopped = false

  constructor(private readonly opts: TranscriptMirrorOptions) {
    this.sessionsDir = join(opts.claudeConfigDir, 'sessions')
    this.projectsDir = join(opts.claudeConfigDir, 'projects')
    this.debounceMs = opts.debounceMs ?? DEFAULT_DEBOUNCE_MS
    this.pollMs = opts.pollMs ?? DEFAULT_POLL_MS
    this.chunkBytes = Math.max(1, Math.min(opts.chunkBytes ?? DEFAULT_TRANSCRIPT_PULL_BYTES, MAX_TRANSCRIPT_CHUNK_BYTES))
    this.log = opts.log ?? (line => process.stderr.write(line))
  }

  /** Starts watching, keeping `initialCursors` lazily until a live Hydra session matches each ID. */
  start(initialCursors?: Readonly<Record<string, TranscriptCursor>>): void {
    this.stopped = false
    this.seeded.clear()
    if (initialCursors) {
      for (const [id, cur] of Object.entries(initialCursors)) {
        if (isSafeClaudeSessionId(id)) this.seeded.set(id, cur)
      }
    }
    this.ensureWatchers()
    this.flushAll()
    this.pollTimer = setInterval(() => {
      if (this.stopped) return
      this.ensureWatchers()
      this.flushAll()
    }, this.pollMs)
    this.pollTimer.unref()
  }

  stop(): void {
    this.stopped = true
    this.seeded.clear()
    if (this.debounceTimer !== undefined) {
      clearTimeout(this.debounceTimer)
      this.debounceTimer = undefined
    }
    if (this.pollTimer !== undefined) {
      clearInterval(this.pollTimer)
      this.pollTimer = undefined
    }
    if (this.sessionsWatcher) {
      try { this.sessionsWatcher.close() } catch {}
      this.sessionsWatcher = undefined
    }
    if (this.projectsWatcher) {
      try { this.projectsWatcher.close() } catch {}
      this.projectsWatcher = undefined
    }
  }

  /** Scans Hydra-owned sessions, flushes active/retired/seeded-owned ones, and prunes exited sessions. */
  flushAll(): void {
    if (this.stopped) return
    const liveTmux = this.scanHydraSessions()
    for (const [id, state] of [...this.tracked.entries()]) {
      this.flushOne(id)
      // Prune entries belonging to tmux sessions no longer in `liveTmux` after one final flush.
      if (!liveTmux.has(state.tmuxName)) {
        this.tracked.delete(id)
        const set = this.byTmux.get(state.tmuxName)
        if (set) {
          set.delete(id)
          if (set.size === 0) this.byTmux.delete(state.tmuxName)
        }
      }
    }
    // One-shot reconnect flush for seeded IDs that `/clear`-rotated or exited while disconnected: only a failed send is tried again.
    const { ownsTranscriptId } = this.opts
    if (ownsTranscriptId && this.seeded.size > 0) withOneStatusRead(() => {
      for (const [id, cur] of [...this.seeded.entries()]) {
        const temp: TrackedFile = { path: '', offset: cur.offset, ...(cur.gen !== undefined && { gen: cur.gen }), tmuxName: '' }
        if (!ownsTranscriptId(id) || this.flushState(id, temp)) this.seeded.delete(id)
      }
    })
  }

  /** Flushes every transcript associated with `tmuxName`. Pass `{ record: false }` around a `stop`: it names any tmux session, and must neither take one hydra does not own nor bring back one it ended. */
  flushForTmux(tmuxName: string, opts?: { record?: boolean }): void {
    if (this.stopped) return
    if (opts?.record !== false) this.recordTmuxStatus(tmuxName)
    const ids = this.byTmux.get(tmuxName)
    if (!ids) return
    for (const id of ids) this.flushOne(id)
  }

  /** Drops tracked entries for a stopped tmux session so a future session reusing the name starts clean. */
  forgetTmux(tmuxName: string): void {
    const ids = this.byTmux.get(tmuxName)
    if (!ids) return
    for (const id of ids) {
      if (this.tracked.get(id)?.tmuxName === tmuxName) this.tracked.delete(id)
    }
    this.byTmux.delete(tmuxName)
  }

  private recordTmuxStatus(tmuxName: string): void {
    const status = readClaudeStatus(tmuxName, this.sessionsDir)
    if (!status || !isSafeClaudeSessionId(status.sessionId)) return
    const id = status.sessionId
    this.opts.onConversation?.(tmuxName, id)
    const prev = this.tracked.get(id)
    if (!prev) {
      const seed = this.seeded.get(id)
      this.seeded.delete(id)
      this.tracked.set(id, {
        path: '',
        offset: seed?.offset ?? 0,
        ...(seed?.gen !== undefined && { gen: seed.gen }),
        tmuxName,
      })
    } else {
      prev.tmuxName = tmuxName
    }
    let set = this.byTmux.get(tmuxName)
    if (!set) { set = new Set(); this.byTmux.set(tmuxName, set) }
    set.add(id)
  }

  private scanHydraSessions(): Set<string> {
    const liveTmux = new Set(this.opts.tmuxNames())
    withOneStatusRead(() => {
      for (const tmuxName of liveTmux) this.recordTmuxStatus(tmuxName)
    })
    return liveTmux
  }

  private flushOne(claudeSessionId: string): void {
    const state = this.tracked.get(claudeSessionId)
    if (!state) return
    this.flushState(claudeSessionId, state)
  }

  private flushState(claudeSessionId: string, state: TrackedFile): boolean {
    const path = transcriptPathFor(claudeSessionId, this.projectsDir)
    if (!path) return true
    let st: ReturnType<typeof statSync>
    try { st = statSync(path) } catch { return true }
    if (!st.isFile()) return true

    const curGen = transcriptGenOf(st)
    const replaced = state.gen !== undefined && state.gen !== curGen
    const truncated = st.size < state.offset
    let needReset = replaced || truncated
    let offset = needReset ? 0 : state.offset

    const sendAndCommit = (payload: TranscriptPushPayload, nextOffset: number): boolean => {
      if (!this.opts.send(payload)) return false
      state.offset = nextOffset
      state.gen = curGen
      state.path = path
      needReset = false
      return true
    }

    if (needReset && st.size === 0) {
      return sendAndCommit({
        claudeSessionId, offset: 0, bytesB64: '', gen: curGen, reset: true,
        ...(state.tmuxName && { tmuxName: state.tmuxName }),
      }, 0)
    }

    while (offset < st.size) {
      const len = Math.min(st.size - offset, this.chunkBytes)
      let buf: Buffer
      try {
        buf = readRange(path, offset, len)
      } catch (err) {
        this.log(`hydra host connect: transcript read failed for ${claudeSessionId}: ${err instanceof Error ? err.message : String(err)}\n`)
        return false
      }
      if (buf.length === 0) return true
      const ok = sendAndCommit({
        claudeSessionId,
        offset,
        bytesB64: encodeBytes(buf),
        gen: curGen,
        ...(needReset && { reset: true }),
        ...(state.tmuxName && { tmuxName: state.tmuxName }),
      }, offset + buf.length)
      if (!ok) return false
      offset += buf.length
    }
    return true
  }

  private scheduleFlush(): void {
    if (this.stopped || this.debounceTimer !== undefined) return
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = undefined
      this.flushAll()
    }, this.debounceMs)
    this.debounceTimer.unref()
  }

  private ensureWatchers(): void {
    if (!this.sessionsWatcher && existsSync(this.sessionsDir)) {
      try {
        const w = watch(this.sessionsDir, () => this.scheduleFlush())
        w.on('error', () => { try { w.close() } catch {}; if (this.sessionsWatcher === w) this.sessionsWatcher = undefined })
        w.unref?.()
        this.sessionsWatcher = w
      } catch {}
    }
    if (!this.projectsWatcher && existsSync(this.projectsDir)) {
      try {
        const w = watch(this.projectsDir, { recursive: true }, () => this.scheduleFlush())
        w.on('error', () => { try { w.close() } catch {}; if (this.projectsWatcher === w) this.projectsWatcher = undefined })
        w.unref?.()
        this.projectsWatcher = w
      } catch {
        // Recursive watch is unavailable on some platforms; pollTimer covers updates.
      }
    }
  }
}
