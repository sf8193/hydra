// Who sent a message to a Codex session. Its rollout keeps only the text, so the adapter writes the sender into it and the chat reader
// (codex-chat.ts) believes nothing else.

import { authorOf } from './claude-chat.js'

const TAG = 'hydra-message'
/** No text can open or close the mark by spelling it. */
export const escape = (text: string): string => text.replace(/<(\/?)hydra-message/gi, '<\\$1hydra-message')
const attr = (value: string): string => value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('>', '&gt;').replaceAll('\n', ' ')
const plain = (value: string): string => value.replaceAll('&gt;', '>').replaceAll('&quot;', '"').replaceAll('&amp;', '&')

/** The text as Codex gets it: marked with its sender when a person or a session wrote it, so hydra's own notices stay bare. */
export function markForCodex(text: string, meta: Record<string, string> = {}): string {
  if (!authorOf(meta)) return escape(text)
  const kept = ['operator', 'user', 'user_id', 'initiator', 'reaction', 'chat_id', 'message_id', 'ts', 'downloaded_files']
  const attrs = kept.flatMap(k => (meta[k] ? [` ${k}="${attr(meta[k]!)}"`] : [])).join('')
  return `<${TAG}${attrs}>\n${escape(text)}\n</${TAG}>`
}

/** The last mark in an item: what rides ahead of it (kept-back PR notices) and after it (reply and attachment lines) is hydra's. */
export function readMark(sent: string): { meta: Record<string, string>; text: string } | null {
  const from = sent.lastIndexOf(`<${TAG} `)
  const found = from < 0 ? null : /^<hydra-message((?: [\w]+="[^"]*")*)>\n([\s\S]*?)\n<\/hydra-message>/.exec(sent.slice(from))
  return found && { meta: Object.fromEntries([...found[1]!.matchAll(/(\w+)="([^"]*)"/g)].map(m => [m[1]!, plain(m[2]!)])), text: found[2]! }
}
