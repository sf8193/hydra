// A Slack post sent with an idempotency key lands once. The key is the caller's own, opaque to hydra (e.g. `ticket-42:v2`): hydra keeps only the mechanism.
// Where the first message landed is stored (infra/idempotency.ts) the moment Slack accepts it, and the key rides in that message's Slack metadata,
// so a repeat into a thread after hydra lost its store (a crash between Slack's answer and the write) still finds it there before posting again.
// A top-level post is not searched for: with no stored entry it posts (keys insure retries, and a channel's history is no place to scan).
// A post whose text stopped partway is not counted as posted: a repeat refuses, and says where the part that landed is.
// Its files go after its text, matched by name (no two may share one), each stored as Slack takes it, or as unknown when Slack gave no clear answer.
// A repeat sends only the files not stored (the ones that failed), and none when the post was found in Slack rather than in the store (which went is not known then).
import { postedReply, recordPostedReply, updatePostedReply, type PostedReply } from '../../infra/idempotency.js'
import { archiveUrl } from '../../shared/slack-conversation.js'
import { fileName, uploadLine, type Upload, type UploadResult, type PostedFile } from './files.js'
import type { SlackApi, RawMessage } from './catchup.js'

/** The metadata event a keyed post carries: `{ key }` in its payload. Anyone reading the thread with include_all_metadata sees it. */
export const IDEM_EVENT = 'hydra_idem'
const KEY_MAX = 200
/** Pages of a thread read for a key (200 messages each). A longer thread is refused, never taken as "not there". */
const SEARCH_PAGES = 5

/** The Slack metadata of a keyed post's first message. */
export const idemMetadata = (key: string) => ({ event_type: IDEM_EVENT, event_payload: { key } })

/** A key as the caller gave it, or why it cannot be one. Nothing has been posted when this throws. */
export function checkKey(key: unknown): string {
  if (typeof key !== 'string' || !key.trim() || key !== key.trim() || /[\r\n]/.test(key) || key.length > KEY_MAX) throw new Error(`nothing was posted: idempotency_key must be one line of 1 to ${KEY_MAX} characters, without leading or trailing spaces (e.g. ticket-42:v2)`)
  return key
}

/** Where a keyed post goes: the app it posts through, the channel, and the thread (none: a new message at the top level). */
export type KeyedPlace = { app: string; channel: string; thread?: string }

/** The store's key: one key means one post per place, whoever sends it (a `reply` and a CLI post to one thread share it). */
const storeKey = (p: KeyedPlace, key: string) => `slack-post:${p.channel}:${p.thread ?? '-'}:${key}`

/** The ts of the message in thread `thread` whose metadata carries `key`, read as the bot. Throws past SEARCH_PAGES: not found there is not "not there". */
export async function findKeyed(api: SlackApi, channel: string, thread: string, key: string): Promise<string | undefined> {
  let cursor: string | undefined
  for (let i = 0; i < SEARCH_PAGES; i++) {
    const page = await api.replies({ channel, ts: thread, oldest: thread, inclusive: true, botOnly: true, ...(cursor && { cursor }) })
    const ts = page.messages.find((m: RawMessage) => m.metadata?.event_type === IDEM_EVENT && m.metadata.event_payload?.key === key)?.ts
    if (ts || !page.next) return ts
    cursor = page.next
  }
  throw new Error(`the thread is longer than the ${SEARCH_PAGES * 200} messages hydra reads for a key`)
}

/** What a keyed post needs from the connector: Slack's read calls for the app, and the workspace's address for links. */
export type KeyedDeps = { api: (app: string) => SlackApi | null | undefined; workspaceUrl: (app: string) => string | undefined }

/** The outcome of a keyed post: the first message, whether it was there already (its text was not posted this time), and the files sent this time. */
export type Keyed<T> = ({ reused: true; posted: PostedReply } | { reused: false; posted?: PostedReply; result: T }) & { sent?: UploadResult }

/** A post's files: checked before anything is posted, and how to send some of them after its text (`posted`), telling `shared` of each as Slack takes it. */
export type KeyedFiles = { uploads: readonly Upload[]; send: (files: readonly Upload[], posted: PostedReply, shared: (f: PostedFile) => void) => Promise<UploadResult> }

/** Why a read of the thread failed, with what to do about the one the operator can fix. */
const readWhy = (err: unknown) => {
  const w = err instanceof Error ? err.message.split('\n')[0]! : String(err)
  return /not_in_channel|channel_not_found/.test(w) ? `${w}: invite the bot to the channel` : w
}

const inflight = new Map<string, Promise<unknown>>()

/**
 * Posts once per key and place. A key already stored, or found in the thread by its metadata, is `reused` and `post` is not called. Otherwise `post` runs,
 * given `landed` to call with the first message's ts as soon as Slack accepts it (that stores it), and must put `idemMetadata(key)` on that message.
 * A stored post whose text stopped partway is refused, not reused. Two calls with one key run one after the other, so the second sees the first's post.
 * Reading Slack fails closed: nothing is posted. `files` go after the text; on a repeat, those not stored with the post (by name) are sent, unless its files are not known.
 */
export async function postKeyed<T>(deps: KeyedDeps, p: KeyedPlace, key: string, sessionId: string, post: (landed: (ts: string) => void) => Promise<T>, files?: KeyedFiles): Promise<Keyed<T>> {
  // Its files are known by name (which went, which to send again): two with one name could not be told apart.
  const twice = files?.uploads.find((f, i) => files.uploads.findIndex(g => g.name === f.name) !== i)
  if (twice) throw new Error(`nothing was posted: two files are named ${twice.name}, and a post with an idempotency_key knows its files by name; give each file its own name`)
  const k = storeKey(p, key)
  const sendMissing = async (posted: PostedReply): Promise<{ sent?: UploadResult }> => {
    const have = posted.files
    const missing = have ? files?.uploads.filter(u => !have.some(f => f.name === u.name)) ?? [] : []
    if (!have || !missing.length) return {}
    // Each file is stored as Slack takes it, or as unknown when Slack gave no clear answer (it may be in the thread: never sent again under this key).
    return { sent: await files!.send(missing, posted, f => { have.push(f); updatePostedReply(k, posted) }) }
  }
  const before = inflight.get(k) ?? Promise.resolve()
  const run = before.catch(() => {}).then(async (): Promise<Keyed<T>> => {
    const stored = postedReply(k)
    if (stored?.partial) throw new Error(`nothing was posted: the post with idempotency_key ${key} stopped partway (it starts at ${postedAt(stored.posted)}); hydra neither finishes it nor posts it again. Send the rest under a new key`)
    if (stored) return { reused: true, posted: stored.posted, ...await sendMissing(stored.posted) }
    let found: string | undefined
    if (p.thread) {
      const api = deps.api(p.app)
      if (!api) throw new Error('nothing was posted: Slack is not connected, so hydra cannot check the thread for an earlier post with this idempotency_key; try again once it is')
      try { found = await findKeyed(api, p.channel, p.thread, key) } catch (err) {
        throw new Error(`nothing was posted: hydra could not read the thread to check for an earlier post with this idempotency_key (${readWhy(err)})`)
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
    // Stored as partial when its first part lands; completed when `post` returns. One that throws partway stays partial.
    const result = await post(ts => { posted = { ...at(ts), files: [] }; recordPostedReply(k, sessionId, posted, 'partial') })
    if (!posted) return { reused: false, result }
    const done: PostedReply = posted
    updatePostedReply(k, done, 'completed')
    return { reused: false, posted: done, result, ...await sendMissing(done) }
  })
  inflight.set(k, run)
  try { return await run } finally { if (inflight.get(k) === run) inflight.delete(k) }
}

/** A link to the post, or where it is when the workspace's address is not known. */
export const postedAt = (p: PostedReply): string => p.permalink ?? `message ${p.ts} in ${p.channel}${p.threadTs ? `, thread ${p.threadTs}` : ''}`

/** The result of a repeat: its text not posted again, where the first one is, its files, and the files sent this time. */
export const reusedLine = (key: string, p: PostedReply, sent?: UploadResult): string =>
  `already posted with idempotency_key ${key}: ${postedAt(p)}${p.files?.length ? `, with ${p.files.map(fileName).join(', ')}` : ''}. `
  + (sent ? `Its text was not posted again; files that had not gone were sent now: ${uploadLine(sent)}` : 'Nothing was posted again')

/** The result's part for a reply's files: what this call sent, or why none went. */
function filesPart(files: KeyedFiles | undefined, posted: PostedReply | undefined, sent: UploadResult | undefined): string {
  if (!files?.uploads.length) return ''
  if (!posted) return '; the files were not attached anywhere: the text did not land where it was meant to'
  if (!posted.files) return '; no files were sent: the post was found by its key in the thread, so which of its files went is not known'
  return sent ? `; ${uploadLine(sent)}` : ''
}

/** A reply's `post` and then its files, once per key (none: posted as it is): its result, with the post's link on a first post, or the repeat's line. */
export async function keyedReply(deps: KeyedDeps, key: string | undefined, p: KeyedPlace, sessionId: string, post: (landed: (ts: string) => void) => Promise<string>, files?: KeyedFiles): Promise<string> {
  if (key === undefined) {
    let posted: PostedReply | undefined
    const said = await post(ts => { posted ??= { channel: p.channel, ...(p.thread && { threadTs: p.thread }), ts } })
    const sent = posted && files?.uploads.length ? await files.send(files.uploads, posted, () => {}) : undefined
    return `${said}${filesPart(files, posted && { ...posted, files: [] }, sent)}`
  }
  const r = await postKeyed(deps, p, checkKey(key), sessionId, post, files)
  if (r.reused) return `${reusedLine(key, r.posted, r.sent)}${r.sent ? '' : filesPart(files, r.posted, undefined)}`
  return r.posted ? `${r.result}${filesPart(files, r.posted, r.sent)}; its link: ${postedAt(r.posted)}` : `${r.result}${filesPart(files, undefined, undefined)}; idempotency_key ${key} was not recorded: nothing landed where it was meant to`
}
