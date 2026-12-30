// Later and Mute: what the operator puts off, and whose alerts are off.

import { useEffect, useRef, useState } from 'preact/hooks'
import { nowDate, nowMs } from '../shared/clock.js'
import type { QuietRequest } from '../shared/web-api.js'
import type { Board } from './board.js'

/** How long "in 2 hours" is. */
const SOON_MS = 2 * 3600_000
const MORNING = 8

/** The next 8:00 after tonight, this device's time; before 8 it is today's. */
export const morning = (from = nowDate()): number => {
  const d = new Date(from)
  if (d.getHours() >= MORNING) d.setDate(d.getDate() + 1)
  return d.setHours(MORNING, 0, 0, 0)
}
export const clock = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })

/** Under a chat's questions. A crash, a login or a dialog cannot be put off, so only questions show it. */
export function Later({ board, thread, asks: only, about, set, letter }: { board: Board; thread: string; /** What the buttons are for, said aloud where several share a screen. */ about?: string; /** Just these questions; absent, all the chat's. */ asks?: readonly string[]; set: (change: QuietRequest) => void; /** The key that presses it. */ letter?: string }) {
  const [choosing, setChoosing] = useState(false)
  const box = useRef<HTMLDivElement>(null)
  // The button pressed is gone: a keyboard goes on from the first choice.
  useEffect(() => { if (choosing) box.current!.querySelector('button')!.focus() }, [choosing])
  const asks = board.puttableIn(thread, only)
  if (!asks.length) return null
  const until = board.laterIn(thread, only)
  const put = (at: number) => { setChoosing(false); set({ kind: 'later', thread, asks, until: at }) }
  return <div class="acts later" ref={box}>
    {until ? <><span class="sm">Later, back {clock(until)}</span><button class="btn" aria-label={about && `Bring back: ${about}`} onClick={() => put(0)}>Bring back</button></>
      : choosing ? <><button class="btn" aria-label={about && `In 2 hours: ${about}`} onClick={() => put(nowMs() + SOON_MS)}>In 2 hours</button><button class="btn" aria-label={about && `Tomorrow ${MORNING}:00: ${about}`} onClick={() => put(morning())}>Tomorrow {MORNING}:00</button></>
        : <button class="btn putoff" aria-label={about && `Later: ${about}`} aria-keyshortcuts={letter} onClick={() => setChoosing(true)}>{letter && <kbd aria-hidden="true">{letter}</kbd>}Later</button>}
  </div>
}

export const Muted = () => <span class="muted" role="img" aria-label="Alerts off" title="Alerts off">🔕</span>
