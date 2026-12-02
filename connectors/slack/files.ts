// Files in and out of Slack, through one app's bot: the download of a file a message carries, and the files a specialist's reply attaches,
// uploaded as the gateway uploads its own (shared/slack-client.ts uploadFile): into a conversation, or shared nowhere (a keyed post's pictures, post-once.ts).
import { mkdirSync, openSync, writeSync, closeSync, renameSync, rmSync, readFileSync } from 'fs'
import { basename, dirname } from 'path'
import { assertSendable, checkSendable } from '../../infra/util.js'
import { uploadFile } from '../../shared/slack-client.js'
import { archiveUrl } from '../../shared/slack-conversation.js'
import { MAX_ATTACHMENT_BYTES, SLACK_UPLOAD_BACKSTOP_MS } from '../../shared/constants.js'
import { outcomeUnknown, deadline } from './outcome.js'
/** The uploading client's deadline (shared/constants.ts), for the connection that makes it. */
export { SLACK_UPLOAD_TIMEOUT_MS } from '../../shared/constants.js'
import type { WebClient } from '@slack/web-api'

/** At most this many files on one reply: as many as the Slack gateway attaches to a message. */
export const UPLOAD_MAX_FILES = 10

/** Only Slack's own hosts ever get the bot token or a file's bytes, including across redirects. */
const slackHost = (u: string) => { try { const h = new URL(u); return h.protocol === 'https:' && (h.hostname === 'slack.com' || h.hostname.endsWith('.slack.com')) } catch { return false } }

/** A file's bytes, from a Slack file URL to `dest` at mode 0600 (its directory 0700). Throws past `maxBytes`. */
export async function downloadSlackFile(botToken: string, url: string, dest: string, maxBytes: number): Promise<void> {
  let res: Response | undefined
  for (let hop = 0; hop < 3; hop++) {
    if (!slackHost(url)) throw new Error('not a Slack file URL')
    res = await fetch(url, { headers: { Authorization: `Bearer ${botToken}` }, redirect: 'manual', signal: AbortSignal.timeout(60_000) })
    const next = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null
    if (!next) break
    url = new URL(next, url).toString()
  }
  if (!res?.ok || !res.body) throw new Error(`HTTP ${res?.status}`)
  if (Number(res.headers.get('content-length') ?? 0) > maxBytes) throw new Error(`over ${maxBytes / 1024 / 1024} MB`)
  // Without files:read Slack answers with its login page, not an error. Saving that under the file's name would be a quiet lie.
  if (/^text\/html/i.test(res.headers.get('content-type') ?? '') && !/\.html?$/i.test(dest)) throw new Error('Slack sent a web page instead of the file; does the bot token have files:read?')
  // Streamed to disk, never held whole; a partial file never takes the real name.
  mkdirSync(dirname(dest), { recursive: true, mode: 0o700 })
  const part = `${dest}.part`
  const fd = openSync(part, 'w', 0o600)
  try {
    let size = 0
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      size += chunk.length
      if (size > maxBytes) throw new Error(`over ${maxBytes / 1024 / 1024} MB`)
      writeSync(fd, chunk)
    }
    closeSync(fd)
    renameSync(part, dest)
  } catch (err) {
    try { closeSync(fd) } catch {}
    rmSync(part, { force: true })
    throw err
  }
}

/** One file a reply attaches, checked: an absolute path to a plain file, its name as Slack shows it, and its size. */
export type Upload = { path: string; name: string; size: number }

/**
 * The files a reply attaches, checked before anything is posted, or why not. A write-confined session's paths have already been checked against what it may read
 * and swapped for daemon-owned copies (app/bridge-dispatch.ts); a restricted session attaches none. The rest is what any send holds to (checkSendable),
 * with as many files as a Slack message takes.
 */
export function checkUploads(files: readonly string[]): Upload[] {
  try {
    return checkSendable(files, UPLOAD_MAX_FILES).map(f => ({ ...f, name: basename(f.path) }))
  } catch (err) { throw new Error(`nothing was posted: ${err instanceof Error ? err.message : String(err)}`) }
}

/** A file Slack took: its name, and Slack's id for it when Slack gave one. */
export type UploadedFile = { name: string; id?: string }

/** How each file ended: uploaded (into the conversation when one was given), or why not in one line, and whether it may have been uploaded all the same. */
export type UploadResult = { uploaded: UploadedFile[]; failed: { name: string; why: string; unknown: boolean }[] }

const why = (err: unknown) => (err instanceof Error ? err.message : String(err)).split('\n')[0]!

/**
 * Uploads `files` one by one into `channel` (in `threadTs`'s thread when given), or, with no channel, shared nowhere. One that fails is listed with
 * why, in one line, and the rest still go. Nothing is retried: a retry after an unknown outcome could share a file twice. A file read again is
 * checked again (its path may lead elsewhere by now).
 */
export async function uploadSlackFiles(client: Pick<WebClient, 'files'>, channel: string | undefined, threadTs: string | undefined, files: readonly Upload[]): Promise<UploadResult> {
  const out: UploadResult = { uploaded: [], failed: [] }
  for (const f of files) {
    let bytes: Buffer
    try {
      assertSendable(f.path)
      bytes = readFileSync(f.path)
      if (bytes.length > MAX_ATTACHMENT_BYTES) throw new Error(`it grew past ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB after it was checked`)
    } catch (err) { out.failed.push({ name: f.name, why: why(err), unknown: false }); continue }
    let id: string | undefined
    try {
      id = await deadline(uploadFile(client, channel, threadTs, bytes, f.name), SLACK_UPLOAD_BACKSTOP_MS)
    } catch (err) {
      const w = why(err)
      out.failed.push({ name: f.name, why: /missing_scope/.test(w) ? `${w} (the app needs the files:write bot scope)` : w, unknown: outcomeUnknown(w) })
      continue
    }
    out.uploaded.push({ name: f.name, ...(id && { id }) })
  }
  return out
}

/** The result's line for the files: what was shared (with Slack's ids), and each failure with why; one Slack gave no clear answer for may be in the conversation already. */
export function uploadLine(r: UploadResult): string {
  const parts: string[] = []
  if (r.uploaded.length) parts.push(`attached ${r.uploaded.length} file${r.uploaded.length === 1 ? '' : 's'} (${r.uploaded.map(f => f.id ? `${f.name} ${f.id}` : f.name).join(', ')})`)
  for (const f of r.failed) parts.push(f.unknown ? `${f.name} may have attached (no clear answer from Slack: ${f.why}); check before resending it` : `${f.name} did not attach: ${f.why}`)
  return parts.join('; ')
}

/** Where a reply's first message landed: its channel, its thread when it was posted in one, its ts, and its link when the workspace's address is known. */
export type Landed = { channel: string; threadTs?: string; ts: string; permalink?: string }

/** Where a post's first message `ts` is: in `channel`, in `thread` when there is one, with its link when the workspace's address is known. */
const placedAt = (workspaceUrl: string | undefined, channel: string, thread: string | undefined, ts: string): Landed =>
  ({ channel, ...(thread && { threadTs: thread }), ts, ...(workspaceUrl && { permalink: archiveUrl(workspaceUrl, channel, ts, thread) }) })

/** A link to the post, or where it is when the workspace's address is not known. */
const postedAt = (p: Landed): string => p.permalink ?? `message ${p.ts} in ${p.channel}${p.threadTs ? `, thread ${p.threadTs}` : ''}`

/** A reply's files: checked before its text, and how to send them after it, where its first message landed. */
export type ReplyFiles = { uploads: readonly Upload[]; send: (files: readonly Upload[], landed: Landed) => Promise<UploadResult> }

/**
 * A reply with no idempotency_key: `post` (which calls `landed` with its first message's ts), then its files where that landed. The result is the
 * post's, the files' line, and its first message's link when it landed where it was meant to (edit_message and delete_message take the link, so a
 * caller can change or take back what it posted). A post that throws says its files were not sent (they go only after the text).
 */
export async function postThenFiles(workspaceUrl: string | undefined, channel: string, thread: string | undefined, post: (landed: (ts: string) => void) => Promise<string>, files: ReplyFiles): Promise<string> {
  let landed: Landed | undefined
  const posting = post(ts => { landed ??= placedAt(workspaceUrl, channel, thread, ts) })
  const said = await (files.uploads.length ? posting.catch((err: unknown) => { throw new Error(`${err instanceof Error ? err.message : String(err)}; its files were not sent`) }) : posting)
  const filesLine = !files.uploads.length ? '' : !landed ? '; the files were not attached anywhere: the text did not land where it was meant to' : `; ${uploadLine(await files.send(files.uploads, landed))}`
  return `${said}${filesLine}${landed ? `; its link: ${postedAt(landed)}` : ''}`
}
