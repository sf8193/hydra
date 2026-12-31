// Later and Mute: what the operator puts off, and whose alerts are off.

import { useEffect, useRef, useState } from 'preact/hooks'
import { nowDate, nowMs } from '../shared/clock.js'
import { LATER_MAX_MS } from '../shared/quiet.js'
import type { QuietRequest } from '../shared/web-api.js'
import type { Board } from './board.js'

/** How long "in 2 hours" is. */
const SOON_MS = 2 * 3600_000
const HOUR_MS = 3600_000
const STEP_MS = 5 * 60_000
const MORNING = 8
type Mode = 'closed' | 'choices' | 'picking'

const pad = (n: number) => String(n).padStart(2, '0')
const toLocalInput = (ms: number): string => {
  const d = new Date(ms)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}
const defaultPick = (now = nowMs()) => toLocalInput(Math.ceil((now + HOUR_MS) / STEP_MS) * STEP_MS)
const validPick = (value: string, now = nowMs()): number | undefined => {
  const ms = Date.parse(value)
  return Number.isFinite(ms) && ms > now && ms <= now + LATER_MAX_MS ? ms : undefined
}

/** The next 8:00 after tonight, this device's time; before 8 it is today's. */
export const morning = (from = nowDate()): number => {
  const d = new Date(from)
  if (d.getHours() >= MORNING) d.setDate(d.getDate() + 1)
  return d.setHours(MORNING, 0, 0, 0)
}
export const clock = (ms: number): string => {
  const d = new Date(ms)
  return d.toDateString() === nowDate().toDateString()
    ? d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
    : d.toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' })
}

/** Under a chat's questions. A crash, a login or a dialog cannot be put off, so only questions show it. */
export function Later({ board, thread, asks: only, about, set, letter }: { board: Board; thread: string; /** What the buttons are for, said aloud where several share a screen. */ about?: string; /** Just these questions; absent, all the chat's. */ asks?: readonly string[]; set: (change: QuietRequest) => void; /** The key that presses it. */ letter?: string }) {
  const [mode, setMode] = useState<Mode>('closed')
  const [picked, setPicked] = useState('')
  const box = useRef<HTMLDivElement>(null)
  const wasOpen = useRef(false)
  const asks = board.puttableIn(thread, only)
  const until = asks.length ? board.laterIn(thread, only) : undefined
  // A question snoozed elsewhere closes the picker cleanly.
  useEffect(() => { if (until) setMode('closed') }, [!!until])
  // The button pressed is gone: a keyboard moves to the picker, first choice, or back to Later.
  useEffect(() => {
    if (mode === 'picking') box.current?.querySelector('input')?.focus()
    else if (mode === 'choices' || wasOpen.current) box.current?.querySelector('button')?.focus()
    wasOpen.current = mode !== 'closed'
  }, [mode])
  if (!asks.length) return null
  const label = (what: string) => about ? `${what}: ${about}` : what
  const put = (at: number) => { setMode('closed'); set({ kind: 'later', thread, asks, until: at }) }
  const submit = () => { const ms = validPick(picked); if (ms !== undefined) put(ms) }
  const onKey = (e: KeyboardEvent) => {
    if (e.key !== 'Escape' || mode === 'closed' || document.querySelector('dialog[open]')) return
    e.preventDefault(); e.stopPropagation(); setMode('closed')
  }
  const now = mode === 'picking' ? nowMs() : 0
  const ok = mode === 'picking' && validPick(picked, now) !== undefined
  return <div class="acts later" ref={box} onKeyDown={onKey}>
    {until ? <><span class="sm">Later, back {clock(until)}</span><button key="back" class="btn" aria-label={about && label('Bring back')} onClick={() => put(0)}>Bring back</button></>
      : mode === 'picking' ? <>
        <input key="at" type="datetime-local" class="later-at" aria-label={label('Remind at')} min={toLocalInput(now + 60_000)} max={toLocalInput(now + LATER_MAX_MS)} value={picked} onInput={e => setPicked(e.currentTarget.value)} onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); submit() } }} />
        <button key="set" class="btn pri" aria-label={about && label('Set time')} disabled={!ok} onClick={submit}>Set</button>
        <button key="cancel" class="btn" aria-label={about && label('Cancel')} onClick={() => setMode('closed')}>Cancel</button>
      </> : mode === 'choices' ? <>
        <button key="soon" class="btn" aria-label={about && label('In 2 hours')} onClick={() => put(nowMs() + SOON_MS)}>In 2 hours</button>
        <button key="morning" class="btn" aria-label={about && label(`Tomorrow ${MORNING}:00`)} onClick={() => put(morning())}>Tomorrow {MORNING}:00</button>
        <button key="pick" class="btn" aria-label={about && label('Pick time')} onClick={() => { setPicked(defaultPick()); setMode('picking') }}>Pick time…</button>
      </> : <button key="later" class="btn putoff" aria-label={about && label('Later')} aria-keyshortcuts={letter} onClick={() => setMode('choices')}>{letter && <kbd aria-hidden="true">{letter}</kbd>}Later</button>}
  </div>
}

export const Muted = () => <span class="muted" role="img" aria-label="Alerts off" title="Alerts off">🔕</span>
