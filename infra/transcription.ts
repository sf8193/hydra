/**
 * Voice dictation — transcribe inbound audio attachments to text.
 *
 * Hydra ingests audio (Discord voice notes, Slack audio files) the same way it
 * ingests any attachment: the gateway downloads it to the inbox. This module
 * turns those downloaded audio files into text so Claude reads the dictation as
 * a normal prompt, alongside any typed text or images.
 *
 * Transcription routes through `[voice]` in hydra.toml (`local`, `openai`,
 * `deepgram`, or `elevenlabs`). When `[voice]` is absent, `transcribeAudio()`
 * and `voiceConfigured()` accept `HYDRA_TRANSCRIBE_URL`; `transcribeFile()`
 * falls back to the local sidecar default (`transcribe-server/`).
 *
 * Env is read lazily (not at import) so this module stays free of config.ts's
 * token-required side effects and can be unit-tested in isolation.
 */

import { constants } from 'fs'
import { open } from 'fs/promises'
import { basename } from 'path'

import { DEEPGRAM_MAX_KEYTERMS, DEFAULT_LOCAL_TRANSCRIBE_URL, deepgramSupportsKeyterms, type VoiceConfig } from '../config/types.js'
import { MAX_ATTACHMENT_BYTES } from '../shared/constants.js'
import { capturedSpawnVars } from '../shared/spawn-env.js'
import type { DownloadedFile } from '../gateways/gateway.js'

export type Transcript = { name: string; text: string }
export type TranscribeResult =
  | { ok: true; text: string }
  | { ok: false; kind: 'unconfigured' | 'too_large' | 'upstream'; error: string }

// Extensions Discord/Slack use for voice notes and audio uploads. Discord voice
// messages arrive as audio/ogg; Slack audio clips as m4a/mp3/wav.
export const AUDIO_EXTENSIONS = new Set([
  'ogg', 'oga', 'opus', 'mp3', 'm4a', 'wav', 'webm', 'flac', 'aac', 'mp4', 'mpeg', 'mpga', 'amr', 'wma',
])

// ---------------------------------------------------------------------------
// Config (lazy — env may be populated by config.ts's .env loader at runtime)
// ---------------------------------------------------------------------------

// On by default ("auto"): transcription is attempted whenever an audio
// attachment arrives. If no sidecar is running, transcribeFile's fetch fails
// fast (connection refused) and is skipped — so auto-on is safe even when
// dictation isn't set up. Set HYDRA_TRANSCRIBE_ENABLED=0 (or false/no/off) to
// opt out entirely: no probe, and a platform's own transcript is not used either.
export function transcriptionEnabled(): boolean {
  const v = process.env.HYDRA_TRANSCRIBE_ENABLED
  if (v === undefined || v.trim() === '') return true
  return !/^(0|false|no|off)$/i.test(v.trim())
}

let getVoiceConfig: () => VoiceConfig | undefined = () => undefined
export const registerVoiceConfig = (fn: () => VoiceConfig | undefined): void => { getVoiceConfig = fn }

function resolveVoiceConfig(): VoiceConfig | undefined {
  const cfg = getVoiceConfig()
  if (cfg) return cfg
  const url = process.env.HYDRA_TRANSCRIBE_URL?.trim()
  return url ? { provider: 'local', url } : undefined
}

function resolveApiKey(cfg: VoiceConfig): string | undefined {
  if (!cfg.apiKeyEnv) return undefined
  return (capturedSpawnVars()[cfg.apiKeyEnv] ?? process.env[cfg.apiKeyEnv])?.trim() || undefined
}

export function voiceConfigured(): boolean {
  if (!transcriptionEnabled()) return false
  const cfg = resolveVoiceConfig()
  return !!cfg && (!cfg.apiKeyEnv || !!resolveApiKey(cfg))
}

function transcribeTimeoutMs(): number {
  const n = Number(process.env.HYDRA_TRANSCRIBE_TIMEOUT_MS ?? '60000')
  return Number.isFinite(n) && n > 0 ? n : 60000
}

// Skip files above this size — long recordings blow up latency and the sidecar
// container's memory. Defaults to and cannot exceed MAX_ATTACHMENT_BYTES (25 MB).
export function transcribeMaxBytes(): number {
  const n = Number(process.env.HYDRA_TRANSCRIBE_MAX_BYTES ?? String(MAX_ATTACHMENT_BYTES))
  return Number.isFinite(n) && n > 0 ? Math.min(n, MAX_ATTACHMENT_BYTES) : MAX_ATTACHMENT_BYTES
}

export const transcribeTooLargeError = (max: number): string => `audio exceeds ${(max / 1024 / 1024).toFixed(1)}MB limit`

// ---------------------------------------------------------------------------
// Pure helpers (unit-tested)
// ---------------------------------------------------------------------------

// Content types that don't identify the payload — only these fall through to
// the extension check. A definitive non-audio type (video/mp4, image/png) must
// NOT be re-classified by extension: mp4/webm are also video containers, and a
// screen recording is not dictation.
const GENERIC_CONTENT_TYPES = new Set(['', 'unknown', 'application/octet-stream', 'binary/octet-stream', 'application/ogg'])

/** True if a downloaded file looks like audio, by MIME type or extension. */
export function isAudioFile(file: { contentType?: string | null; name?: string | null }): boolean {
  const ct = (file.contentType ?? '').toLowerCase().split(';')[0].trim()
  if (ct.startsWith('audio/')) return true
  // Discord occasionally reports voice notes as application/ogg or octet-stream;
  // only such generic types fall back to the extension.
  if (!GENERIC_CONTENT_TYPES.has(ct)) return false
  const name = (file.name ?? '').toLowerCase()
  const dot = name.lastIndexOf('.')
  if (dot === -1) return false
  return AUDIO_EXTENSIONS.has(name.slice(dot + 1))
}

/**
 * A platform's own transcript of a clip, as its API reports one (Slack's `file.transcription`). Only a finished, whole one counts:
 * `status` `complete`, a preview that says it is not cut short (`has_more` false), and text. The API has no field for the full text of
 * a longer clip, so a cut-short preview is no transcript. Anything else (still `processing`, `none`, empty) is undefined: the caller falls
 * to the sidecar, and never waits for the platform.
 */
export function platformTranscriptText(t: { status?: string; preview?: { content?: string; has_more?: boolean } } | null | undefined): string | undefined {
  if (t?.status !== 'complete' || t.preview?.has_more !== false) return undefined
  return t.preview.content?.trim() || undefined
}

/**
 * Merge voice transcripts into the message content Claude receives.
 *
 * When the user only sent audio, the transcript *becomes* the prompt. When they
 * also typed something, the transcript is appended under a clear label so Claude
 * can tell dictated speech from typed text.
 */
export function mergeTranscripts(originalContent: string, transcripts: Transcript[]): string {
  const parts = transcripts.map(t => t.text.trim()).filter(Boolean)
  if (parts.length === 0) return originalContent

  const block =
    parts.length === 1
      ? `[voice transcript] ${parts[0]}`
      : `[voice transcript]\n${parts.map(p => `- ${p}`).join('\n')}`

  const typed = originalContent.trim()
  return typed ? `${typed}\n\n${block}` : block
}

// ---------------------------------------------------------------------------
// Network
// ---------------------------------------------------------------------------

const MIME_EXT: Readonly<Record<string, string>> = {
  'audio/webm': 'webm', 'audio/ogg': 'ogg', 'audio/opus': 'opus', 'application/ogg': 'ogg',
  'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a', 'audio/m4a': 'm4a', 'audio/aac': 'aac',
  'audio/mpeg': 'mp3', 'audio/mp3': 'mp3', 'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/flac': 'flac', 'audio/amr': 'amr',
}
const readText = (d: unknown) => (d as { text?: unknown } | null)?.text
const readDeepgram = (d: unknown) => (d as { results?: { channels?: Array<{ alternatives?: Array<{ transcript?: unknown }> }> } } | null)?.results?.channels?.[0]?.alternatives?.[0]?.transcript
const audioForm = (field: string, bytes: Uint8Array<ArrayBuffer>, filename: string, mime: string, extra?: Record<string, string>) => {
  const f = new FormData()
  const rawBase = basename(filename || 'audio').replace(/[^A-Za-z0-9._-]/g, '_')
  const base = !rawBase || /^\.+$/.test(rawBase) ? 'audio' : rawBase
  const dot = base.lastIndexOf('.')
  const hasAudioExt = dot >= 0 && AUDIO_EXTENSIONS.has(base.slice(dot + 1).toLowerCase())
  const safeName = hasAudioExt ? base : `${dot > 0 ? base.slice(0, dot) : base}.${MIME_EXT[mime] ?? 'webm'}`
  f.append(field, new Blob([bytes], { type: mime }), safeName)
  for (const [k, v] of Object.entries(extra ?? {})) f.append(k, v)
  return f
}

function dedupeHints(...lists: ReadonlyArray<readonly string[] | undefined>): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const list of lists) for (const raw of list ?? []) {
    const h = raw.trim()
    const key = h.toLowerCase()
    if (!h || seen.has(key)) continue
    seen.add(key)
    out.push(h)
  }
  return out
}

type WireRequest = { url: string; headers: Record<string, string>; body: BodyInit; read: (d: unknown) => unknown }
type TranscribeFailure = Extract<TranscribeResult, { ok: false }>
const missingKeyError = (cfg: VoiceConfig): TranscribeFailure => ({
  ok: false, kind: 'unconfigured', error: `missing ${cfg.apiKeyEnv} for ${cfg.provider} transcription`,
})
const upstreamError = (cfg: VoiceConfig, detail: string): TranscribeFailure => ({
  ok: false, kind: 'upstream', error: `${cfg.provider} transcription failed${detail}`,
})

function buildRequest(cfg: VoiceConfig, bytes: Uint8Array<ArrayBuffer>, filename: string, mime: string, key: string | undefined, hints: readonly string[]): WireRequest | undefined {
  const bearer: Record<string, string> = key ? { Authorization: `Bearer ${key}` } : {}
  switch (cfg.provider) {
    case 'local':
      return { url: cfg.url, headers: bearer, body: audioForm('audio', bytes, filename, mime), read: readText }
    case 'openai': {
      let prompt = ''
      for (const h of hints) {
        const next = prompt ? `${prompt}, ${h}` : h
        if (next.length > 400) break
        prompt = next
      }
      const body = audioForm('file', bytes, filename, mime, { model: cfg.model ?? 'gpt-4o-mini-transcribe', ...(prompt && { prompt }) })
      return { url: cfg.url ?? 'https://api.openai.com/v1/audio/transcriptions', headers: bearer, body, read: readText }
    }
    case 'deepgram': {
      if (!key) return undefined
      const model = cfg.model ?? 'nova-3'
      const u = new URL(cfg.url ?? 'https://api.deepgram.com/v1/listen')
      u.searchParams.set('model', model)
      u.searchParams.set('smart_format', 'true')
      if (deepgramSupportsKeyterms(model)) {
        for (const h of hints.slice(0, DEEPGRAM_MAX_KEYTERMS)) {
          const addedLen = new URLSearchParams({ keyterm: h }).toString().length + 1
          if (u.toString().length + addedLen > 2000) continue
          u.searchParams.append('keyterm', h)
        }
      }
      return { url: u.toString(), headers: { Authorization: `Token ${key}`, 'Content-Type': mime }, body: bytes, read: readDeepgram }
    }
    case 'elevenlabs': {
      if (!key) return undefined
      const body = audioForm('file', bytes, filename, mime, { model_id: cfg.model ?? 'scribe_v1' })
      return { url: cfg.url ?? 'https://api.elevenlabs.io/v1/speech-to-text', headers: { 'xi-api-key': key }, body, read: readText }
    }
    default: {
      const exhaustive: never = cfg
      return exhaustive
    }
  }
}

function readyKey(cfg: VoiceConfig): { ok: true; key: string | undefined } | { ok: false; error: TranscribeFailure } {
  const key = resolveApiKey(cfg)
  if (cfg.apiKeyEnv && !key) return { ok: false, error: missingKeyError(cfg) }
  return { ok: true, key }
}

type TranscribeOpts = { prefixHints?: readonly string[]; hints?: readonly string[]; timeoutMs?: number }

async function sendTranscription(bytes: Uint8Array, filename: string, contentType: string | null | undefined, cfg: VoiceConfig, opts?: TranscribeOpts): Promise<TranscribeResult> {
  if (!transcriptionEnabled()) return { ok: false, kind: 'unconfigured', error: 'transcription is disabled' }
  const max = transcribeMaxBytes()
  if (bytes.byteLength > max) return { ok: false, kind: 'too_large', error: transcribeTooLargeError(max) }
  const auth = readyKey(cfg)
  if (!auth.ok) return auth.error
  const mime = (contentType ?? '').toLowerCase().split(';')[0].trim() || 'application/octet-stream'
  const req = buildRequest(cfg, new Uint8Array(bytes), filename, mime, auth.key, dedupeHints(opts?.prefixHints, cfg.hints, opts?.hints))
  if (!req) return missingKeyError(cfg)
  try {
    const res = await fetch(req.url, {
      method: 'POST',
      headers: req.headers,
      body: req.body,
      signal: AbortSignal.timeout(opts?.timeoutMs ?? transcribeTimeoutMs()),
    })
    if (!res.ok) return upstreamError(cfg, ` (HTTP ${res.status})`)
    let data: unknown
    try {
      data = await res.json()
    } catch (err) {
      if (err instanceof SyntaxError) return upstreamError(cfg, ': invalid JSON response')
      throw err
    }
    const raw = req.read(data)
    if (typeof raw !== 'string') return upstreamError(cfg, ': unexpected response shape')
    return { ok: true, text: raw.trim() }
  } catch (err) {
    const raw = err instanceof Error && err.name === 'TimeoutError' ? 'timed out' : err instanceof Error ? err.message : 'network error'
    const scrubbed = auth.key
      ? raw.replaceAll(auth.key, '[redacted]').replaceAll(encodeURIComponent(auth.key), '[redacted]')
      : raw
    return upstreamError(cfg, `: ${scrubbed.slice(0, 120)}`)
  }
}

export async function transcribeAudio(bytes: Uint8Array, filename: string, contentType?: string | null, opts?: TranscribeOpts): Promise<TranscribeResult> {
  const cfg = resolveVoiceConfig()
  return cfg ? sendTranscription(bytes, filename, contentType, cfg, opts) : { ok: false, kind: 'unconfigured', error: 'voice transcription is not configured' }
}

/** Transcribe a single audio file via the configured STT provider (or local default). Returns null on any failure. */
export async function transcribeFile(path: string, contentType?: string | null): Promise<string | null> {
  if (!transcriptionEnabled()) return null
  const cfg = resolveVoiceConfig() ?? { provider: 'local', url: DEFAULT_LOCAL_TRANSCRIBE_URL }
  const auth = readyKey(cfg)
  if (!auth.ok) {
    process.stderr.write(`transcription: ${auth.error.error} for ${basename(path)}\n`)
    return null
  }
  // Size check BEFORE reading: the cap must protect daemon memory too, and
  // gateway-reported attachment sizes aren't always present or truthful.
  // Opened without following a link and required to be a plain file with one name: the file may sit in a folder a write-confined specialist can also write
  // (its own inbox), and a link put there must not make the daemon read, and send to the sidecar, a file the specialist may not read.
  let bytes: Buffer<ArrayBuffer>
  try {
    const f = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const st = await f.stat()
      if (!st.isFile() || st.nlink > 1) throw new Error('not a plain file with one name')
      if (st.size > transcribeMaxBytes()) {
        process.stderr.write(
          `transcription: skipping ${basename(path)} — ${(st.size / 1024 / 1024).toFixed(1)}MB exceeds HYDRA_TRANSCRIBE_MAX_BYTES\n`,
        )
        return null
      }
      bytes = await f.readFile()
    } finally { await f.close() }
  } catch (err) {
    process.stderr.write(`transcription: cannot read ${path}: ${err}\n`)
    return null
  }
  const result = await sendTranscription(bytes, basename(path), contentType, cfg)
  if (!result.ok) { process.stderr.write(`transcription: ${result.error} for ${basename(path)}\n`); return null }
  return result.text || null
}

/** An audio file to transcribe: `path` is absent when the file was never saved, which only the platform's own transcript can serve. */
export type AudioInput = Omit<DownloadedFile, 'path' | 'sizeKB'> & Partial<Pick<DownloadedFile, 'path' | 'sizeKB'>>

/**
 * The one per-file step, for every path that delivers audio: the platform's own transcript when it gave a whole one
 * (`platformTranscript`), otherwise the sidecar on the saved file, otherwise none (the attachment passes through). It never waits on the platform.
 * The opt-out and the audio test are `transcribeDownloads`' (the entry both paths use); call this only through it.
 */
export async function transcribeDownload(f: AudioInput): Promise<Transcript | null> {
  const text = f.platformTranscript || (f.path ? await transcribeFile(f.path, f.contentType) : null)
  return text ? { name: f.name, text } : null
}

/**
 * Transcribe every audio file among the downloaded attachments. Non-audio files
 * are ignored. Failures are skipped (logged), never thrown — a flaky sidecar
 * must not block message delivery. Audio files run concurrently.
 */
export async function transcribeDownloads(files: AudioInput[]): Promise<Transcript[]> {
  if (!transcriptionEnabled()) return []
  const audio = files.filter(isAudioFile)
  if (audio.length === 0) return []

  const results = await Promise.all(audio.map(transcribeDownload))
  return results.filter((t): t is Transcript => t !== null)
}
