// Who may come in to the web server, and what one who may not is told. Two doors: a request on the operator's own machine is theirs, with no
// login, and what is refused there is another website open in their browser; one forwarded from another device must name this machine and
// carry their Tailscale login from a listed device. Every request passes here, the page, a read, a write and the event stream alike.

import { nowMs } from '../shared/clock.js'
import { COPIES } from '../shared/web-hydras.js'
import { uploadTo } from './web-files.js'

/** The second door, where every request is from another device: who may pass, and what this machine is called. */
export type RemoteDoor = { port: number; login: () => string | undefined; devices: () => readonly string[]; machine: () => Promise<string | undefined>
  /** The other hydras' pages it also answers, by origin. */
  pages: () => readonly string[]
  /** The other hydras its own page shows, by name. */
  hydras: Readonly<Record<string, string>> }

/**
 * Why the door a request came in by does not take it, or undefined. The door decides what a request is, never what it says of itself:
 * another device can send any Host.
 */
async function notHere(req: Request, door: RemoteDoor | undefined): Promise<string | undefined> {
  const host = (req.headers.get('host') ?? '').toLowerCase()
  const name = host.replace(/:\d+$/, ''), wrong = `host "${host}" is not this machine`
  if (!door) {
    // Serve adds these to all it forwards, so one pointed here by mistake gets nothing in, whatever Host it carries.
    if ([...req.headers.keys()].some(k => k === 'x-forwarded-for' || k.startsWith('tailscale-'))) return 'this was forwarded from another device'
    // A hostile page can point its own name at 127.0.0.1; the Host it then sends is still its own.
    return name === 'localhost' || name === '127.0.0.1' ? undefined : wrong
  }
  const machine = await door.machine()
  if (!machine) return 'tailscale has not said what this machine is called'
  if (name !== machine) return wrong
  return mayEnter(req, door)
}

/** Why it is not from the operator's login on a listed device, or undefined; asked again for a stream that is still open. */
function mayEnter(req: Request, door: RemoteDoor): string | undefined {
  // Serve sets both itself, replacing what a client sent; a tagged device gets no login.
  const login = door.login()?.toLowerCase()
  if (!login || req.headers.get('tailscale-user-login')?.toLowerCase() !== login) return 'this hydra is not yours'
  // A second address in the header matches no listed one.
  return door.devices().includes(req.headers.get('x-forwarded-for') ?? '') ? undefined : 'this device is not on the list'
}

/** Drops the page and what it read, of the other hydras it shows too, which a device off the list must not open again. What it never sent stays: those are the operator's words. */
const NOT_YOURS = `<!doctype html><meta name="viewport" content="width=device-width"><p>This hydra isn't yours.</p><script>
for (const k of Object.keys(localStorage)) if (${COPIES}.test(k)) localStorage.removeItem(k)
self.caches?.keys().then(all => all.forEach(k => caches.delete(k)))
</script>`

/** A line for a refused device, at most once a minute each: it retries by itself, and a stranger can ask without end. */
const REFUSAL_EVERY_MS = 60_000
const refusedAt = new Map<string, number>()
function noteRefusal(from: string, why: string): void {
  if (nowMs() - (refusedAt.get(from) ?? -Infinity) < REFUSAL_EVERY_MS) return
  if (refusedAt.size > 100) refusedAt.clear()   // only something on this Mac can make up addresses
  refusedAt.set(from, nowMs())
  process.stderr.write(`daemon: web: refused ${from.slice(0, 80)}: ${why.slice(0, 200)}\n`)
}

/** The listed page of another hydra a request came from. It says nothing of whether its device may come in. */
const otherPage = (req: Request, door: RemoteDoor | undefined): string | undefined => door?.pages().find(p => p === req.headers.get('origin'))

/** Whether a request uploads audio to transcribe. */
export const isTranscribe = (req: Request): boolean => req.method === 'POST' && URL.parse(req.url)?.pathname === '/api/transcribe'

/** Why a request is another website's doing, or undefined. No Origin (curl, an agent) is not a browser's cross-site write. `page`: a listed one it came from. */
function crossSite(req: Request, page?: string): string | undefined {
  const host = req.headers.get('host') ?? ''
  const origin = req.headers.get('origin')
  if (origin !== null && origin !== page && origin.replace(/^https?:\/\//, '') !== host) return `origin "${origin}" is not this page`
  if (req.method === 'GET') return undefined
  // A form on another site can post text without asking first; it can post neither of these.
  const takes = uploadTo(req) || isTranscribe(req) ? 'application/octet-stream' : 'application/json'
  if (!req.headers.get('content-type')?.startsWith(takes)) return `a write takes ${takes}`
  return undefined
}

/** Who was let in: the operator's own machine, of which there is nothing to say, or a device on the network. */
export type Visitor = { device?: undefined; from?: undefined; mayStay?: undefined } | {
  device: string
  /** The listed page of another hydra it came from. */
  from?: string
  /** Whether it would still be let in: asked again for a stream that stays open. */
  mayStay: () => boolean
}

/** Answers the request with `inside` when it may come in, else says why not. `door`: undefined for the operator's own machine. */
export async function throughDoor(req: Request, door: RemoteDoor | undefined, inside: (who: Visitor) => Promise<Response>): Promise<Response> {
  const from = otherPage(req, door)
  const res = await refusal(req, door, from) ?? await inside(door ? {
    device: req.headers.get('x-forwarded-for')!,
    from,
    mayStay: () => mayEnter(req, door) === undefined && (!from || otherPage(req, door) !== undefined),
  } : {})
  // Another hydra's page may read what it is told, a refusal too: it tells one that will not have this device from one that is asleep.
  if (from) { res.headers.set('access-control-allow-origin', from); res.headers.append('vary', 'origin') }
  return res
}

/** What one who may not come in is told, or what the door answers by itself; undefined lets the request in. */
async function refusal(req: Request, door: RemoteDoor | undefined, from: string | undefined): Promise<Response | undefined> {
  // Not a refusal of the device, so no `off`: the page keeps what it has and tries again.
  if (door && !await door.machine()) return new Response('tailscale has not said what this machine is called', { status: 503 })
  const stranger = await notHere(req, door)
  if (stranger && door) {
    noteRefusal(req.headers.get('x-forwarded-for') || 'an unnamed device', stranger)
    if (req.method === 'GET' && URL.parse(req.url)?.pathname === '/') return new Response(NOT_YOURS, { status: 403, headers: { 'content-type': 'text/html; charset=utf-8' } })
    // `off`: this device may no longer come in, and the page clears what it kept.
    return Response.json({ error: stranger, off: true }, { status: 403 })
  }
  // A browser asks before another page's write. Only a listed page's is answered; this hydra's own never asks.
  if (!stranger && from && req.method === 'OPTIONS') return new Response(null, { status: 204, headers: { 'access-control-allow-methods': 'GET, POST', 'access-control-allow-headers': 'content-type', 'access-control-max-age': '600' } })
  const why = stranger ?? crossSite(req, from)
  return why === undefined ? undefined : Response.json({ error: why }, { status: 403 })
}
