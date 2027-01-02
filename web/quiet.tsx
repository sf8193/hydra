// Later and Mute: what the operator puts off, and whose alerts are off.

import { useEffect, useRef, useState } from 'preact/hooks'
import { nowDate, nowMs } from '../shared/clock.js'
import { isQuietTime, LATER_MAX_MS } from '../shared/quiet.js'
import type { QuietRequest } from '../shared/web-api.js'
import type { Board } from './board.js'

/** How long "in 2 hours" is. */
const HOUR_MS = 3600_000
const SOON_MS = 2 * HOUR_MS
const STEP_MS = 5 * 60_000
const MIN_LEAD_MS = 60_000
const MORNING = 8
type Mode = 'closed' | 'choices' | 'picking'

const pad = (n: number) => String(n).padStart(2, '0')
const toLocalInput = (ms: number): string => {
  const d = new Date(ms)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}
const defaultPick = () => toLocalInput(Math.ceil((nowMs() + HOUR_MS) / STEP_MS) * STEP_MS)
const validPick = (value: string, now = nowMs()): number | undefined => {
  const ms = Date.parse(value)
  return isQuietTime(ms, now) ? ms : undefined
}

/** The next 8:00 after tonight, this device's time; before 8 it is today's. */
export const morning = (from = nowDate()): number => {
  const d = new Date(from)
  if (d.getHours() >= MORNING) d.setDate(d.getDate() + 1)
  return d.setHours(MORNING, 0, 0, 0)
}
export const clock = (ms: number, from = nowDate()): string => {
  const d = new Date(ms)
  return d.toDateString() === from.toDateString()
    ? d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
    : d.toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' })
}

/** Under a chat's questions. A crash, a login or a dialog cannot be put off, so only questions show it. */
export function Later({ board, thread, asks: only, about, set, letter }: { board: Board; thread: string; /** What the buttons are for, said aloud where several share a screen. */ about?: string; /** Just these questions, by id; absent, all the chat's. */ asks?: readonly string[]; set: (change: QuietRequest) => void; /** The key that presses it. */ letter?: string }) {
  const [mode, setMode] = useState<Mode>('closed')
  const [picked, setPicked] = useState('')
  // Forces a re-render if picked expires while the picker sits open, disabling Set visibly.
  const [, bump] = useState(0)
  const box = useRef<HTMLDivElement>(null)
  const focusFor = useRef<Mode | undefined>(undefined)
  const asks = board.puttableIn(thread, only)
  const asksKey = asks.join('\n')
  const prevKey = useRef(asksKey)
  const until = asks.length ? board.laterIn(thread, only) : undefined
  // An external snooze or changed question closes the picker without stealing focus from elsewhere.
  useEffect(() => { if (!until && prevKey.current === asksKey) return; prevKey.current = asksKey; setMode('closed'); setPicked('') }, [!!until, asksKey])
  const go = (next: Mode) => { if (next !== mode) focusFor.current = next; setMode(next) }
  // Only user actions inside Later move focus to the picker, first choice, or back to Later.
  useEffect(() => {
    if (focusFor.current !== mode) return
    focusFor.current = undefined
    if (mode === 'picking') box.current?.querySelector('input')?.focus()
    else box.current?.querySelector('button')?.focus()
  }, [mode])
  if (!asks.length) return null
  const label = (what: string) => about && `${what}: ${about}`
  const put = (at: number) => { go('closed'); set({ kind: 'snooze', askIds: [asks[0]!, ...asks.slice(1)], until: at }) }
  const submit = () => { const ms = validPick(picked); if (ms !== undefined) put(ms); else bump(n => n + 1) }
  const onKey = (e: KeyboardEvent) => {
    if (e.key !== 'Escape' || mode === 'closed' || document.querySelector('dialog[open], .more > div, [popover]:popover-open')) return
    e.preventDefault(); e.stopPropagation(); go('closed')
  }
  const now = mode === 'picking' ? nowMs() : 0
  const ok = mode === 'picking' && validPick(picked, now) !== undefined
  const snooze = <span class="sm snooze" aria-hidden="true">Snooze:</span>
  return <div class="acts later" role="group" aria-label={label('Snooze') || 'Snooze'} ref={box} onKeyDown={onKey}>
    {until ? <><span class="sm">Later, back {clock(until)}</span><button key="back" class="btn" aria-label={label('Bring back')} onClick={() => put(0)}>Bring back</button></>
      : mode === 'picking' ? <>
        {snooze}
        <input key="at" type="datetime-local" class="later-at" aria-label={label('Remind at') || 'Remind at'} min={toLocalInput(Math.ceil((now + MIN_LEAD_MS) / MIN_LEAD_MS) * MIN_LEAD_MS)} max={toLocalInput(now + LATER_MAX_MS)} value={picked} onInput={e => setPicked(e.currentTarget.value)} onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); submit() } }} />
        <button key="set" class="btn pri" aria-label={label('Set time')} disabled={!ok} onClick={submit}>Set</button>
        <button key="cancel" class="btn" aria-label={label('Cancel')} onClick={() => go('closed')}>Cancel</button>
      </> : mode === 'choices' ? <>
        {snooze}
        <button key="soon" class="btn" aria-label={label('In 2 hours')} onClick={() => put(nowMs() + SOON_MS)}>In 2 hours</button>
        <button key="morning" class="btn" aria-label={label(`Tomorrow ${MORNING}:00`)} onClick={() => put(morning())}>Tomorrow {MORNING}:00</button>
        <button key="pick" class="btn" aria-label={label('Pick time')} onClick={() => { setPicked(defaultPick()); go('picking') }}>Pick time…</button>
      </> : <button key="later" class="btn putoff" aria-label={label('Later')} aria-keyshortcuts={letter} onClick={() => go('choices')}>{letter && <kbd aria-hidden="true">{letter}</kbd>}Later</button>}
  </div>
}

/** A Later in `box` has its date open. */
export const picking = (box: Element): boolean => !!box.querySelector('.later-at')

export const Muted = () => <span class="muted" role="img" aria-label="Alerts off" title="Alerts off">🔕</span>
