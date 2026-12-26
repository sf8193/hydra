// What is typed into a terminal: which keys go, and sending them one request at a time, in the order typed.

import { nowMs } from '../shared/clock.js'
import type { KeyName, KeysRequest } from '../shared/web-api.js'
import { Refused, request, type Url } from './call.js'

/** Keys unanswered for this long are called unsure. */
const KEYS_TIMEOUT_MS = 15_000
/** After a failure, keys still coming are dropped until this long passes without one: a fast typist has not seen it yet. */
const PAUSE_MS = 1000
/** The most presses of one key hydra takes in a request. */
const MAX_TIMES = 100

const NAMED: Record<string, KeyName> = { ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right', Enter: 'Enter', Escape: 'Escape', Tab: 'Tab', Backspace: 'Backspace' }

export type Pressed = { key: string; ctrlKey: boolean; metaKey: boolean; altKey: boolean; shiftKey: boolean; isComposing: boolean }

/**
 * What a key press types; undefined leaves it to the browser. Cmd and Ctrl stay the browser's, so Ctrl+C and Ctrl+D, which can quit the
 * session, never go (Ctrl with Alt is AltGr, which types a character). Shift+Tab is the keyboard's way out. Alt with a named key is the
 * browser's (Alt+Left goes back), and Shift+Enter is not sent: as a plain Enter it would submit a half-written prompt.
 */
export function typed(e: Pressed): { text: string } | { key: KeyName } | undefined {
  if (e.isComposing || e.metaKey || (e.ctrlKey && !e.altKey) || (e.key === 'Tab' && e.shiftKey)) return undefined
  if (Object.hasOwn(NAMED, e.key)) return e.altKey || (e.shiftKey && e.key === 'Enter') ? undefined : { key: NAMED[e.key]! }
  // A named key ("Shift", "F5") is longer than the one character a typing key gives.
  return [...e.key].length === 1 ? { text: e.key } : undefined
}

/**
 * The keys of one chat's terminal, kept while the page is open, whatever is on screen: one queue, so what was typed goes in order, and a
 * failure is still told on return. One request is out at a time; characters typed meanwhile, or repeats of one named key (a held key), join
 * into the next. A failure drops
 * everything waiting and nothing is sent again by itself: a late key on a changed screen can do harm.
 */
function queue(url: Url) {
  /** `quietFrom`: when a failure, or a typed key dropped since, began the hold; 0 with none. */
  let waiting: { req: KeysRequest; joins: boolean }[] = [], out = false, quietFrom = 0
  const watchers = new Set<() => void>()
  const next = () => {
    const first = out ? undefined : waiting.shift()
    if (!first) return
    out = true
    const ctl = new AbortController()
    const late = setTimeout(() => ctl.abort(), KEYS_TIMEOUT_MS)
    void request(url, first.req, ctl.signal)
      .then(() => { keys.lost = undefined }, (err: Error) => {
        waiting = []
        quietFrom = nowMs()
        // Hydra's own words, which say whether the keys went in; with no answer, nobody knows.
        keys.lost = err instanceof Refused ? err.message : 'The keys may not have gone in; look at the screen.'
      })
      .finally(() => { clearTimeout(late); out = false; watchers.forEach(told => told()); next() })
  }
  const keys = {
    /** Why the last keys did not, or may not have, gone in; it stays until some do. */
    lost: undefined as string | undefined,
    /** The operator acted on purpose (a click, a paste): keys go in again. */
    resume: () => { quietFrom = 0 },
    /** A key or a button. `joins`: typed characters, which may share a request. A tap is on purpose, so a dropped one adds no wait. */
    press: (req: KeysRequest, joins = false, tap = false) => {
      if (nowMs() - quietFrom < PAUSE_MS) { if (!tap) quietFrom = nowMs(); return }
      const last = waiting.at(-1)
      const was = last?.req.session === req.session ? last.req : undefined
      if (joins && last?.joins && was && 'text' in was && 'text' in req) last.req = { ...was, text: was.text + req.text }
      else if (was && 'key' in was && 'key' in req && was.key === req.key && (was.times ?? 1) < MAX_TIMES) last!.req = { ...was, times: (was.times ?? 1) + 1 }
      else waiting.push({ req, joins })
      next()
    },
    /** `told` after every answer. */
    watch: (told: () => void) => { watchers.add(told); return () => { watchers.delete(told) } },
  }
  return keys
}

const queues = new Map<Url, ReturnType<typeof queue>>()
export const terminalKeys = (url: Url) => queues.get(url) ?? queues.set(url, queue(url)).get(url)!
