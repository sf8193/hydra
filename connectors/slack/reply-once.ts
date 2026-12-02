// A Slack post sent with an idempotency key lands once. The key is the caller's own, opaque to hydra (e.g. `job-42:v2`): hydra keeps only the mechanism.
// Where the first message landed is stored (infra/idempotency.ts) the moment Slack accepts it, and the key rides in that message's Slack metadata,
// so a repeat into a thread after hydra lost its store (a crash between Slack's answer and the write) still finds it there before posting again.
// A top-level post is not searched for: with no stored entry it posts (keys insure retries, and a channel's history is no place to scan).
// A thread is known by its root (its first message), whichever of its messages the caller named: the store's key, the search, the post
// (Slack asks for the parent's ts as thread_ts, never a reply's) and the link are the root's. One read of the thread gives the root and the
// search's first page; a post stored under the ts the caller named (a root) is found without it.
// The entry is stored `partial`; it is `completed` once all of the text has landed. A repeat of one still partial (its text stopped partway)
// is refused with where its start is: never reported as posted, never posted again, and its files never sent.
// Its files go after its text, matched by name (no two may share one), each stored as Slack takes it, or as unknown when Slack gave no clear answer.
// A repeat sends only the files not stored (the ones that failed), and none when the post was found in Slack rather than in the store (which went is not known then).
import { addPostedFile, completePostedReply, postedReply, recordPostedReply, type PostedReply, type PostedText } from '../../infra/idempotency.js'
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
  if (typeof key !== 'string' || !key.trim() || key !== key.trim() || /[\r\n]/.test(key) || key.length > KEY_MAX) throw new Error(`nothing was posted: idempotency_key must be one line of 1 to ${KEY_MAX} characters, without leading or trailing spaces (e.g. job-42:v2)`)
  return key
}

/** Where a keyed post goes: the app it posts through, the channel, and the thread, by any of its messages (none: a new message at the top level). */
export type KeyedPlace = { app: string; channel: string; thread?: string }

/** The store's key: one key means one post per channel, thread root and key, whoever sends it (a `reply` and a CLI post to one thread share it). */
const storeKey = (channel: string, root: string | undefined, key: string) => `slack-post:${channel}:${root ?? '-'}:${key}`

/** A thread as one read of it from its start gives it: its root, and a search for a key that goes on from that page. */
export type ReadThread = { root: string; find: (key: string) => Promise<string | undefined> }

/**
 * Reads the thread `ts` is in (any of its messages: conversations.replies takes either) from its start, as the bot: its root is the `thread_ts`
 * every message of a thread carries (a message with no thread is its own root). `find` looks for the message whose metadata carries the key,
 * in that page and the next ones, and throws past SEARCH_PAGES: not found there is not "not there".
 */
export async function readThread(api: SlackApi, channel: string, ts: string): Promise<ReadThread> {
  const read = (cursor?: string) => api.replies({ channel, ts, oldest: '0', inclusive: true, botOnly: true, ...(cursor && { cursor }) })
  const first = await read()
  const m = first.messages[0]
  if (!m?.ts) throw new Error(`message ${ts} is not in ${channel}`)
  return {
    root: m.thread_ts ?? m.ts,
    find: async key => {
      let page = first
      for (let i = 0; i < SEARCH_PAGES; i++) {
        const found = page.messages.find((x: RawMessage) => x.metadata?.event_type === IDEM_EVENT && x.metadata.event_payload?.key === key)?.ts
        if (found || !page.next) return found
        if (i + 1 < SEARCH_PAGES) page = await read(page.next)
      }
      throw new Error(`the thread is longer than the ${SEARCH_PAGES * 200} messages hydra reads for a key`)
    },
  }
}

/** What a keyed post needs from the connector: Slack's read calls for the app, and the workspace's address for links. */
export type KeyedDeps = { api: (app: string) => SlackApi | null | undefined; workspaceUrl: (app: string) => string | undefined }

/** The outcome of a keyed post: the first message (its `threadTs` is the thread's root), whether it was there already (its text was not posted this time, and `text` says whether all of it landed), and the files sent this time. */
export type Keyed<T> = ({ reused: true; posted: PostedReply; text: PostedText } | { reused: false; posted?: PostedReply; result: T }) & { sent?: UploadResult }

/** A post's files: checked before anything is posted, and how to send some of them after its text (`posted`), telling `shared` of each as Slack takes it, or gives no clear answer for it (`unknown`). */
export type KeyedFiles = { uploads: readonly Upload[]; send: (files: readonly Upload[], posted: PostedReply, shared: (f: PostedFile) => void) => Promise<UploadResult> }

/** Why a read of the thread failed, with what to do about the one the operator can fix. */
const readWhy = (err: unknown) => {
  const w = err instanceof Error ? err.message.split('\n')[0]! : String(err)
  return /not_in_channel|channel_not_found/.test(w) ? `${w}: invite the bot to the channel` : w
}

const inflight = new Map<string, Promise<unknown>>()

/** A post that threw: with files, its error also says they were not sent (they go only after all of the text). */
const sayingFiles = <T>(posting: Promise<T>, files: KeyedFiles | undefined): Promise<T> =>
  files?.uploads.length ? posting.catch((err: unknown) => { throw new Error(`${err instanceof Error ? err.message : String(err)}; its files were not sent`) }) : posting

/**
 * Posts once per key and place. A key already stored, or found in the thread by its metadata, is `reused` and `post` is not called. Otherwise `post` runs,
 * given `landed` to call with the first message's ts as soon as Slack accepts it (that stores it, `partial`), and the thread to post in (its root, so
 * nothing is posted under a reply); it must put `idemMetadata(key)` on that first message. The entry is `completed` once `post` returns. A stored post
 * still `partial` (its text stopped partway, or hydra stopped mid-post) is refused, never reused. Two calls with one key in one channel run one after
 * the other, so the second sees the first's post. Reading Slack fails closed: nothing is posted. `files` go after the text; on a repeat, those not
 * stored with the post (by name) are sent, unless its files are not known.
 * In a thread, a call reads it once (its root decides the store's key), unless the post is stored under the ts it was named by: a root's. `check`
 * sees the root before the store is asked, on every path: a throw there refuses the call.
 */
export async function postKeyed<T>(deps: KeyedDeps, p: KeyedPlace, key: string, sessionId: string, post: (landed: (ts: string) => void, thread: string | undefined) => Promise<T>, files?: KeyedFiles, check?: (root: string | undefined) => void): Promise<Keyed<T>> {
  // Its files are known by name (which went, which to send again): two with one name could not be told apart.
  const twice = files?.uploads.find((f, i) => files.uploads.findIndex(g => g.name === f.name) !== i)
  if (twice) throw new Error(`nothing was posted: two files are named ${twice.name}, and a post with an idempotency_key knows its files by name; give each file its own name`)
  // One queue per channel and key: two calls naming the thread by different messages are one thread, known only after the read.
  const q = `${p.channel}:${key}`
  const before = inflight.get(q) ?? Promise.resolve()
  const run = before.catch(() => {}).then(async (): Promise<Keyed<T>> => {
    // Named by its root (as a bound conversation or a caller holding the root names it), a stored post needs no read: a repeat holds through a
    // Slack outage. Named by a reply's ts, its root is known only from Slack.
    let root = p.thread
    let thread: ReadThread | undefined
    if (p.thread && !postedReply(storeKey(p.channel, p.thread, key))) {
      const api = deps.api(p.app)
      if (!api) throw new Error('nothing was posted: Slack is not connected, so hydra cannot read the thread to check for an earlier post with this idempotency_key; try again once it is')
      try { thread = await readThread(api, p.channel, p.thread) } catch (err) {
        throw new Error(`nothing was posted: hydra could not read the thread of ${p.thread} to check for an earlier post with this idempotency_key (${readWhy(err)})`)
      }
      root = thread.root
    }
    check?.(root)
    const k = storeKey(p.channel, root, key)
    // The entry this call wrote or read: it cannot be gone mid-call (it is kept 30 days), and is never made up in its place.
    const storedNow = (): PostedReply => { const s = postedReply(k); if (!s) throw new Error(`hydra lost its record of idempotency_key ${key} mid-post`); return s.posted }
    // The files not stored with the post, sent; each stored the moment Slack takes it, or gives no clear answer for it (then as unknown: never sent again).
    const sendMissing = async (posted: PostedReply): Promise<{ posted: PostedReply; sent?: UploadResult }> => {
      const have = posted.files
      const missing = have && files ? files.uploads.filter(u => !have.some(f => f.name === u.name)) : []
      if (!missing.length) return { posted }
      const sent = await files!.send(missing, posted, f => addPostedFile(k, f))
      return { posted: storedNow(), sent }
    }
    const stored = postedReply(k)
    if (stored?.text === 'partial') throw new Error(`already posted with idempotency_key ${key}, but it stopped partway: only its start landed (${postedAt(stored.posted)}). Nothing was posted again and no files were sent; send the rest under a new key`)
    if (stored) return { reused: true, text: stored.text, ...await sendMissing(stored.posted) }
    let found: string | undefined
    if (thread) {
      try { found = await thread.find(key) } catch (err) {
        throw new Error(`nothing was posted: hydra could not read the thread of ${p.thread} to check for an earlier post with this idempotency_key (${readWhy(err)})`)
      }
    }
    const at = (ts: string) => placedAt(deps, p, ts, root)
    if (found) {
      const posted = at(found)
      recordPostedReply(k, sessionId, posted, 'completed')
      return { reused: true, text: 'unknown', posted }
    }
    let landedAt: string | undefined
    const result = await sayingFiles(post(ts => { landedAt = ts; recordPostedReply(k, sessionId, { ...at(ts), files: [] }, 'partial') }, root), files)
    if (landedAt === undefined) return { reused: false, result }
    completePostedReply(k)
    return { reused: false, result, ...await sendMissing(storedNow()) }
  })
  inflight.set(q, run)
  try { return await run } finally { if (inflight.get(q) === run) inflight.delete(q) }
}

/** A link to the post, or where it is when the workspace's address is not known. */
export const postedAt = (p: PostedReply): string => p.permalink ?? `message ${p.ts} in ${p.channel}${p.threadTs ? `, thread ${p.threadTs}` : ''}`

/**
 * The result of a repeat: its text not posted again, where the first one is, the files it had before this call, the files tried this time (each file
 * named once), and when whether all of its text landed is not known.
 */
export const reusedLine = (key: string, p: PostedReply, text: PostedText, sent?: UploadResult): string => {
  const tried = new Set([...(sent?.shared ?? []), ...(sent?.failed ?? [])].map(f => f.name))
  const had = (p.files ?? []).filter(f => !tried.has(f.name))
  return `already posted with idempotency_key ${key}: ${postedAt(p)}${had.length ? `, with ${had.map(fileName).join(', ')}` : ''}. `
    + (sent ? `Its text was not posted again; the files that had not gone: ${uploadLine(sent)}` : 'Nothing was posted again')
    + (text === 'unknown' ? ' (whether all of its text landed is not known: check the thread)' : '')
}

/** The result's part for a reply's files: what this call sent, or why none went. */
function filesPart(files: KeyedFiles | undefined, posted: PostedReply | undefined, sent: UploadResult | undefined): string {
  if (!files?.uploads.length) return ''
  if (!posted) return '; the files were not attached anywhere: the text did not land where it was meant to'
  if (!posted.files) return '; no files were sent: which of its files went is not known (the post was found by its key in the thread, or stored before hydra kept its files)'
  return sent ? `; ${uploadLine(sent)}` : ''
}

/** Where a post's first message `ts` is: in `p`'s channel, in `thread` when there is one, with its link when the workspace's address is known. */
const placedAt = (deps: KeyedDeps, p: KeyedPlace, ts: string, thread: string | undefined): PostedReply => {
  const url = deps.workspaceUrl(p.app)
  return { channel: p.channel, ...(thread && { threadTs: thread }), ts, ...(url && { permalink: archiveUrl(url, p.channel, ts, thread) }) }
}

/**
 * A reply's `post` and then its files, once per key (none: posted as it is): its result, with its first message's link when it landed where it was meant
 * to (with a key or without: edit_message and delete_message take the link, so a caller can change or take back what it posted), or the repeat's line.
 */
export async function keyedReply(deps: KeyedDeps, key: string | undefined, p: KeyedPlace, sessionId: string, post: (landed: (ts: string) => void, thread: string | undefined) => Promise<string>, files?: KeyedFiles, check?: (root: string | undefined) => void): Promise<string> {
  if (key === undefined) {
    let posted: PostedReply | undefined
    const said = await sayingFiles(post(ts => { posted ??= placedAt(deps, p, ts, p.thread) }, p.thread), files)
    const sent = posted && files?.uploads.length ? await files.send(files.uploads, posted, () => {}) : undefined
    return `${said}${filesPart(files, posted && { ...posted, files: [] }, sent)}${posted ? `; its link: ${postedAt(posted)}` : ''}`
  }
  const r = await postKeyed(deps, p, checkKey(key), sessionId, post, files, check)
  if (r.reused) return `${reusedLine(key, r.posted, r.text, r.sent)}${r.sent ? '' : filesPart(files, r.posted, undefined)}`
  return r.posted ? `${r.result}${filesPart(files, r.posted, r.sent)}; its link: ${postedAt(r.posted)}` : `${r.result}${filesPart(files, undefined, undefined)}; idempotency_key ${key} was not recorded: nothing landed where it was meant to`
}
