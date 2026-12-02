// Files in and out of Slack, through one app's bot: the download of a file a message carries, and the files a specialist's reply attaches,
// uploaded as the gateway uploads its own (shared/slack-client.ts uploadFile).
import { mkdirSync, openSync, writeSync, closeSync, renameSync, rmSync, readFileSync } from 'fs'
import { basename, dirname } from 'path'
import { assertSendable, checkSendable } from '../../infra/util.js'
import { uploadFile } from '../../shared/slack-client.js'
import { MAX_ATTACHMENT_BYTES, SLACK_UPLOAD_BACKSTOP_MS } from '../../shared/constants.js'
import { outcomeUnknown } from './outcome.js'
import type { PostedFile } from '../../infra/idempotency.js'
export type { PostedFile }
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

/** How each file of a reply ended: shared into the conversation, or why not in one line, and whether it may have been shared all the same. */
export type UploadResult = { shared: PostedFile[]; failed: { name: string; why: string; unknown: boolean }[] }

const why = (err: unknown) => (err instanceof Error ? err.message : String(err)).split('\n')[0]!

/**
 * Uploads `files` one by one into `channel` (in `threadTs`'s thread when given). One that fails is listed with why, in one line, and the rest still go.
 * Nothing is retried: a retry after an unknown outcome could share a file twice. A file read again is checked again (its path may lead elsewhere by now).
 * `shared` hears of each file the moment Slack takes it, and of each Slack gave no clear answer for (`unknown`).
 */
export async function uploadSlackFiles(client: Pick<WebClient, 'files'>, channel: string, threadTs: string | undefined, files: readonly Upload[], shared: (f: PostedFile) => void = () => {}): Promise<UploadResult> {
  const out: UploadResult = { shared: [], failed: [] }
  for (const f of files) {
    let bytes: Buffer
    try {
      assertSendable(f.path)
      bytes = readFileSync(f.path)
      if (bytes.length > MAX_ATTACHMENT_BYTES) throw new Error(`it grew past ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB after it was checked`)
    } catch (err) { out.failed.push({ name: f.name, why: why(err), unknown: false }); continue }
    let timer: ReturnType<typeof setTimeout> | undefined
    let id: string | undefined
    try {
      id = await Promise.race([
        uploadFile(client, channel, threadTs, bytes, f.name),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), SLACK_UPLOAD_BACKSTOP_MS) }),
      ]).finally(() => clearTimeout(timer))
    } catch (err) {
      const w = why(err)
      const unknown = outcomeUnknown(w)
      out.failed.push({ name: f.name, why: /missing_scope/.test(w) ? `${w} (the app needs the files:write bot scope)` : w, unknown })
      // It may be in the conversation: the caller hears of it as it hears of one Slack took, the moment it is known.
      if (unknown) try { shared({ name: f.name, unknown: true }) } catch {}
      continue
    }
    // Slack took it: shared, whatever becomes of the caller's record of it (a failed write there is no reason to call the file failed and send it again).
    const done = { name: f.name, ...(id && { id }) }
    out.shared.push(done)
    try { shared(done) } catch {}
  }
  return out
}

/** A sent file as a result names it: its name, then Slack's id, or that Slack gave no clear answer for it. */
export const fileName = (f: PostedFile) => f.unknown ? `${f.name} (no clear answer from Slack: it may be there)` : f.id ? `${f.name} ${f.id}` : f.name

/** The result's line for the files: what was shared (with Slack's ids), and each failure with why; one Slack gave no clear answer for may be in the conversation already. */
export function uploadLine(r: UploadResult): string {
  const parts: string[] = []
  if (r.shared.length) parts.push(`attached ${r.shared.length} file${r.shared.length === 1 ? '' : 's'} (${r.shared.map(fileName).join(', ')})`)
  for (const f of r.failed) parts.push(f.unknown ? `${f.name} may have attached (no clear answer from Slack: ${f.why}); check before resending it` : `${f.name} did not attach: ${f.why}`)
  return parts.join('; ')
}
