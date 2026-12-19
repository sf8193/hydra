// What hydra tells a decision's thread (an answer, an expiry, a why) and holds when no session can hear it. `toThread` refuses a thread
// with no session record, or a dead session, before anything is queued, so a notice for a thread between sessions would be lost with
// only a warning. It is held here, in `decision-notices.json` in the state folder (it survives a restart), before it is sent and until a
// session took it, and delivered when a session next registers in that thread or at the next sweep: at least once, its id and token
// making a repeat safe. A notice goes only to the session in its own thread, and one older than a day is dropped.
import { randomBytes } from 'crypto'
import { existsSync, readFileSync } from 'fs'
import { join } from 'path'
import { atomicWriteFileSync } from '../infra/atomic-write.js'
import { STATE_DIR } from '../infra/config.js'
import { decisionsEnabled } from '../infra/hydra-config.js'
import { on } from '../infra/event-bus.js'
import { toThread, type DeliverOutcome } from './targets.js'

export const DECISION_NOTICES = 'decision-notices.json'
/** A held notice older than this is dropped: it would reach a session with no memory of the question, days later. */
export const NOTICE_MAX_AGE_MS = 24 * 3_600_000
type Notice = { id: string; text: string; at: number }
type Held = Record<string, Notice[]>

function read(stateDir: string): Held {
  const path = join(stateDir, DECISION_NOTICES)
  if (!existsSync(path)) return {}
  try {
    const v: unknown = JSON.parse(readFileSync(path, 'utf8'))
    return v && typeof v === 'object' && !Array.isArray(v) ? v as Held : {}
  } catch { return {} }   // unreadable holds nothing: the warning posted in the thread already said the notice was not delivered
}

const write = (stateDir: string, held: Held) => atomicWriteFileSync(join(stateDir, DECISION_NOTICES), JSON.stringify(held, null, 1) + '\n', 0o600)

/** Written before the notice is sent, so a restart between the close line and the send loses nothing; removed once the send succeeded. */
function hold(stateDir: string, thread: string, text: string, now: number): Notice {
  const held = read(stateDir)
  const notice = { id: randomBytes(5).toString('hex'), text, at: now }
  write(stateDir, { ...held, [thread]: [...held[thread] ?? [], notice] })
  return notice
}

function release(stateDir: string, thread: string, ids: string[]): void {
  const { [thread]: notices = [], ...rest } = read(stateDir)
  const left = notices.filter(n => !ids.includes(n.id))
  if (left.length !== notices.length) write(stateDir, left.length ? { ...rest, [thread]: left } : rest)
}

/** What a notice's send came to: a session took it, or why none did. */
export type Told = { ok: true } | { ok: false; held: boolean; reason: string }

/** What the operator reads after a notice was not taken: the reason, and what is true of the notice. Held, it is delivered when a session in the thread can take it; not held, nothing will tell the session, so the operator must. */
export const notTold = (r: Extract<Told, { ok: false }>): string =>
  `${r.reason}. ${r.held ? 'It is held and delivered when a session in this thread can take it.' : 'It was not kept: tell the session again.'}`

/** Notices being sent now, so a registration or a sweep does not send one a second time while its first send is in flight. */
const sending = new Set<string>()

const send = (thread: string, text: string) => toThread(thread, text, { initiator: 'decision', source: 'decision', queue: true }, false)

/** One attempt: the notice is released only when a session took it. It is delivered at least once; its id and token make a repeat safe for the session. */
async function attempt(stateDir: string, thread: string, n: Notice): Promise<Told> {
  // A delivery that began before this one may have sent it already, or be sending it: telling the session twice is safe, but needless.
  if (sending.has(n.id)) return { ok: false, held: true, reason: 'its send is in flight' }
  if (!(read(stateDir)[thread] ?? []).some(h => h.id === n.id)) return { ok: true }
  sending.add(n.id)
  try {
    const r = await send(thread, n.text).catch((e): DeliverOutcome => ({ ok: false, exit: 5, reason: (e as Error).message }))
    if (r.ok) release(stateDir, thread, [n.id])
    return r.ok ? { ok: true } : { ok: false, held: true, reason: r.reason }
  } finally { sending.delete(n.id) }
}

/** Tells the session in `thread`. The notice is held first, before the send, and stays held until a session took it: the next registration
 *  in the thread, or the sweep, delivers it. The outcome is returned, so the caller says it was not delivered, and whether it is held. A failure
 *  to hold is returned, never thrown: a notice that could not be written down is a notice not told and not kept (logged), and the caller goes on
 *  with its own step, a card's buttons or the next expiry. */
export async function tellThread(thread: string, text: string, stateDir = STATE_DIR, now = Date.now()): Promise<Told> {
  let notice: Notice
  try { notice = hold(stateDir, thread, text, now) } catch (e) {
    process.stderr.write(`daemon: decision notice for ${thread} could not be held: ${(e as Error).message}\n`)
    return { ok: false, held: false, reason: 'it could not be written down to hold' }
  }
  return attempt(stateDir, thread, notice)
}

/** Delivers what is held for `thread`: each is released when a session takes it, and stays held when none can. One older than a day is dropped, and the log says so. */
export async function deliverHeld(thread: string, stateDir = STATE_DIR, now = Date.now()): Promise<void> {
  const notices = read(stateDir)[thread] ?? []
  const stale = notices.filter(n => now - n.at > NOTICE_MAX_AGE_MS)
  if (stale.length) {
    release(stateDir, thread, stale.map(n => n.id))
    process.stderr.write(`daemon: decision notices for ${thread}: dropped ${stale.length} held for more than ${NOTICE_MAX_AGE_MS / 3_600_000} h\n`)
  }
  for (const n of notices.filter(n => !stale.includes(n) && !sending.has(n.id))) await attempt(stateDir, thread, n)
}

/** `deliverHeld` for every thread with a notice held: what a registration alone could not deliver (a session already registered, but stuck on a dialog). */
export async function deliverAllHeld(stateDir = STATE_DIR, now = Date.now()): Promise<void> {
  for (const thread of Object.keys(read(stateDir))) await deliverHeld(thread, stateDir, now)
}

/** Forgets a thread's held notices: a destroyed thread has no session to tell, now or later. */
function drop(stateDir: string, thread: string): void { release(stateDir, thread, (read(stateDir)[thread] ?? []).map(n => n.id)) }

const deliverIn = (threadId: string) => { if (decisionsEnabled()) void deliverHeld(threadId).catch(e => process.stderr.write(`daemon: decision notices for ${threadId}: ${(e as Error).message}\n`)) }

export function bindDecisionNotices(): () => void {
  // Either order of a session's two arrivals delivers: its bridge registering, and its taking the thread (a restricted session's bridge can come first).
  const offs = [
    on('session:bridge-registered', ({ threadId }) => deliverIn(threadId), 'decisions: deliver the notices held for a thread when a session registers in it'),
    on('thread:claimed', ({ threadId }) => deliverIn(threadId), 'decisions: deliver the notices held for a thread when a session takes it, for a bridge that registered first'),
    on('thread:destroyed', ({ threadId }) => { if (decisionsEnabled()) drop(STATE_DIR, threadId) }, 'decisions: drop the notices held for a destroyed thread'),
  ]
  return () => { for (const off of offs) off() }
}
