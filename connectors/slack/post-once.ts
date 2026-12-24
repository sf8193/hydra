// A Slack post sent with an idempotency key is one message, and a retry finds it instead of posting again. The key is the caller's own,
// opaque to hydra (e.g. `job-42:v2`). Two doors use this one path, each after its own guards: a session's `reply` with `idempotency_key`
// (runtime.ts) and the operator's `hydra deliver` to a Slack conversation (operator-post.ts), which `hydra post` wraps.
// Nothing is stored: the key rides in the message's metadata, and one read of the thread finds it. In order:
//   1. one read of the thread at the given ts, as the bot: it proves the ts is the thread's root, and looks for this app's bot's message carrying the key;
//   2. the pictures (png, jpg, jpeg, gif) uploaded and shared nowhere (checked with the block budget before anything is read or uploaded);
//   3. every other file (a csv, an xlsx) uploaded into the thread, in order, one at a time: Slack has no block that shows it in a message;
//   4. one chat.postMessage into the thread: the text in markdown blocks, an image block per picture, the key in the metadata, and with
//      `broadcast` reply_broadcast, so the message shows in the channel too.
// Refused before step 3 shares a file: nothing was posted. Refused after it: the text was not posted, and the result names the files in the
// thread (a retry uploads them again: a file's message carries no key). Step 4 with no clear answer from Slack: not confirmed (NotConfirmed);
// the next call with the key waits NOT_CONFIRMED_HOLD_MS before it reads, so a late post is found rather than posted again.
import { extname } from 'path'
import { archiveUrl } from '../../shared/slack-conversation.js'
import { PICTURE_WAITS_MS, PICTURE_WAITS_TOTAL_MS } from '../../shared/constants.js'
import { chunk } from '../../infra/util.js'
import { checkUploads, type Upload, type UploadResult } from './files.js'
import { outcomeUnknown, deadline, POST_BACKSTOP_MS, POST_TIMEOUT_MS } from './outcome.js'
import type { Page, RawMessage, SlackApi } from './catchup.js'
import type { ConversationConfig } from './conversation-types.js'

/** The metadata event a keyed post carries: `{ key }` in its payload. Anyone reading the thread with include_all_metadata sees it. */
export const IDEM_EVENT = 'hydra_idem'
const KEY_MAX = 200
/** Pages of a thread read for a key, READ_PAGE_LIMIT messages each. A longer thread is refused, never taken as "not there". */
export const READ_PAGES = 5
/**
 * Messages asked for in one page: Slack's most for conversations.replies (fewer where Slack limits an app). A person's thread that hydra posts
 * into every day passes a thousand messages within weeks (one reached 1,008 in a month), and at 200 a page that was past READ_PAGES.
 */
export const READ_PAGE_LIMIT = 1000
/** How long one page may take (the reading client waits out rate limits): past it the read is refused, so nothing waits on it to post. */
export const READ_PAGE_MS = 20_000
/** The notification's fallback: the text's start. */
const FALLBACK_CHARS = 150
/** Slack's most blocks in one message. */
export const BLOCKS_MAX = 50
/** Text past this goes on in another markdown block of the same message. */
export const MARKDOWN_BLOCK_CHARS = 3000
/** Slack's cap on all the markdown blocks of one message together. */
export const MARKDOWN_TOTAL_CHARS = 12000
/** What an image block shows. */
export const IMAGE_TYPES = ['.png', '.jpg', '.jpeg', '.gif'] as const

/**
 * The notification's fallback: the text as written when it fits, else its start, cut by code points (an emoji is never split), with its links
 * as their words so the cut keeps what they say. Slack reads it as mrkdwn, so the cut never leaves one of Slack's tags (`<@…>`, `<#…>`, `<!…>`, a link)
 * open: an open tag and what follows it go, or Slack stores the rest escaped. A `<` in prose is not a tag, and stays.
 */
export function fallbackText(text: string): string {
  if (Array.from(text).length <= FALLBACK_CHARS) return text
  const url = String.raw`(?:https?|mailto):(?:[^()\s|>]|\([^()\s]*\))*`
  const plain = text.replace(new RegExp(`<${url}\\|([^>]+)>`, 'g'), '$1').replace(new RegExp(`<(${url})>`, 'g'), '$1').replace(new RegExp(`(?<!!)\\[([^\\]]+)\\]\\(${url}\\)`, 'g'), '$1')
  const cps = Array.from(plain)
  if (cps.length <= FALLBACK_CHARS) return plain
  const cut = cps.slice(0, FALLBACK_CHARS - 1).join('')
  const open = cut.search(/<(?=[@#!]|https?:|mailto:|$)[^>]*$/)
  return `${open >= 0 ? cut.slice(0, open).trimEnd() : cut}…`
}

/** Slack's refusal of an image block whose upload it has not finished reading. It matches the messages explainSlackError (shared/slack-client.ts) adds to an invalid_blocks error: without them it never matches. */
const PICTURE_NOT_READY = /invalid slack file/
/** The Slack metadata of a keyed post. */
export const idemMetadata = (key: string) => ({ event_type: IDEM_EVENT, event_payload: { key } })

/** A keyed post's one message: `text` the notification's fallback (Slack shows the blocks), then the blocks and the metadata. */
export type OneMessage = {
  text: string
  blocks: ({ type: 'markdown'; text: string } | { type: 'section'; block_id: string; text: { type: 'mrkdwn'; text: string } } | { type: 'image'; slack_file: { id: string }; alt_text: string })[]
  metadata: ReturnType<typeof idemMetadata>
  /** Slack's "also send to the channel": the one message shows in the channel as well as in the thread. */
  reply_broadcast?: true
}

/** What a keyed post needs of the app it posts as (runtime.ts builds it from that app's connection). */
export type OnceSlack = {
  /** One page of a thread from `ts`, as the bot, with every message's metadata. */
  replies(channel: string, ts: string, cursor?: string): Promise<Page>
  /** Whether a message is this app's bot's. */
  mine(m: RawMessage): boolean
  /** Files uploaded and shared nowhere: each with Slack's id, or why not. */
  upload(images: readonly Upload[]): Promise<UploadResult>
  /** Files uploaded into the thread at `root`, in order: each with Slack's id, or why not. */
  share(channel: string, root: string, files: readonly Upload[]): Promise<UploadResult>
  /** One chat.postMessage into the thread; `text` is the post's text, for the link-preview rule. Resolves to its ts. */
  post(channel: string, root: string, text: string, message: OneMessage): Promise<string>
  workspaceUrl: string
}

/** The per-app Slack calls a keyed post is made of: runtime.ts's slackRuntimeDeps (its test seams), and `refused` for an app that is not connected. */
export type SlackCalls = {
  view(app: string): Pick<ConversationConfig, 'botUserId' | 'botId' | 'workspaceUrl'> | null
  api(app: string): SlackApi | null
  upload(channel: string | undefined, threadTs: string | undefined, files: readonly Upload[], app: string): Promise<UploadResult>
  post(channel: string, threadTs: string, text: string, app: string, message: OneMessage): Promise<string>
}

/**
 * What a keyed post needs of one app, through its connection: its thread read as the bot, its bot's identity (auth.test's), uploads shared nowhere,
 * and one message under the post backstop. Refused while the app is not connected, or Slack gave it no workspace address (there would be no link).
 */
export function onceSlack(d: SlackCalls, app: string): OnceSlack {
  const v = d.view(app), api = d.api(app)
  if (!v || !api) throw refuse(`Slack is not connected for app ${app}; try again once it is (hydra health shows the slack connector)`)
  if (!v.workspaceUrl) throw refuse(`Slack gave app ${app} no workspace address, so there is no link to give back`)
  return {
    workspaceUrl: v.workspaceUrl,
    replies: (channel, ts, cursor) => api.replies({ channel, ts, oldest: ts, inclusive: true, limit: READ_PAGE_LIMIT, botOnly: true, ...(cursor && { cursor }) }),
    mine: m => (!!v.botUserId && m.user === v.botUserId) || (!!v.botId && m.bot_id === v.botId),
    upload: images => d.upload(undefined, undefined, images, app),   // no channel: shared nowhere
    share: (channel, root, files) => d.upload(channel, root, files, app),
    post: (channel, root, text, message) => deadline(d.post(channel, root, text, app, message), POST_BACKSTOP_MS),
  }
}

/** Why a keyed post has no top level: one read of its thread finds it again, and a channel is never scanned for a key. */
export const KEYED_TOP_LEVEL = 'nothing was posted: a post with an idempotency_key goes into a thread, where one read finds it again, and this one would be at the top level (a channel is never scanned for a key). Name the thread (in a DM, reply_to its first message), or post without a key'

/** Why a broadcast needs a key: only a keyed post is one message in a thread, the one Slack also shows in the channel. */
export const BROADCAST_UNKEYED = 'nothing was posted: broadcast goes with idempotency_key, into a thread: a keyed post is one message, and that message is also sent to the channel'

/** A keyed post found by its key, as a result says it. */
export const reusedLine = (key: string, p: Posted) => `already posted with idempotency_key ${key}: ${p.permalink}; nothing was posted again`

/** A keyed post: the thread's root, the key, the text, and its files (absolute paths): pictures shown in the message, any other file in the thread before it. */
export type OncePost = {
  channel: string; root: string; key: string; text: string; files: readonly string[]; toRoot?: (root: string) => string
  /** The message goes to the channel too (Slack's reply_broadcast). */
  broadcast?: boolean
  /** The text as one section block (mrkdwn), with this `block_id`, in place of markdown blocks, and the text as given as its fallback: a held post's late copy, laid out as Slack's (held.ts). */
  section?: { blockId: string }
  /**
   * What makes a message this post already, in place of its key: a held post's late post (held.ts heldCopy), found by its block within its
   * time, as Slack's copy is. By the key alone, a late post of the same key made more than 7 days before would be taken for it.
   */
  copy?: (m: RawMessage) => boolean
}
/** The message in the thread: posted now (`reused: false`) or found by its key. */
/** `broadcast`: the message is also in the channel (sent with reply_broadcast now, or found as a thread_broadcast); absent, thread only. */
export type Posted = { ts: string; permalink: string; reused: boolean; broadcast?: true }

/** Broadcast was asked, and the post this key found is in the thread only: nothing was posted. */
export class BroadcastNotInChannel extends Error {}

/** Slack was sent the post and gave no clear answer: it may be in the thread. */
export class NotConfirmed extends Error {}

const refuse = (why: string) => new Error(`nothing was posted: ${why}`)

/** A key as the caller gave it, or why it cannot be one. */
export function checkKey(key: unknown): string {
  if (typeof key !== 'string' || !key.trim() || key !== key.trim() || /[\r\n]/.test(key) || key.length > KEY_MAX) throw refuse(`idempotency_key must be one line of 1 to ${KEY_MAX} characters, without leading or trailing spaces (e.g. job-42:v2)`)
  return key
}

/** The files, checked as any reply's files are, split by what shows them: an image block shows a picture; any other file goes into the thread on its own, in the order given. */
export function splitFiles(files: readonly string[]): { images: Upload[]; attachments: Upload[] } {
  const uploads = checkUploads(files)
  const image = (u: Upload) => (IMAGE_TYPES as readonly string[]).includes(extname(u.name).toLowerCase())
  return { images: uploads.filter(image), attachments: uploads.filter(u => !image(u)) }
}

/** The text's markdown blocks, split under MARKDOWN_BLOCK_CHARS, and the image count: within Slack's limits for one message, or why not. */
export function textBlocks(text: string, images: number): string[] {
  if (!text.trim()) throw refuse('the text is empty')
  const parts = chunk(text, MARKDOWN_BLOCK_CHARS, 'markdown')
  const chars = parts.reduce((n, p) => n + p.length, 0)
  if (chars > MARKDOWN_TOTAL_CHARS) throw refuse(`the text is ${chars} characters in markdown blocks, over the ${MARKDOWN_TOTAL_CHARS} Slack takes in one message`)
  if (parts.length + images > BLOCKS_MAX) throw refuse(`${parts.length} text blocks and ${images} pictures are over the ${BLOCKS_MAX} blocks of one message`)
  return parts
}

const why = (err: unknown) => (err instanceof Error ? err.message : String(err)).split('\n')[0]!

/** Why a read of the thread failed, with what to do about the one the operator can fix. */
const readWhy = (err: unknown) => { const w = why(err); return /not_in_channel|channel_not_found/.test(w) ? `${w}: invite the bot to the channel` : w }

/**
 * One read of the thread at `root`: it must be the thread's root (Slack lists the root first, and a root's thread_ts is its own ts or absent),
 * and the ts of this app's bot's message carrying the key, if one is there. Throws past READ_PAGES pages: not found there is not "not there".
 */
export function findKeyed(slack: OnceSlack, channel: string, root: string, key: string, toRoot?: (top: string) => string): Promise<string | undefined> {
  return findInThread(slack, channel, root, m => slack.mine(m) && keyedWith(m, key), toRoot).then(m => m?.ts)
}

/** Whether a message carries a keyed post's metadata with this key. */
export const keyedWith = (m: RawMessage, key: string): boolean => m.metadata?.event_type === IDEM_EVENT && m.metadata.event_payload?.key === key

/** findKeyed's one bounded read of the thread at `root`, for the first message `match` takes (that message, not only its ts): the same root check, pages and refusals. */
export async function findInThread(slack: OnceSlack, channel: string, root: string, match: (m: RawMessage) => boolean, toRoot = (top: string) => `give the thread's root ts (${top})`): Promise<RawMessage | undefined> {
  let cursor: string | undefined
  for (let i = 0; i < READ_PAGES; i++) {
    let page: Page
    try { page = await deadline(slack.replies(channel, root, cursor), READ_PAGE_MS) } catch (err) { throw refuse(`hydra could not read the thread of ${root} to look for an earlier post with this idempotency_key (${readWhy(err)})`) }
    if (i === 0) {
      const first = page.messages[0]
      if (!first?.ts) throw refuse(`message ${root} is not in ${channel}`)
      const top = first.thread_ts ?? first.ts
      if (first.ts !== root || top !== root) throw refuse(`${root} is a reply inside the thread of ${top}; ${toRoot(top)}`)
    }
    const found = page.messages.find(match)
    if (found || !page.next) return found
    cursor = page.next
  }
  throw refuse(`the thread of ${root} is longer than the ${READ_PAGES} pages hydra reads for a key`)
}

/** One queue per channel, root and key: two calls with one key run one after the other, so the second's read sees the first's post. */
const queues = new Map<string, Promise<void>>()
/**
 * After a post that is not confirmed, how long the next call with its key waits before it reads: Slack may still be taking the post, and a read
 * before it lands would post again. A call from another process, or after a restart, does not wait.
 */
export const NOT_CONFIRMED_HOLD_MS = POST_TIMEOUT_MS

/**
 * Posts once per key and thread. Found by its key: reused, nothing uploaded or posted. Else the pictures go up unshared, the other files go into
 * the thread one by one (`allowed()` asked before each: the conversation may have moved meanwhile), and one message goes into the thread, with
 * `allowed()` asked again. Throws "nothing was posted" for every refusal before a file is in the thread, "the text was not posted" naming the
 * files after, and NotConfirmed when the post was sent and Slack gave no clear answer.
 */
export async function postOnce(slack: OnceSlack, p: OncePost, allowed: () => boolean = () => true): Promise<Posted> {
  checkKey(p.key)
  const { images, attachments } = splitFiles(p.files)
  const parts = textBlocks(p.text, images.length)
  const q = `${p.channel}:${p.root}:${p.key}`
  const run = (queues.get(q) ?? Promise.resolve()).then(async (): Promise<Posted> => {
    const at = (ts: string, reused: boolean, broadcast: boolean): Posted => ({ ts, permalink: archiveUrl(slack.workspaceUrl, p.channel, ts, p.root), reused, ...(broadcast && { broadcast: true as const }) })
    const found = await findInThread(slack, p.channel, p.root, m => slack.mine(m) && (p.copy ? p.copy(m) : keyedWith(m, p.key)), p.toRoot)
    if (found?.ts) {
      // The one place "was it broadcast" is decided for a post found by its key (a post sent now carries reply_broadcast, or none was asked): it is in the
      // channel only if Slack shows it as a broadcast, and an earlier call may have put it in the thread only. Asked for broadcast, that is a failure.
      const inChannel = found.subtype === 'thread_broadcast'
      const posted = at(found.ts, true, inChannel)
      if (p.broadcast && !inChannel) throw new BroadcastNotInChannel(`nothing was posted: broadcast was asked, but the post this idempotency_key found is in the thread only, not the channel: ${posted.permalink}; the key is used, so a retry with it finds this post and does not broadcast: use a new key to broadcast`)
      return posted
    }
    const pictures: OneMessage['blocks'] = []
    if (images.length) {
      const r = await slack.upload(images).catch((err: unknown): UploadResult => ({ uploaded: [], failed: images.map(f => ({ name: f.name, why: why(err), unknown: true })) }))
      const bad = [...r.failed.map(f => `${f.name} (${f.why})`), ...r.uploaded.filter(f => !f.id).map(f => `${f.name} (Slack gave no id)`)]
      if (bad.length) throw refuse(`${bad.join(', ')} did not upload; what did upload is shared nowhere, and a retry uploads every picture again`)
      for (const f of r.uploaded) pictures.push({ type: 'image', slack_file: { id: f.id! }, alt_text: f.name })
    }
    // From here a refusal may leave files in the thread: it says which, and that the text is not posted.
    const shared: string[] = []
    const notPosted = (why: string) => shared.length
      ? new Error(`the text was not posted: ${why}; ${shared.join(', ')} ${shared.length === 1 ? 'is' : 'are'} in the thread already, and a retry with this idempotency_key uploads ${shared.length === 1 ? 'it' : 'them'} again`)
      : refuse(why)
    for (const f of attachments) {
      if (!allowed()) throw notPosted('the conversation is no longer yours to answer')
      const r = await slack.share(p.channel, p.root, [f]).catch((err: unknown): UploadResult => ({ uploaded: [], failed: [{ name: f.name, why: why(err), unknown: outcomeUnknown(why(err)) }] }))
      const failed = r.failed[0]
      if (failed?.unknown) throw new Error(`the text was not posted: ${f.name} may be in the thread (no clear answer from Slack: ${failed.why})${shared.length ? `, after ${shared.join(', ')}` : ''}; check the thread before a retry with this idempotency_key, which uploads every file again`)
      if (failed) throw notPosted(`${f.name} did not upload (${failed.why})`)
      shared.push(f.name)
    }
    const message: OneMessage = p.section ? {
      text: p.text,
      blocks: [{ type: 'section', block_id: p.section.blockId, text: { type: 'mrkdwn', text: p.text } }, ...pictures],
      metadata: idemMetadata(p.key),
    } : {
      text: fallbackText(p.text),
      blocks: [...parts.map(text => ({ type: 'markdown' as const, text })), ...pictures],
      metadata: idemMetadata(p.key),
      ...(p.broadcast && { reply_broadcast: true as const }),
    }
    // Slack reads an upload after taking it: until then an image block naming it is refused (nothing posted), so the post is sent again after each wait.
    for (let tries = 0; ; tries++) {
      if (!allowed()) throw notPosted('the conversation is no longer yours to answer')
      try { return at(await slack.post(p.channel, p.root, p.text, message), false, message.reply_broadcast === true) } catch (err) {
        if (pictures.length && !outcomeUnknown(why(err)) && PICTURE_NOT_READY.test(why(err)) && tries < PICTURE_WAITS_MS.length) { await new Promise(r => setTimeout(r, PICTURE_WAITS_MS[tries])); continue }
        if (!outcomeUnknown(why(err))) throw notPosted(`Slack refused the post (${why(err)})${PICTURE_NOT_READY.test(why(err)) ? `; Slack may not have finished reading the pictures after ${PICTURE_WAITS_TOTAL_MS / 1000} s` : ''}`)
        const again = shared.length ? `; if it never landed, that retry uploads ${shared.join(', ')} again (${shared.length === 1 ? 'it is' : 'they are'} in the thread already)` : ''
        throw new NotConfirmed(`not confirmed: Slack may have posted it (${why(err)}); a retry with the same idempotency_key finds it once Slack has it (wait a minute to be sure)${again}`)
      }
    }
  })
  // The queue's turn ends when this call does, or NOT_CONFIRMED_HOLD_MS later when its post is not confirmed.
  const turn = run.then(() => {}, (err: unknown) => err instanceof NotConfirmed ? new Promise<void>(r => setTimeout(r, NOT_CONFIRMED_HOLD_MS)) : undefined)
  queues.set(q, turn)
  void turn.then(() => { if (queues.get(q) === turn) queues.delete(q) })
  return run
}
