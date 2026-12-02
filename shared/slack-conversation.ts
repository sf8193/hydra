// A Slack conversation's identity: the app that heard it, the channel, and the thread. A leaf: no daemon, no Bolt.
// The format is documented once, in docs/slack-connector.md ("Conversations and replies, per app").

import { DEFAULT_SLACK_APP } from '../config/types.js'

/** A thread's ts, or a DM's top level (below). */
export const THREAD_TS = /^\d{1,12}\.\d{1,6}$/

/**
 * A DM's top level, or a `messages = "all"` place's untagged top-level messages, is one conversation, under this ts.
 * Never a real ts: it must not reach a Slack API call or the guard.
 */
export const TOP_LEVEL = '0.000000'

export type ConversationRef = { app?: string; channel: string; threadTs: string }

/** The app an entry or conversation went through; absent is `default`. */
export const appOfEntry = (e: { app?: string }): string => e.app ?? DEFAULT_SLACK_APP

/** The app id, then `sep`, for any app but `default`; nothing for `default`, so its keys are what they always were. */
export const appPrefix = (app: string | undefined, sep: string): string => (app ?? DEFAULT_SLACK_APP) === DEFAULT_SLACK_APP ? '' : `${app}${sep}`

/** A key for something of one app: `channel:ts` for `default`, `app:channel:ts` for any other. The one place that spells it. */
export const scopeKey = (app: string | undefined, ...parts: string[]): string => appPrefix(app, ':') + parts.join(':')

/** `scopeKey` read back: the app (absent for `default`) and the rest. An app id is lowercase and a channel id uppercase, so the first part tells them apart. */
export function unscopeKey(key: string): { app?: string; rest: string } {
  const m = key.match(/^([a-z][a-z0-9_-]{0,34}):(.*)$/s)
  return m ? { app: m[1], rest: m[2] } : { rest: key }
}

/** A conversation's id, as `hydra conversations`, the guard, `reply` and `bind_conversation` name it. */
export const conversationId = (e: ConversationRef): string =>
  `slack:${appPrefix(e.app, ':')}${e.channel}${e.threadTs === TOP_LEVEL ? '' : `:${e.threadTs}`}`

const CONVERSATION_RE = /^slack:(?:([a-z][a-z0-9_-]{0,34}):)?([CGD][A-Z0-9]+)(?::(\d{1,12}\.\d{1,6}))?$/

export const CONVERSATION_FORMAT = 'slack:<channel id>[:<thread ts>], with the app first outside `default` (slack:<app>:<channel id>[:<thread ts>]), e.g. slack:C0ABC:1793732224.093059 or slack:sales:C0ABC:1793732224.093059'

/**
 * Whether a value names a Slack conversation (`slack:…`) rather than a session target (`main`, `specialist:<name>`, `thread:<id>`): `hydra deliver
 * --to` reads it so. Its prefix only: a malformed conversation still answers true, and `parseConversation` then refuses it with the form it needs.
 */
export const namesConversation = (value: string): boolean => value.trim().startsWith('slack:')

/**
 * A conversation id as `hydra conversations` prints it. `app` is left out for `default`, as a stored entry leaves it out:
 * the old form (no app) and `slack:default:C0ABC` are the same conversation.
 */
export function parseConversation(raw: unknown): { app?: string; channel: string; threadTs: string } {
  const m = typeof raw === 'string' ? raw.trim().match(CONVERSATION_RE) : null
  if (!m) throw new Error(`conversation must look like ${CONVERSATION_FORMAT}, as hydra conversations prints it`)
  const [, app, channel, ts] = m
  if (ts && !THREAD_TS.test(ts)) throw new Error('thread ts must look like 1793732224.093059')
  return { ...(app && app !== DEFAULT_SLACK_APP && { app }), channel, threadTs: ts ? ts.replace(/\.(\d+)$/, (_, f: string) => `.${f.padEnd(6, '0')}`) : TOP_LEVEL }
}

/** A Slack archive link: the channel; with `ts`, that message; with `threadTs`, opened in that thread. */
export const archiveUrl = (base: string, channel: string, ts?: string, threadTs?: string): string =>
  `${base}/archives/${channel}${ts === undefined ? '' : `/p${ts.replace('.', '')}`}${threadTs === undefined ? '' : `?thread_ts=${threadTs}`}`

/**
 * An archive link read back: its channel; as a message link (`message`), also its ts, and its `?thread_ts` when it has one (a reply inside a
 * thread: the thread's conversation is `conversationId({ channel, threadTs })`). A link is what Slack writes: `https`, a slack.com host
 * (Enterprise Grid's `<org>.enterprise.slack.com` included), `/archives/<channel>`, and for a message `/p` + the ts's ten and six digits with
 * the dot dropped, then an optional query or fragment. A message link is read whole: anything else, a link inside another URL included, is none.
 * A channel link is read by its start (`https://<host>.slack.com/archives/<channel>`) and ignores what follows.
 */
export function parseArchiveUrl(url: string, message: true): { channel: string; ts: string; threadTs?: string } | undefined
export function parseArchiveUrl(url: string, message?: false): { channel: string } | undefined
export function parseArchiveUrl(url: string, message?: boolean): { channel: string; ts?: string; threadTs?: string } | undefined {
  const m = url.trim().match(message ? /^https:\/\/[\w.-]+\.slack\.com\/archives\/([A-Z0-9]+)\/p(\d{10})(\d{6})(?:[?#].*)?$/ : /^https:\/\/[\w.-]+\.slack\.com\/archives\/([A-Z0-9]+)/)
  if (!m) return undefined
  // Slack writes `thread_ts` as the parent's ts, in the same dotted form `parseConversation` reads; any other value is ignored, not trusted.
  const threadTs = message ? url.split('#')[0].match(/\?(?:[^&]*&)*thread_ts=(\d{1,12}\.\d{1,6})(?=&|\s*$)/)?.[1] : undefined
  return { channel: m[1], ...(m[2] && { ts: `${m[2]}.${m[3]}` }), ...(threadTs && { threadTs }) }
}
