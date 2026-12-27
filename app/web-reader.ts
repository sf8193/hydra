// GET and POST /api/reader: what the operator has read and not sent, the same on all of their devices.

import { readReader, writeReader, READER_FILE } from '../infra/web-reader.js'
import { nowMs } from '../shared/clock.js'
import { isWebThread } from '../shared/specialist-name.js'
import { apply, differs, DRAFT_MAX_CHARS, type ReaderResponse, type ReaderWrite } from '../shared/web-reader.js'

const text = (v: unknown): v is string => typeof v === 'string' && v.length <= DRAFT_MAX_CHARS
const time = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)

/** Outside input: a request body as a write, or undefined. `isChat`: a test's stand-in hydra has its own ids. */
export function readerWrite(body: unknown, isChat: (id: string) => boolean = isWebThread): ReaderWrite | undefined {
  const w = (body ?? {}) as Record<string, unknown>
  if (w.kind === 'left' || w.kind === 'got') return { kind: w.kind }
  if (w.kind === 'here') {
    const had = w.had as { seen?: unknown; from?: unknown; to?: unknown } | undefined
    return { kind: 'here', ...(time(had?.seen) && { had: { seen: had.seen, ...(time(had.from) && time(had.to) && { from: had.from, to: had.to }) } }) }
  }
  const { thread, by } = w
  if (typeof thread !== 'string' || !isChat(thread)) return undefined
  if (w.kind === 'opened') return { kind: 'opened', thread }
  if (w.kind === 'seen') {
    const { id, at } = (w.seen ?? {}) as { id?: unknown; at?: unknown }
    return text(id) && text(at) && !Number.isNaN(Date.parse(at)) ? { kind: 'seen', thread, seen: { id, at } } : undefined
  }
  if (w.kind === 'discard') return text(w.other) ? { kind: 'discard', thread, other: w.other } : undefined
  if (!text(w.text)) return undefined
  if (w.kind === 'swap') return text(w.other) ? { kind: 'swap', thread, other: w.other, text: w.text } : undefined
  if (typeof by !== 'string' || !by) return undefined
  return w.kind === 'draft' && time(w.base) && text(w.id) ? { kind: 'draft', thread, text: w.text, base: w.base, by, id: w.id, ...(text(w.was) && { was: w.was }) } : undefined
}

export async function readerRoute(req: Request, changed: () => void, file = READER_FILE): Promise<Response> {
  const now = nowMs()
  if (req.method === 'GET') return Response.json({ ...readReader(file), now } satisfies ReaderResponse)
  const write = readerWrite(await req.json().catch(() => undefined))
  if (!write) return Response.json({ error: 'not a write of the reader' }, { status: 400 })
  const was = readReader(file), next = apply(was, write, now)
  if (!writeReader(next, file)) return Response.json({ error: 'there is no room for it' }, { status: 409 })
  if (differs(was, next)) changed()
  return Response.json({ ...next, now } satisfies ReaderResponse)
}
