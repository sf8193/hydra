// Typing into a session's terminal: the `keys` command, and the web page's keys. A paused session takes neither.

import type { TmuxKeyAction } from '../engines/engine-adapter.js'
import type { InboundMessage } from '../gateways/gateway.js'
import { gateway } from '../infra/config.js'
import { tmuxExitedWithStatus } from '../infra/tmux.js'
import { ownerHoldsOf, registry, type SessionInfo } from '../sessions/registry.js'
import type { InteractAction } from '../shared/host-protocol.js'
import { MAX_PRESSES } from '../shared/constants.js'
import type { KeyName, KeysRequest } from '../shared/web-api.js'
import { resolveTmuxKey, TMUX_KEY_MAP } from './command-patterns.js'
import { handlePeekIntercept } from './commands/thread.js'
import { NO_MAIN_TIME, running } from './web-panel.js'

/** Runs `keys <raw>` for the thread's session; undefined when there is nothing to type, and the message is an ordinary one. */
export function keysCommand(msg: InboundMessage, info: SessionInfo, raw: string): Promise<void> | undefined {
  if (info.paused) {
    void gateway.react(msg.channelId, msg.id, '⏸').catch(() => {})
    return Promise.resolve()
  }
  // Collapse multiline to single line — CC slash commands are single-line
  const text = raw.replace(/\n/g, ' ').trim()
  return text ? typeLine(msg, info, text) : undefined
}

/** The session may have forgotten its thread's holds (a `/clear`): its next message brings them again (bridge-transport deliverToAdapter). */
function holdsForgotten(info: SessionInfo): void {
  if (!ownerHoldsOf(info)?.length) return
  info.holdsUntold = true
  registry.debouncedPersist()
}

/** A line as `keys` reads it: all key names are pressed; other text is typed and entered, a last word naming a key pressed instead. */
async function typeLine(msg: InboundMessage, info: SessionInfo, text: string): Promise<void> {
  try {
    const adapter = info.adapter
    const target = adapter.surface(info)
    if (target === null) throw new Error(`interactive surface is unavailable`)
    const tokens = text.split(/\s+/)
    const resolved = tokens.map(resolveTmuxKey)
    const allKeyNames = resolved.every((r): r is string => r !== null)
    let action: TmuxKeyAction = allKeyNames
      ? { target, mode: 'raw', keys: resolved }
      : { target, mode: 'literal', text }
    // Trailing key detection: if the last token is a recognized key
    // name (e.g. "enter", "escape"), split it off so it's sent as a
    // key press rather than typed literally.
    if (!allKeyNames && tokens.length > 1) {
      const lastToken = tokens[tokens.length - 1]
      const trailingKey = TMUX_KEY_MAP.get(lastToken.toLowerCase())
      if (trailingKey) {
        action = { target, mode: 'literal', text: tokens.slice(0, -1).join(' '), trailingKey }
      }
    }
    const keyOpts = allKeyNames
      ? { raw: true }
      : action.mode === 'literal' && 'trailingKey' in action ? { trailingKey: action.trailingKey } : undefined
    const keyText = allKeyNames ? resolved.join(' ') : (action.mode === 'literal' ? action.text ?? text : text)
    const result = await adapter.sendKeys(info, keyText, keyOpts)
    if (!allKeyNames && /^\/clear(?:\s|$)/.test(keyText.trim())) holdsForgotten(info)
    if (result.queued) {
      void gateway.react(msg.channelId, msg.id, '⏳').catch(() => {})
      process.stderr.write(`daemon: queued keys for ${info.tmuxName}: ${text.slice(0, 100)}\n`)
    } else {
      void gateway.react(msg.channelId, msg.id, '⌨️').catch(() => {})
      process.stderr.write(`daemon: sent keys to ${info.tmuxName}: ${text.slice(0, 100)}\n`)
      setTimeout(() => { void handlePeekIntercept(msg) }, 1000)
    }
  } catch (err) {
    void gateway.react(msg.channelId, msg.id, '❌').catch(() => {})
    process.stderr.write(`daemon: sending keys failed for ${info.tmuxName}: ${err instanceof Error ? err.message : err}\n`)
  }
}

/** Each key the page may name, as tmux names it. */
const KEYS: Record<KeyName, string> = { Up: 'Up', Down: 'Down', Left: 'Left', Right: 'Right', Enter: 'Enter', Escape: 'Escape', Tab: 'Tab', Backspace: 'BSpace' }
/** Far above what a person pastes; past a few thousand bytes more, tmux refuses the command line. */
const MAX_TEXT_BYTES = 8 * 1024
// An Escape inside a paste could end it early and run the rest as keys; Ctrl+C and Ctrl+D can quit the session.
const CONTROL = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/

/** A request body as keys, or undefined: the session, and one of text or a named key, perhaps repeated. */
export function keysRequest(body: unknown): KeysRequest | undefined {
  const { session, text, key, times } = (body ?? {}) as Record<string, unknown>
  if (typeof session !== 'string') return undefined
  if (typeof text === 'string' && text && key === undefined && times === undefined) return { session, text }
  if (typeof key !== 'string' || !Object.hasOwn(KEYS, key) || text !== undefined) return undefined
  if (times === undefined) return { session, key: key as KeyName }
  return Number.isInteger(times) && (times as number) >= 1 && (times as number) <= MAX_PRESSES ? { session, key: key as KeyName, times: times as number } : undefined
}

function action(req: KeysRequest): InteractAction | { refused: string } {
  if ('key' in req) return { kind: 'keys', keys: [...(req.times ? ['-N', String(req.times)] : []), KEYS[req.key]] }
  const text = req.text.replace(/\r\n/g, '\n')
  if (CONTROL.test(text)) return { refused: 'the text holds a control character, so nothing was typed' }
  if (Buffer.byteLength(text) > MAX_TEXT_BYTES) return { refused: `the text is over ${MAX_TEXT_BYTES / 1024} KB, so nothing was typed` }
  // Typed line by line, a newline would submit early, so it goes as one paste, bracketed where the pane asked (the engines' input boxes do).
  if (text.includes('\n')) return { kind: 'paste', text }
  // tmux reads a trailing ";" as the end of its own command unless a backslash precedes it.
  return { kind: 'keys', keys: ['-l', '--', text.replace(/;$/, '\\;')] }
}

/** Types the page's keys into the session whose screen it showed, with no Enter added; a string says why it did not, or may not have. */
export async function typeKeys(thread: string, req: KeysRequest): Promise<string | undefined> {
  const at = running(thread)
  if (at && at.id === undefined) return `${NO_MAIN_TIME}, so nothing was typed`
  if (!at || at.id !== req.session) return 'that session is no longer the one running here, so nothing was typed'
  if (at.paused) return 'the session is paused, so nothing was typed'
  const what = action(req)
  if ('refused' in what) return what.refused
  let unsure: string | undefined
  try {
    // Nothing is awaited between the check above and this: the host queues writes to one pane in the order they arrive.
    await at.host.interact(at.pane, what)
  } catch (err) {
    process.stderr.write(`daemon: web keys to ${at.pane.tmuxName}: ${err instanceof Error ? err.message : err}\n`)
    if (tmuxExitedWithStatus(err)) return 'tmux refused the keys, so nothing was typed'
    unsure = 'no answer from the terminal: the keys may or may not have gone in'
  }
  // The page sends each key as it is typed, so no request holds a whole `/clear`: any line entered may be one. Not needed where delivery
  // watches the conversation id (`currentConversationId`).
  const info = registry.get(req.session)
  if (info && 'key' in req && req.key === 'Enter' && !info.adapter.currentConversationId) holdsForgotten(info)
  return unsure
}
