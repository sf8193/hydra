// A Slack post sent with an idempotency key lands once. The key is the caller's own, opaque to hydra (e.g. `td:BOTS-113:v2`): hydra keeps only the mechanism.
// Where the first message landed is stored (infra/idempotency.ts) the moment Slack accepts it, and the key rides in that message's Slack metadata,
// so a repeat into a thread after hydra lost its store (a crash between Slack's answer and the write) still finds it there before posting again.
// A top-level post is not searched for: with no stored entry it posts (keys insure retries, and a channel's history is no place to scan).
import { postedReply, recordPostedReply, type PostedReply } from '../../infra/idempotency.js'
import { archiveUrl } from '../../shared/slack-conversation.js'
import type { SlackApi, RawMessage } from './catchup.js'

/** The metadata event a keyed post carries: `{ key }` in its payload. Anyone reading the thread with include_all_metadata sees it. */
export const IDEM_EVENT = 'hydra_idem'
const KEY_MAX = 200
/** Pages of a thread read for a key (200 messages each). */
const SEARCH_PAGES = 5

/** The Slack metadata of a keyed post's first message. */
export const idemMetadata = (key: string) => ({ event_type: IDEM_EVENT, event_payload: { key } })

/** A key as the caller gave it, or why it cannot be one. Nothing has been posted when this throws. */
export function checkKey(key: unknown): string {
  if (typeof key !== 'string' || !key.trim() || key !== key.trim() || /[\r\n]/.test(key) || key.length > KEY_MAX) throw new Error(`nothing was posted: idempotency_key must be one line of 1 to ${KEY_MAX} characters, without leading or trailing spaces (e.g. td:BOTS-113:v2)`)
  return key
}

/** Where a keyed post goes: the app it posts through, the channel, and the thread (none: a new message at the top level). */
export type KeyedPlace = { app: string; channel: string; thread?: string }

/** The store's key: one key means one post per place, whoever sends it (a `reply` and a CLI post to one thread share it). */
const storeKey = (p: KeyedPlace, key: string) => `slack-post:${p.channel}:${p.thread ?? '-'}:${key}`

/** The ts of the message in thread `thread` whose metadata carries `key`, read as the bot. */
export async function findKeyed(api: SlackApi, channel: string, thread: string, key: string): Promise<string | undefined> {
  let cursor: string | undefined
  for (let i = 0; i < SEARCH_PAGES; i++) {
    const page = await api.replies({ channel, ts: thread, oldest: thread, inclusive: true, botOnly: true, ...(cursor && { cursor }) })
    const ts = page.messages.find((m: RawMessage) => m.metadata?.event_type === IDEM_EVENT && m.metadata.event_payload?.key === key)?.ts
    if (ts || !page.next) return ts
    cursor = page.next
  }
  return undefined
}

/** What a keyed post needs from the connector: Slack's read calls for the app, and the workspace's address for links. */
export type KeyedDeps = { api: (app: string) => SlackApi | null | undefined; workspaceUrl: (app: string) => string | undefined }

/** The outcome of a keyed post: the first message, and whether it was there already (nothing was posted this time). */
export type Keyed<T> = { reused: true; posted: PostedReply } | { reused: false; posted?: PostedReply; result: T }

const inflight = new Map<string, Promise<unknown>>()

/**
 * Posts once per key and place. A key already stored, or found in the thread by its metadata, is `reused` and `post` is not called. Otherwise `post` runs,
 * given `landed` to call with the first message's ts as soon as Slack accepts it (that stores it), and must put `idemMetadata(key)` on that message.
 * Two calls with one key run one after the other, so the second sees the first's post. Reading Slack fails closed: nothing is posted.
 */
export async function postKeyed<T>(deps: KeyedDeps, p: KeyedPlace, key: string, sessionId: string, post: (landed: (ts: string) => void) => Promise<T>): Promise<Keyed<T>> {
  const k = storeKey(p, key)
  const before = inflight.get(k) ?? Promise.resolve()
  const run = before.catch(() => {}).then(async (): Promise<Keyed<T>> => {
    const stored = postedReply(k)
    if (stored) return { reused: true, posted: stored }
    let found: string | undefined
    if (p.thread) {
      const api = deps.api(p.app)
      if (!api) throw new Error('nothing was posted: Slack is not connected, so hydra cannot check the thread for an earlier post with this idempotency_key; try again once it is')
      try { found = await findKeyed(api, p.channel, p.thread, key) } catch (err) {
        throw new Error(`nothing was posted: hydra could not read the thread to check for an earlier post with this idempotency_key (${err instanceof Error ? err.message.split('\n')[0] : String(err)})`)
      }
    }
    const at = (ts: string): PostedReply => {
      const url = deps.workspaceUrl(p.app)
      return { channel: p.channel, ...(p.thread && { threadTs: p.thread }), ts, ...(url && { permalink: archiveUrl(url, p.channel, ts, p.thread) }) }
    }
    if (found) {
      const posted = at(found)
      recordPostedReply(k, sessionId, posted)
      return { reused: true, posted }
    }
    let posted: PostedReply | undefined
    const result = await post(ts => { posted = at(ts); recordPostedReply(k, sessionId, posted) })
    return { reused: false, ...(posted && { posted }), result }
  })
  inflight.set(k, run)
  try { return await run } finally { if (inflight.get(k) === run) inflight.delete(k) }
}

/** A link to the post, or where it is when the workspace's address is not known. */
export const postedAt = (p: PostedReply): string => p.permalink ?? `message ${p.ts} in ${p.channel}${p.threadTs ? `, thread ${p.threadTs}` : ''}`

/** The result of a repeat: nothing posted, and where the first one is. */
export const reusedLine = (key: string, p: PostedReply): string => `already posted with idempotency_key ${key}: ${postedAt(p)}. Nothing was posted again`

/** A reply's `post`, once per key (none: posted as it is): its result, with the post's link on a first post, or the repeat's line. */
export async function keyedReply(deps: KeyedDeps, key: string | undefined, p: KeyedPlace, sessionId: string, post: (landed: (ts: string) => void) => Promise<string>): Promise<string> {
  if (key === undefined) return post(() => {})
  const r = await postKeyed(deps, p, checkKey(key), sessionId, post)
  if (r.reused) return reusedLine(key, r.posted)
  return r.posted ? `${r.result}; its link: ${postedAt(r.posted)}` : `${r.result}; idempotency_key ${key} was not recorded: nothing landed where it was meant to`
}
