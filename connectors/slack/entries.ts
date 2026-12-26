import { drawsChats } from '../../infra/config.js'
import { slackUnescape } from '../../gateways/slack-buttons.js'
import { scopeKey } from '../../shared/slack-conversation.js'
import type { ConversationEntry } from './conversation-types.js'

// How a conversation is keyed, told apart, and how the Slack message ts in its lists are ordered. Shared by the table and its verbs (intake.ts, delivery.ts, notices.ts).

/** A conversation's key in memory, and a channel's in a cursor, a hold or a noted fact: as they always were for `default`, the app first for any other. */
export const watchKey = (app: string | undefined, channel: string, threadTs: string) => scopeKey(app, channel, threadTs)
export const keyOf = (e: Pick<ConversationEntry, 'app' | 'channel' | 'threadTs'>) => watchKey(e.app, e.channel, e.threadTs)
export const scoped = (app: string | undefined, channel: string) => scopeKey(app, channel)

/** How many owed edits a conversation currently holds. */
export const owedEditCount = (e: Pick<ConversationEntry, 'owedEdits'>): number => e.owedEdits ? Object.keys(e.owedEdits).length : 0
/** Whether a conversation has anything owed (ordinary messages or edits). */
export const hasOwed = (e: Pick<ConversationEntry, 'owed' | 'owedEdits'>): boolean => !!(e.owed?.length || owedEditCount(e))
/** Clear `waitingSince` once no ordinary message remains owed, so a later message starts a fresh wait clock. */
export const clearWaitIfDone = (e: ConversationEntry): void => { if (!e.owed?.length) delete e.waitingSince }

/**
 * Chatter answered by no one: a conversation opened by an untagged message, delivered, nothing owed, no reply under it.
 * It holds no slot in the table (it stays a day only so a late reply follows its binding and a replay is not delivered twice).
 */
export const oneOff = (e: ConversationEntry): boolean => !!e.ambient && !e.owed?.length && !owedEditCount(e) && (e.delivered?.length ?? 0) <= 1

export const TS_RE = /^\d{1,12}\.\d{1,6}$/

/** Slack ts ("1793732224.093059") as a comparable integer. Floats lose the microseconds. */
function tsValue(ts: string): bigint {
  const [sec, frac = ''] = ts.split('.')
  return BigInt(sec || '0') * 1_000_000n + BigInt(frac.padEnd(6, '0').slice(0, 6) || '0')
}
export const cmpTs = (a: string, b: string): number => { const d = tsValue(a) - tsValue(b); return d < 0n ? -1 : d > 0n ? 1 : 0 }

export const DELIVERED_KEEP = 300
export const EDITS_KEEP = 300

export const insertTs = (list: string[] | undefined, ts: string, keep: number): string[] => {
  const out = list ?? []
  if (out.includes(ts)) return out
  out.push(ts)
  out.sort(cmpTs)
  return out.length > keep ? out.slice(out.length - keep) : out
}

/** Notes what was just said in a conversation, where a page shows it: elsewhere no words are kept. `heard`: the people whose messages these were; none for the session's own. */
export const noteTalk = (entry: ConversationEntry, who: string, text: string, at: number, heard: (string | undefined)[] = []): void => {
  if (!drawsChats()) return
  const people = [...new Set([...entry.talk?.people ?? [], ...heard.filter((n): n is string => !!n)])].slice(-8)
  // Slack's markup as words: a link's or channel's label kept, a tag dropped, its entities decoded.
  const plain = slackUnescape(text.replace(/<((?:[@#!]|https?:|mailto:)[^|>]*)(?:\|([^>]*))?>/g, (_, ref: string, label?: string) => label ?? (/^[@!]/.test(ref) ? '' : ref)))
  entry.talk = { who, text: plain.replace(/\s+/g, ' ').trim().slice(0, 200) || (text.trim() ? '(a tag)' : '(a file)'), at, people }
}

/** Record `ts -> editedTs` in a bounded map (keeps the newest `keep` entries by `editedTs`, never regressing an existing `ts`). */
export function insertEdit(map: Record<string, string> | undefined, ts: string, editedTs: string, keep: number): Record<string, string> {
  const out: Record<string, string> = { ...map }
  if (out[ts] && cmpTs(out[ts], editedTs) >= 0) return out
  out[ts] = editedTs
  const pairs = Object.entries(out)
  if (pairs.length <= keep) return out
  pairs.sort((a, b) => cmpTs(a[1], b[1]))
  return Object.fromEntries(pairs.slice(pairs.length - keep))
}

/** Whether `(ts, editedTs)` — or a newer edit of `ts` — has already been delivered in this conversation. */
export const hasDeliveredEdit = (entry: Pick<ConversationEntry, 'edits'>, ts: string, editedTs: string): boolean =>
  !!entry.edits?.[ts] && cmpTs(entry.edits[ts], editedTs) >= 0

/** A message the specialist must not be owed: recorded as seen without being delivered. */
export const markSeen = (entry: ConversationEntry, ts: string): void => { entry.delivered = insertTs(entry.delivered, ts, DELIVERED_KEEP) }
