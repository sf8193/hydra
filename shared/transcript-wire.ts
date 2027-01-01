// Pure Tier-0 transcript wire constants, validators, and file-identity helpers shared by daemon and far-side workers (zero I/O).

/** Hard per-chunk byte ceiling for both `push_transcript` and `pull({ kind: 'transcript' })` (2 MiB). */
export const MAX_TRANSCRIPT_CHUNK_BYTES = 2 * 1024 * 1024
/** Default bounded byte size per pushed or pulled transcript chunk (512 KiB). */
export const DEFAULT_TRANSCRIPT_PULL_BYTES = 512 * 1024
export const MAX_TRANSCRIPT_B64_CHARS = Math.ceil(MAX_TRANSCRIPT_CHUNK_BYTES / 3) * 4
const MAX_TRANSCRIPT_GEN_LEN = 128

const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/
export const isValidBase64 = (s: unknown): s is string => typeof s === 'string' && BASE64_RE.test(s)

/** Single shared validator for Claude conversation IDs across local lookup, mirroring, and wire frames. */
export const CLAUDE_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/
export const isSafeClaudeSessionId = (s: unknown): s is string => typeof s === 'string' && CLAUDE_SESSION_ID_RE.test(s)
export const isValidTranscriptGen = (s: unknown): s is string => typeof s === 'string' && s.length > 0 && s.length <= MAX_TRANSCRIPT_GEN_LEN

/** Single owner of the far transcript file-identity token (POSIX `<dev>:<ino>`). */
export const transcriptGenOf = (st: { dev: number; ino: number }): string => `${st.dev}:${st.ino}`

/** Mirror cursor exchanged on `hello_ack` so reconnecting workers resume or emit `reset: true` on file replacement/truncation. */
export type TranscriptCursor = { offset: number; gen?: string }
