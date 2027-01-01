// A chat's files over HTTP. The browser never names a path: it names a message of the chat and which of its files.

import { filesOf } from '../infra/web-files.js'
import type { PostRequest, WrittenTo } from '../shared/web-api.js'
import { imageType, MAX_FILES, previewHeaders } from '../shared/web-files.js'

export const isWrittenTo = (v: unknown): v is WrittenTo => typeof v === 'string' || typeof (v as { crashed?: unknown } | null)?.crashed === 'string'

/** The ids of uploads one message or start may name. */
export const isFileIds = (v: unknown): v is string[] => Array.isArray(v) && v.length <= MAX_FILES && v.every(f => typeof f === 'string')

/** A page's message, or undefined for anything else: words, files, or both. */
export async function postRequest(req: Request): Promise<PostRequest & { files: string[] } | undefined> {
  const body = await req.json().catch(() => undefined) as Partial<Record<keyof PostRequest, unknown>> | null | undefined
  const { key, text, files = [], session, asks, about, after } = body ?? {}
  if (typeof key !== 'string' || !key.trim() || typeof text !== 'string') return undefined
  if (!isFileIds(files)) return undefined
  if (session !== undefined && !isWrittenTo(session) || after !== undefined && typeof after !== 'string') return undefined
  if (about !== undefined && typeof about !== 'string') return undefined
  if (asks !== undefined && !(Array.isArray(asks) && asks.every(a => typeof a === 'string'))) return undefined
  return text.trim() || files.length ? { key, text, files, session, asks, about, after } : undefined
}

/** The chat a file is being sent to; undefined for any other request. */
export const uploadTo = (req: Request): string | undefined => req.method === 'POST' ? /^\/api\/chats\/([^/]+)\/files$/.exec(URL.parse(req.url)?.pathname ?? '')?.[1] : undefined

/** Whether a request uploads audio to transcribe. */
export const isTranscribe = (req: Request): boolean => req.method === 'POST' && URL.parse(req.url)?.pathname === '/api/transcribe'

/** Whether a write carries raw `application/octet-stream` bytes rather than JSON. */
export const isBinaryWrite = (req: Request): boolean => !!uploadTo(req) || isTranscribe(req)

/** One file of a chat. Nothing here runs or is drawn as a page, even opened by its own address. */
export function fileResponse(thread: string, message: string, index: number): Response | undefined {
  const file = filesOf(thread, message)[index]
  if (!file) return undefined
  const type = imageType(file.name)
  return new Response(Bun.file(file.path), { headers: {
    'content-type': type ?? 'application/octet-stream', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; sandbox",
    'cross-origin-resource-policy': 'same-origin', 'cache-control': 'private, max-age=3600',
    'content-disposition': `${type ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(file.name)}`,
  } })
}

/** A page or a drawing of a chat, for Preview to show. Any other file is only ever a download. */
export function previewResponse(req: Request, [thread, message, index]: [string, string, number], framedBy: readonly string[]): Response | undefined {
  const file = filesOf(thread, message)[index], headers = file && previewHeaders(req, file.name, framedBy)
  return headers && new Response(Bun.file(file!.path), { headers })
}
