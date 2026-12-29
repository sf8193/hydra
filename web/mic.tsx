// Dictation button for Chat, Home, and Reply boxes. Hidden unless a hydra has voice configured and the browser can record audio.

import { createContext } from 'preact'
import { useContext, useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks'
import { nowMs } from '../shared/clock.js'
import { MAX_ATTACHMENT_BYTES } from '../shared/constants.js'
import { MAX_VOICE_HINTS, MAX_VOICE_HINT_CHARS, type TranscribeResponse } from '../shared/web-api.js'
import { Refused, Unreachable } from './call.js'
import type { Hydra } from './hydra.js'

const MIMES = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'] as const
const MAX_RECORD_MS = 5 * 60_000, MIN_RECORD_MS = 250, ERROR_CLEAR_MS = 5_000

export type VoiceTarget = { hydra: Hydra; behind: boolean }
const Voice = createContext<VoiceTarget | undefined>(undefined)
export const VoiceProvider = Voice.Provider

export function appendWords(current: string, spoken: string): string {
  const text = spoken.trim()
  if (!text) return current
  if (!current) return text
  return /\s$/.test(current) ? `${current}${text}` : `${current} ${text}`
}

const canRecord = () => typeof navigator !== 'undefined' && !!navigator.mediaDevices?.getUserMedia && typeof MediaRecorder !== 'undefined'
const formatTime = (ms: number) => `${Math.floor(Math.max(0, Math.floor(ms / 1000)) / 60)}:${String(Math.max(0, Math.floor(ms / 1000)) % 60).padStart(2, '0')}`
const keepFocus = (e: MouseEvent) => e.preventDefault()
// Commas delimit the query param list, so names holding one are dropped rather than split.
const uniqueHints = (raw?: readonly string[]) => {
  const seen = new Set<string>(), out: string[] = []
  for (const h of raw ?? []) {
    const s = h.trim(), k = s.toLowerCase()
    if (s && !s.includes(',') && [...s].length <= MAX_VOICE_HINT_CHARS && !seen.has(k)) { seen.add(k); out.push(s) }
    if (out.length === MAX_VOICE_HINTS) break
  }
  return out
}

type MicProps = { onText: (text: string) => void; disabled?: boolean; hints?: readonly string[] }
type MicState = 'idle' | 'recording' | 'transcribing'
type Live = { stream?: MediaStream; rec?: MediaRecorder; chunks: Blob[]; startedAt: number; tick?: ReturnType<typeof setInterval>; cap?: ReturnType<typeof setTimeout>; ac?: AbortController; cancelled: boolean; stopping: boolean }

const MIC_ICON = <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true"><rect x="6.5" y="2.5" width="5" height="8.5" rx="2.5" fill="none" stroke="currentColor" stroke-width="1.7" /><path d="M4 9.5a5 5 0 0 0 10 0M9 14.5v2" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" /></svg>

/** Gated before mounting MicButton so turning voice off unmounts any live recording and runs cleanup immediately. */
export function Mic(props: MicProps) {
  const voice = useContext(Voice)
  return voice && canRecord() ? <MicButton voice={voice} {...props} /> : null
}

function MicButton({ voice, onText, disabled, hints }: MicProps & { voice: VoiceTarget }) {
  const [state, setState] = useState<MicState>('idle')
  const [elapsed, setElapsed] = useState(0)
  const [error, setError] = useState<string>()
  const live = useRef<Live>({ chunks: [], startedAt: 0, cancelled: false, stopping: false })
  const alive = useRef(true), busyStart = useRef(false), errTimer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const onTextRef = useRef(onText), voiceRef = useRef(voice), hintsRef = useRef(hints), disabledRef = useRef(disabled)
  onTextRef.current = onText; voiceRef.current = voice; hintsRef.current = hints; disabledRef.current = disabled

  const showErr = (msg: string) => {
    if (!alive.current) return
    clearTimeout(errTimer.current); setError(msg)
    errTimer.current = setTimeout(() => { if (alive.current) setError(undefined) }, ERROR_CLEAR_MS)
  }
  const clearTimers = (l = live.current) => { clearInterval(l.tick); clearTimeout(l.cap); l.tick = undefined; l.cap = undefined }
  const release = (l = live.current, abort = false) => {
    clearTimers(l)
    if (abort) { l.ac?.abort(); l.ac = undefined }
    if (l.rec) { l.rec.ondataavailable = l.rec.onstop = l.rec.onerror = null; if (l.rec.state !== 'inactive') try { l.rec.stop() } catch {} l.rec = undefined }
    if (l.stream) { for (const t of l.stream.getTracks()) { t.onended = null; t.stop() } l.stream = undefined }
    l.chunks = []
  }

  useEffect(() => { alive.current = true; return () => { alive.current = false; clearTimeout(errTimer.current); release(live.current, true) } }, [])

  const stop = (cancel = false) => {
    const l = live.current
    if (!l.rec) return
    clearTimers(l)
    if (cancel) { l.cancelled = true; release(l); if (alive.current) setState('idle'); return }
    if (l.stopping) return
    if (l.rec.state === 'inactive') { release(l); if (alive.current) setState('idle'); return }
    l.stopping = true
    try { l.rec.stop() } catch { release(l); if (alive.current) setState('idle'); showErr("Couldn't stop recording") }
  }

  useLayoutEffect(() => {
    if (state !== 'recording') return
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !document.querySelector('dialog[open]')) { e.preventDefault(); e.stopPropagation(); stop(true) } }
    document.addEventListener('keydown', onKey, true)
    return () => document.removeEventListener('keydown', onKey, true)
  }, [state])

  const transcribe = async (blob: Blob, mime: string, l: Live) => {
    if (blob.size > MAX_ATTACHMENT_BYTES) { if (alive.current) { setState('idle'); showErr('Recording is over 25 MB') } return }
    const target = voiceRef.current, ac = new AbortController(); l.ac = ac
    const q = new URLSearchParams({ type: mime })
    if (target.behind) {
      q.set('behind', '1')
      const clean = uniqueHints(hintsRef.current)
      if (clean.length) q.set('hints', clean.join(','))
    }
    try {
      const { text } = await target.hydra.call<TranscribeResponse>(`/api/transcribe?${q}`, blob, ac.signal)
      if (alive.current && !ac.signal.aborted && text.trim()) onTextRef.current(text)
    } catch (err) {
      if (!alive.current || ac.signal.aborted) return
      showErr(err instanceof Refused ? err.message : err instanceof Unreachable ? "Can't reach hydra to transcribe" : err instanceof Error ? err.message : 'Transcription failed')
    } finally {
      if (l.ac === ac) l.ac = undefined
      if (alive.current) setState('idle')
    }
  }

  const start = () => {
    if (disabled || state !== 'idle' || busyStart.current) return
    clearTimeout(errTimer.current); setError(undefined); busyStart.current = true
    // Called synchronously inside the tap handler so iOS Safari grants mic access.
    let pending: Promise<MediaStream>
    try { pending = navigator.mediaDevices.getUserMedia({ audio: true }) }
    catch { busyStart.current = false; showErr('Microphone access denied'); return }
    pending.then(stream => {
      busyStart.current = false
      if (!alive.current || disabledRef.current) { stream.getTracks().forEach(t => t.stop()); return }
      const mime = MIMES.find(t => MediaRecorder.isTypeSupported?.(t))
      const l: Live = { stream, chunks: [], startedAt: nowMs(), cancelled: false, stopping: false }
      try {
        const rec = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined)
        l.rec = rec; live.current = l
        rec.ondataavailable = e => { if (e.data.size > 0) l.chunks.push(e.data) }
        rec.onerror = () => { release(l); if (alive.current) setState('idle'); showErr("Couldn't record audio") }
        rec.onstop = () => {
          const dur = nowMs() - l.startedAt, blob = new Blob(l.chunks, { type: rec.mimeType || mime || 'audio/mp4' })
          const type = rec.mimeType || blob.type || 'audio/mp4', cancelled = l.cancelled
          release(l)
          if (!alive.current || cancelled) return
          if (dur < MIN_RECORD_MS || blob.size === 0) { setState('idle'); return }
          setState('transcribing'); void transcribe(blob, type, l)
        }
        for (const t of stream.getTracks()) t.onended = () => { if (live.current === l && !l.cancelled) stop(false) }
        // No timeslice: fragmented MP4 breaks iOS Safari / ffmpeg decoding.
        rec.start()
      } catch { release(l); showErr("Couldn't start recording"); return }
      setElapsed(0); setState('recording')
      l.tick = setInterval(() => { if (alive.current) setElapsed(nowMs() - l.startedAt) }, 1000)
      l.cap = setTimeout(() => stop(false), MAX_RECORD_MS)
    }, () => { busyStart.current = false; showErr('Microphone access denied') })
  }

  return <>
    {error && <span class="mic-err" role="alert" onMouseDown={keepFocus} onClick={() => { clearTimeout(errTimer.current); setError(undefined) }}>{error}</span>}
    <span class="mic-wrap">
      {state === 'recording'
        ? <span class="mic" data-s="rec" role="group" aria-label="Recording">
          <i class="mic-dot" aria-hidden="true" />
          <span class="mic-time">{formatTime(elapsed)}</span>
          <button type="button" class="mic-act" aria-label="Stop recording" onMouseDown={keepFocus} onClick={() => stop(false)}><svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true"><rect x="3" y="3" width="8" height="8" rx="1.5" fill="currentColor" /></svg></button>
          <button type="button" class="mic-act" aria-label="Cancel recording" onMouseDown={keepFocus} onClick={() => stop(true)}><svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true"><path d="M3.5 3.5l7 7M10.5 3.5l-7 7" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" /></svg></button>
        </span>
        : <button type="button" class="mic" data-s={state === 'transcribing' ? 'busy' : undefined} aria-label={state === 'transcribing' ? 'Transcribing…' : 'Dictate'} aria-disabled={disabled || state === 'transcribing' || undefined} onMouseDown={keepFocus} onClick={start}>
          {state === 'transcribing' ? <svg class="mic-spin" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2a6 6 0 1 1-6 6" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" /></svg> : MIC_ICON}
        </button>}
    </span>
  </>
}
