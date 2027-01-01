import { closeSync, existsSync, openSync, readdirSync, readSync, statSync } from 'fs'
import { join } from 'path'
import { claudeConfigDir, contextWindowOf } from '../shared/constants.js'
import { resolveClaudeContext } from '../shared/context-footer.js'
import { LOCAL_HOST, type HostName } from '../shared/host-protocol.js'
import { isSafeClaudeSessionId } from '../shared/host-wire.js'
import { metered } from '../shared/loop-watch.js'
import { isUnder } from './path-containment.js'
import { remoteTranscriptPathFor } from './remote-transcript-path.js'
import { keepRecent, unchangedRead } from './unchanged-read.js'

export function projectDirName(cwd: string): string {
  return cwd.replace(/[^A-Za-z0-9]/g, '-')
}

// Late-bound: config.ts sources .env at import, after a module-scope constant here would resolve.
export const projectsRoot = (): string => join(claudeConfigDir(), 'projects')

// Scans rather than deriving: the dir follows the STARTING cwd, which a resume outlives.
export function projectDirNames(root = projectsRoot()): string[] {
  return readdirSync(root)
}

/** A file's size; undefined when there is no file to look at. */
export function bytesOf(path: string | undefined): number | undefined {
  try { return path === undefined ? undefined : statSync(path).size } catch { return undefined }
}

// Where each conversation's transcript was last found, by root and id. Only a find is kept, never a miss: a new session's
// transcript appears after its first lookup.
const foundAt = new Map<string, string>()

// A symlinked entry inside the root still resolves out of it.
const isTranscriptIn = (path: string, root: string): boolean => existsSync(path) && isUnder(path, root, { realpath: true })

/**
 * The conversation's transcript. A search asks every project folder, so the place it was last found is tried first, by the same test.
 * `root`: another config dir's `projects`, for a copy between two (infra/move-transcript.ts).
 */
export function transcriptPathFor(claudeSessionId: string | undefined, root = projectsRoot()): string | undefined {
  if (!isSafeClaudeSessionId(claudeSessionId)) return undefined
  return metered('transcript path', () => {
    const key = join(root, claudeSessionId), last = foundAt.get(key)
    const path = last && isTranscriptIn(last, root) ? last : findTranscriptPath(claudeSessionId, root)
    if (path) keepRecent(foundAt, key, path)
    else foundAt.delete(key)
    return path
  })
}

/** Resolves a session's transcript on its owning host: local `~/.claude/projects/` for local, mirrored `<stateDir>/remote-transcripts/<host>/` for remote. */
export function sessionTranscriptPath(claudeSessionId: string | undefined, host?: HostName): string | undefined {
  return host && host !== LOCAL_HOST
    ? remoteTranscriptPathFor(host, claudeSessionId)
    : transcriptPathFor(claudeSessionId)
}

function findTranscriptPath(claudeSessionId: string, root: string): string | undefined {
  let dirs: string[]
  try { dirs = projectDirNames(root) } catch { return undefined }
  for (const dir of dirs) {
    const p = join(root, dir, `${claudeSessionId}.jsonl`)
    if (isTranscriptIn(p, root)) return p
  }
  return undefined
}

/** Every transcript under the projects root modified after `sinceMs`; [] when the root cannot be read. */
export function transcriptsModifiedSince(sinceMs: number): string[] {
  const root = projectsRoot()
  const out: string[] = []
  let dirs: string[]
  try { dirs = projectDirNames() } catch { return out }
  for (const dir of dirs) {
    let files: string[]
    try { files = readdirSync(join(root, dir)) } catch { continue }
    for (const file of files) {
      if (!file.endsWith('.jsonl')) continue
      const p = join(root, dir, file)
      try { if (statSync(p).mtimeMs > sinceMs) out.push(p) } catch {}
    }
  }
  return out
}

export function readRange(path: string, from: number, length: number): Buffer {
  const fd = openSync(path, 'r')
  try {
    const buf = Buffer.alloc(length)
    return buf.subarray(0, readSync(fd, buf, 0, length, from))
  } finally { closeSync(fd) }
}

/** The last `bytes` of a file as text (the whole file when smaller), or null when it cannot be read. The first line may be partial. */
export function readTail(path: string, bytes: number): string | null {
  try {
    const size = statSync(path).size
    const from = Math.max(0, size - bytes)
    return readRange(path, from, size - from).toString('utf8')
  } catch { return null }
}

// The latest model turn's context: its input plus both cache counters (output is not in the next prompt), and the model that
// served it. Skips synthetic (`<...>` model) and sidechain lines. The tail read doubles until it finds one or has read the whole
// file, so a turn line of any length is found: null means the transcript has no model turn, never "too long to read".
const CONTEXT_TAIL_BYTES = 256 * 1024
export type ContextTurn = Readonly<{ tokens: number; model: string }>   // one object is given to every caller while the file is unchanged
export const lastContextTurn = (path: string): ContextTurn | null => metered('transcript tail', () => {
  try { return unchangedContextTurn(path) } catch { return null }
})
const unchangedContextTurn = unchangedRead(readLastContextTurn)

function readLastContextTurn(path: string): ContextTurn | null {
  let size: number
  try { size = statSync(path).size } catch { return null }
  for (let tail = CONTEXT_TAIL_BYTES; ; tail *= 2) {
    const from = Math.max(0, size - tail)
    let text: string
    try { text = readRange(path, from, size - from).toString('utf8') } catch { return null }
    const lines = text.split('\n')
    // Past the first newline, a read that starts mid-file begins inside a line: that partial is dropped, not parsed.
    for (let i = lines.length - 1; i >= (from === 0 ? 0 : 1); i--) {
      if (!lines[i].includes('"usage"')) continue
      let o: { isSidechain?: unknown; message?: { model?: unknown; usage?: Record<string, unknown> } }
      try { o = JSON.parse(lines[i]) } catch { continue }
      const m = o.message
      if (!m?.usage || o.isSidechain === true || typeof m.model !== 'string' || m.model.startsWith('<')) continue
      return { tokens: int(m.usage.input_tokens) + int(m.usage.cache_creation_input_tokens) + int(m.usage.cache_read_input_tokens), model: m.model }
    }
    if (from === 0) return null
  }
}

export type TranscriptContext = {
  usedTokens: number
  contextWindow: number
  percent: number
  // The window is not the launch model's: the latest turn ran on another model (a `/model` switch), or holds more tokens than
  // the launch window can. The transcript names a model but never its window (no `[1m]`), so a same-model window change shows
  // only as the second case. The window is then a floor (1M once past 200k, else the launch window), not a reading.
  switched: boolean
}

/**
 * The one reading of a Claude session's context from its transcript: delegates to `resolveClaudeContext`
 * (`shared/context-footer.ts`). null when the transcript has no model turn or the launch model's window is unknown.
 */
export function transcriptContext(path: string, launchModel: string | undefined): TranscriptContext | null {
  const turn = contextWindowOf(launchModel) ? lastContextTurn(path) : null
  const r = resolveClaudeContext(launchModel, turn, null, contextWindowOf)
  return r ? { usedTokens: r.usedTokens, contextWindow: r.contextWindow, percent: r.percent, switched: r.switched } : null
}

const int = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.trunc(v)) : 0)
