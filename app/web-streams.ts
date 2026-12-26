// The pages that are open: what each is told as it happens, and which devices have the app on screen.

import { nowMs } from '../shared/clock.js'
import { HEARD_MS } from '../shared/constants.js'
import type { PageEvent } from '../shared/web-api.js'

/** A page this many events behind is dropped: it reconnects and reads again. */
const MAX_UNREAD_EVENTS = 500

/** The device a page is on, undefined on the operator's own machine; and whether it may still be told anything, asked before each event. */
type Page = { device?: string; mayStay?: () => boolean }

export function openPages() {
  /** A page holds its stream only while it is on screen (web/live.ts). */
  const streams = new Map<ReadableStreamDefaultController<string>, Page>()
  /** When each device last made an `/api/` request with this hydra on its screen, ms; and those that show another hydra. */
  const heard = new Map<string, number>(), behind = new Set<string>()
  const lastHeard = (device: string): number => heard.get(device) ?? 0
  return {
    /** Whether any page is open. */
    any: () => streams.size > 0,
    /** Answers with a stream of every later event. */
    open(page: Page): Response {
      let stream: ReadableStreamDefaultController<string>
      return new Response(new ReadableStream<string>({
        start(c) { stream = c; streams.set(c, page); c.enqueue(': connected\n\n') },
        cancel() { streams.delete(stream) },
      }, new CountQueuingStrategy({ highWaterMark: MAX_UNREAD_EVENTS })), { headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-store' } })
    },
    tell(event: PageEvent): void {
      for (const [s, { mayStay }] of streams) {
        if (mayStay?.() === false) { streams.delete(s); s.close(); continue }
        s.enqueue(`data: ${JSON.stringify(event)}\n\n`)
        if (s.desiredSize! <= 0) { streams.delete(s); s.close() }
      }
    },
    /** A device asked for something, which says whether this hydra is on its screen (`?behind`: another is). */
    noteAsked(device: string, req: Request): void {
      const { pathname, searchParams } = new URL(req.url)
      if (searchParams.has('behind')) behind.add(device)
      else if (req.method === 'GET' && (pathname === '/api/here' || pathname === '/api/events')) behind.delete(device)
      // The page itself is asked for before it can say which hydra it shows.
      if (!behind.has(device) && pathname.startsWith('/api/')) heard.set(device, nowMs())
    },
    lastHeard,
    /** The device has the app on screen, with this hydra shown. */
    onScreen: (device: string): boolean => !behind.has(device) && nowMs() - lastHeard(device) < HEARD_MS && [...streams.values()].some(p => p.device === device),
  }
}
