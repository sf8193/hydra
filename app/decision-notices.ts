// What hydra tells a decision's thread (an answer, an expiry, a why) and holds when no session can hear it. `toThread` refuses a thread
// with no session record, or a dead session, before anything is queued, so a notice for a thread between sessions would be lost with
// only a warning. It is held here, in `decision-notices.json` in the state folder (it survives a restart), and delivered once when a
// session next registers in that thread.
import { existsSync, readFileSync } from 'fs'
import { join } from 'path'
import { atomicWriteFileSync } from '../infra/atomic-write.js'
import { STATE_DIR } from '../infra/config.js'
import { on } from '../infra/event-bus.js'
import { toThread, type DeliverOutcome } from './targets.js'

export const DECISION_NOTICES = 'decision-notices.json'
type Held = Record<string, string[]>

function read(stateDir: string): Held {
  const path = join(stateDir, DECISION_NOTICES)
  if (!existsSync(path)) return {}
  try {
    const v: unknown = JSON.parse(readFileSync(path, 'utf8'))
    return v && typeof v === 'object' && !Array.isArray(v) ? v as Held : {}
  } catch { return {} }   // unreadable holds nothing: the warning posted in the thread already said the notice was not delivered
}

const write = (stateDir: string, held: Held) => atomicWriteFileSync(join(stateDir, DECISION_NOTICES), JSON.stringify(held, null, 1) + '\n', 0o600)

function hold(stateDir: string, thread: string, text: string): void {
  const held = read(stateDir)
  write(stateDir, { ...held, [thread]: [...held[thread] ?? [], text] })
}

/** Removes and returns a thread's held notices, before any is delivered, so two registrations cannot deliver one twice. */
function take(stateDir: string, thread: string): string[] {
  const { [thread]: texts = [], ...rest } = read(stateDir)
  if (texts.length) write(stateDir, rest)
  return texts
}

const send = (thread: string, text: string) => toThread(thread, text, { initiator: 'decision', source: 'decision', queue: true }, false)

/** Tells the session in `thread`. A notice no session can take is held for the next one; the outcome is still returned, so the caller says it was not delivered. */
export async function tellThread(thread: string, text: string, stateDir = STATE_DIR): Promise<DeliverOutcome> {
  const r = await send(thread, text)
  if (!r.ok) hold(stateDir, thread, text)
  return r
}

/** Delivers what was held for `thread`, each at most once: one that still cannot be delivered is held again. */
export async function deliverHeld(thread: string, stateDir = STATE_DIR): Promise<void> {
  for (const text of take(stateDir, thread)) {
    const r = await send(thread, text).catch(e => ({ ok: false as const, reason: (e as Error).message }))
    if (!r.ok) hold(stateDir, thread, text)
  }
}

/** Forgets a thread's held notices: a destroyed thread has no session to tell, now or later. */
function drop(stateDir: string, thread: string): void { take(stateDir, thread) }

const deliverIn = (threadId: string) => { void deliverHeld(threadId).catch(e => process.stderr.write(`daemon: decision notices for ${threadId}: ${(e as Error).message}\n`)) }

export function bindDecisionNotices(): () => void {
  // Either order of a session's two arrivals delivers: its bridge registering, and its taking the thread (a restricted session's bridge can come first).
  const offs = [
    on('session:bridge-registered', ({ threadId }) => deliverIn(threadId), 'decisions: deliver the notices held for a thread when a session registers in it'),
    on('thread:claimed', ({ threadId }) => deliverIn(threadId), 'decisions: deliver the notices held for a thread when a session takes it, for a bridge that registered first'),
    on('thread:destroyed', ({ threadId }) => drop(STATE_DIR, threadId), 'decisions: drop the notices held for a destroyed thread'),
  ]
  return () => { for (const off of offs) off() }
}
