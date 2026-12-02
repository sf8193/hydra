// A Slack post sent with an idempotency key lands once. The key is the caller's own, opaque to hydra (e.g. `job-42:v2`): hydra keeps only the mechanism.
// Where the first message landed is stored (infra/idempotency.ts) the moment Slack accepts it, and the key rides in that message's Slack metadata,
// so a repeat into a thread after hydra lost its store (a crash between Slack's answer and the write) still finds it there before posting again.
// A top-level post is not searched for: with no stored entry it posts (keys insure retries, and a channel's history is no place to scan).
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

/** The outcome of a keyed post: the first message, whether it was there already (its text was not posted this time, and `text` says whether all of it landed), and the files sent this time. */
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
 * given `landed` to call with the first message's ts as soon as Slack accepts it (that stores it, `partial`), and must put `idemMetadata(key)` on
 * that message; the entry is `completed` once `post` returns. A stored post still `partial` (its text stopped partway, or hydra stopped mid-post) is
 * refused, never reused. Two calls with one key run one after the other, so the second sees the first's post. Reading Slack fails closed: nothing is posted.
 * `files` go after the text; on a repeat, those not stored with the post (by name) are sent, unless its files are not known.
 */
export async function postKeyed<T>(deps: KeyedDeps, p: KeyedPlace, key: string, sessionId: string, post: (landed: (ts: string) => void) => Promise<T>, files?: KeyedFiles): Promise<Keyed<T>> {
  // Its files are known by name (which went, which to send again): two with one name could not be told apart.
  const twice = files?.uploads.find((f, i) => files.uploads.findIndex(g => g.name === f.name) !== i)
  if (twice) throw new Error(`nothing was posted: two files are named ${twice.name}, and a post with an idempotency_key knows its files by name; give each file its own name`)
  const k = storeKey(p, key)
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
  const before = inflight.get(k) ?? Promise.resolve()
  const run = before.catch(() => {}).then(async (): Promise<Keyed<T>> => {
    const stored = postedReply(k)
    if (stored?.text === 'partial') throw new Error(`already posted with idempotency_key ${key}, but it stopped partway: only its start landed (${postedAt(stored.posted)}). Nothing was posted again and no files were sent; send the rest under a new key`)
    if (stored) return { reused: true, text: stored.text, ...await sendMissing(stored.posted) }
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
      recordPostedReply(k, sessionId, posted, 'completed')
      return { reused: true, text: 'unknown', posted }
    }
    let landedAt: string | undefined
    const result = await sayingFiles(post(ts => { landedAt = ts; recordPostedReply(k, sessionId, { ...at(ts), files: [] }, 'partial') }), files)
    if (landedAt === undefined) return { reused: false, result }
    completePostedReply(k)
    return { reused: false, result, ...await sendMissing(storedNow()) }
  })
  inflight.set(k, run)
  try { return await run } finally { if (inflight.get(k) === run) inflight.delete(k) }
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

/** A reply's `post` and then its files, once per key (none: posted as it is): its result, with the post's link on a first post, or the repeat's line. */
export async function keyedReply(deps: KeyedDeps, key: string | undefined, p: KeyedPlace, sessionId: string, post: (landed: (ts: string) => void) => Promise<string>, files?: KeyedFiles): Promise<string> {
  if (key === undefined) {
    let posted: PostedReply | undefined
    const said = await sayingFiles(post(ts => { posted ??= { channel: p.channel, ...(p.thread && { threadTs: p.thread }), ts } }), files)
    const sent = posted && files?.uploads.length ? await files.send(files.uploads, posted, () => {}) : undefined
    return `${said}${filesPart(files, posted && { ...posted, files: [] }, sent)}`
  }
  const r = await postKeyed(deps, p, checkKey(key), sessionId, post, files)
  if (r.reused) return `${reusedLine(key, r.posted, r.text, r.sent)}${r.sent ? '' : filesPart(files, r.posted, undefined)}`
  return r.posted ? `${r.result}${filesPart(files, r.posted, r.sent)}; its link: ${postedAt(r.posted)}` : `${r.result}${filesPart(files, undefined, undefined)}; idempotency_key ${key} was not recorded: nothing landed where it was meant to`
}
