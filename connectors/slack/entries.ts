import { slackUnescape } from '../../gateways/slack-buttons.js'
import { scopeKey } from '../../shared/slack-conversation.js'
import type { ConversationEntry } from './conversation-types.js'

// How a conversation is keyed, told apart, and how the Slack message ts in its lists are ordered. Shared by the table and its verbs (intake.ts, delivery.ts, notices.ts).

/** A conversation's key in memory, and a channel's in a cursor, a hold or a noted fact: as they always were for `default`, the app first for any other. */
export const watchKey = (app: string | undefined, channel: string, threadTs: string) => scopeKey(app, channel, threadTs)
export const keyOf = (e: Pick<ConversationEntry, 'app' | 'channel' | 'threadTs'>) => watchKey(e.app, e.channel, e.threadTs)
export const scoped = (app: string | undefined, channel: string) => scopeKey(app, channel)

/**
 * Chatter answered by no one: a conversation opened by an untagged message, delivered, nothing owed, no reply under it.
 * It holds no slot in the table (it stays a day only so a late reply follows its binding and a replay is not delivered twice).
 */
export const oneOff = (e: ConversationEntry): boolean => !!e.ambient && !e.owed?.length && (e.delivered?.length ?? 0) <= 1

export const TS_RE = /^\d{1,12}\.\d{1,6}$/

/** Slack ts ("1793732224.093059") as a comparable integer. Floats lose the microseconds. */
function tsValue(ts: string): bigint {
  const [sec, frac = ''] = ts.split('.')
  return BigInt(sec || '0') * 1_000_000n + BigInt(frac.padEnd(6, '0').slice(0, 6) || '0')
}
export const cmpTs = (a: string, b: string): number => { const d = tsValue(a) - tsValue(b); return d < 0n ? -1 : d > 0n ? 1 : 0 }

export const DELIVERED_KEEP = 300

export const insertTs = (list: string[] | undefined, ts: string, keep: number): string[] => {
  const out = list ?? []
  if (out.includes(ts)) return out
  out.push(ts)
  out.sort(cmpTs)
  return out.length > keep ? out.slice(out.length - keep) : out
}

/** Notes what was just said in a conversation. `heard`: the people whose messages these were; none for the session's own. */
export const noteTalk = (entry: ConversationEntry, who: string, text: string, at: number, heard: (string | undefined)[] = []): void => {
  const people = [...new Set([...entry.talk?.people ?? [], ...heard.filter((n): n is string => !!n)])].slice(-8)
  // Slack's markup as words: a link's or channel's label kept, a tag dropped, its entities decoded.
  const plain = slackUnescape(text.replace(/<((?:[@#!]|https?:|mailto:)[^|>]*)(?:\|([^>]*))?>/g, (_, ref: string, label?: string) => label ?? (/^[@!]/.test(ref) ? '' : ref)))
  entry.talk = { who, text: plain.replace(/\s+/g, ' ').trim().slice(0, 200) || (text.trim() ? '(a tag)' : '(a file)'), at, people }
}

/** A message the specialist must not be owed: recorded as seen without being delivered. */
export const markSeen = (entry: ConversationEntry, ts: string): void => { entry.delivered = insertTs(entry.delivered, ts, DELIVERED_KEEP) }
