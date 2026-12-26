// What is typed into a terminal: which keys go, and sending them one request at a time, in the order typed.

import type { KeyName, KeysRequest } from '../shared/web-api.js'

const NAMED: Record<string, KeyName> = { ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right', Enter: 'Enter', Escape: 'Escape', Tab: 'Tab', Backspace: 'Backspace' }

export type Pressed = { key: string; ctrlKey: boolean; metaKey: boolean; altKey: boolean; shiftKey: boolean; isComposing: boolean }

/**
 * What a key press types; undefined leaves it to the browser. Cmd and Ctrl stay the browser's, so Ctrl+C and Ctrl+D, which can quit the
 * session, never go (Ctrl with Alt is AltGr, which types a character). Shift+Tab is the keyboard's way out.
 */
export function typed(e: Pressed): { text: string } | { key: KeyName } | undefined {
  if (e.isComposing || e.metaKey || (e.ctrlKey && !e.altKey) || (e.key === 'Tab' && e.shiftKey)) return undefined
  if (Object.hasOwn(NAMED, e.key)) return { key: NAMED[e.key]! }
  // A named key ("Shift", "F5") is longer than the one character a typing key gives.
  return [...e.key].length === 1 ? { text: e.key } : undefined
}

/**
 * One request is out at a time, and characters typed meanwhile join into the next. A failure drops everything waiting, and nothing is
 * sent again by itself: a late key on a changed screen can do harm.
 */
export function keyQueue(send: (req: KeysRequest) => Promise<unknown>, sent: () => void, failed: (err: Error) => void) {
  let waiting: { req: KeysRequest; joins: boolean }[] = [], out = false
  const next = () => {
    const first = out ? undefined : waiting.shift()
    if (!first) return
    out = true
    void send(first.req)
      .then(sent, (err: Error) => { waiting = []; failed(err) })
      .finally(() => { out = false; next() })
  }
  /** `joins`: typed characters, which may share a request; a paste goes by itself. */
  return (req: KeysRequest, joins = false) => {
    const last = waiting.at(-1)
    if (joins && last?.joins && last.req.session === req.session && 'text' in last.req && 'text' in req) last.req = { ...last.req, text: last.req.text + req.text }
    else waiting.push({ req, joins })
    next()
  }
}
