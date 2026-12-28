// Who sent a message to a Codex session. Its rollout keeps only the text, so the adapter writes the sender into it and the chat reader
// (codex-chat.ts) believes nothing else.

import { drawsChats } from '../infra/config.js'
import { latestStatusEnabled } from '../infra/hydra-config.js'
import { attributes, messageOf } from './claude-chat.js'

const TAG = 'hydra-message'
/** Who reads the mark: a chat hydra draws, and `[threads] latest_status`, which must know a person's turn from news. */
const marks = (): boolean => drawsChats() || latestStatusEnabled()
/** No text can open or close the mark by spelling it. As written where nothing reads the mark. */
export const escape = (text: string): string => marks() ? text.replace(/<(\/?)hydra-message/gi, '<\\$1hydra-message') : text
const attr = (value: string): string => value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('>', '&gt;').replaceAll('\n', ' ')

/** The text as Codex gets it: where the mark is read, marked with its sender when a person or a session wrote it, so hydra's own notices stay bare. */
export function markForCodex(text: string, meta: Record<string, string> = {}): string {
  // Ids and times are filled in by the reader when a delivery has none, as here.
  if (!marks() || !messageOf(meta, text, '-', '-')) return escape(text)
  const kept = ['operator', 'user', 'user_id', 'initiator', 'reaction', 'chat_id', 'message_id', 'ts', 'sent_from', 'downloaded_files']
  const attrs = kept.flatMap(k => (meta[k] ? [` ${k}="${attr(meta[k]!)}"`] : [])).join('')
  return `<${TAG}${attrs}>\n${escape(text)}\n</${TAG}>`
}

/** The last mark in an item: what rides ahead of it (kept-back PR notices) and after it (reply and attachment lines) is hydra's. */
export function readMark(sent: string): { meta: Record<string, string>; text: string } | null {
  const from = sent.lastIndexOf(`<${TAG} `)
  const found = from < 0 ? null : /^<hydra-message((?: [\w]+="[^"]*")*)>\n([\s\S]*?)\n<\/hydra-message>/.exec(sent.slice(from))
  return found && { meta: attributes(found[1]!), text: found[2]! }
}
