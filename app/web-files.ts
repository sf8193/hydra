// Files on the web page: what the operator attaches, on its way to a session as any gateway's attachment, and any file of a chat, served
// back. The browser never names a path: it names a message of the chat and which of its files.

import { randomUUID } from 'crypto'
import type { Upload } from '../gateways/gateway.js'
import { checkSendable } from '../infra/util.js'
import type { ChatMessage } from '../shared/chat-entry.js'
import type { PageEvent, PostRequest } from '../shared/web-api.js'
import { fileName, imageType, MAX_FILES } from '../shared/web-files.js'
import { attachmentStore } from './attachment-target.js'

const MAX_NAME = 200

/** A page's message, or undefined for anything else: words, files, or both. */
export async function postRequest(req: Request): Promise<Required<PostRequest> | undefined> {
  const body = await req.json().catch(() => undefined) as Partial<Record<keyof PostRequest, unknown>> | null | undefined
  const { key, text, files = [] } = body ?? {}
  if (typeof key !== 'string' || !key.trim() || typeof text !== 'string') return undefined
  if (!Array.isArray(files) || files.length > MAX_FILES || !files.every(f => typeof f === 'string')) return undefined
  return text.trim() || files.length ? { key, text, files } : undefined
}

/** One file of a chat. Nothing here runs or is drawn as a page, even opened by its own address. */
function serve(path: string): Response | undefined {
  // The rule a session's own send was held to, asked again: what is at a path can change.
  try { checkSendable([path], 1) } catch { return undefined }
  const type = imageType(path)
  return new Response(Bun.file(path), { headers: {
    'content-type': type ?? 'application/octet-stream', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; sandbox",
    'cross-origin-resource-policy': 'same-origin', 'cache-control': 'private, max-age=3600',
    'content-disposition': `${type ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(fileName(path))}`,
  } })
}

/** `messages`: a chat as the page reads it. */
export function chatFiles(messages: (thread: string) => ChatMessage[]) {
  // ponytail: in memory, so a file attached before a restart of hydra and not sent is attached again; its copy stays in the inbox.
  const uploads = new Map<string, Upload>()
  /** The files of what was said since the daemon started, by chat and message: a log has a message only after the page does. */
  const live = new Map<string, () => readonly string[]>()
  return {
    /** Saves a file; the id a message names it by. */
    async take(name: string, data: Uint8Array): Promise<string> {
      const named = name.replace(/[[\]\r\n;]/g, '_').slice(-MAX_NAME) || 'file', id = randomUUID()
      const [path] = await attachmentStore(undefined)([{ name: named, data }])
      uploads.set(id, { name: named, contentType: Bun.file(named).type, size: data.length, path: path!, staged: true })
      return id
    },
    /** Undefined when any of them is not here. */
    named(ids: readonly string[]): Upload[] | undefined {
      const found = ids.flatMap(id => uploads.get(id) ?? [])
      return found.length === ids.length ? found : undefined
    },
    /** `files` moves to where the session was given them, so it is asked each time. */
    posted(thread: string, id: string, files: readonly Upload[]): void { if (files.length) live.set(`${thread} ${id}`, () => files.map(f => f.path)) },
    heard(event: PageEvent): void {
      if (event.type !== 'message' || !event.message.files.length || live.has(`${event.thread} ${event.message.id}`)) return
      const { files } = event.message
      live.set(`${event.thread} ${event.message.id}`, () => files)
    },
    get(thread: string, message: string, index: number): Response | undefined {
      const files = live.get(`${thread} ${message}`)?.() ?? messages(thread).find(m => m.id === message)?.files
      const path = files?.[index]
      return path === undefined ? undefined : serve(path)
    },
  }
}
