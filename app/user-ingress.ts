/**
 * Per-session FIFO for routed user messages. A slot is reserved synchronously
 * at routing time, so slow payload enrichment (attachment download,
 * transcription) on message A cannot let a later message B overtake it.
 */

import type { DeliveryResult } from '../engines/engine-adapter.js'
import type { InboundMessage } from '../gateways/gateway.js'
import { operatorReplied } from '../infra/home-status.js'
import { fromOperator } from '../sessions/access.js'
import { transport } from '../sessions/bridge-transport.js'
import { registry } from '../sessions/registry.js'

const tails = new Map<string, Promise<void>>()

// ponytail: a hung predecessor only delays the next message this long, then
// ordering degrades to best-effort rather than wedging the session. Sized above
// the 60s default transcription timeout plus download/thread-fetch time.
export const INGRESS_WAIT_CAP_MS = 180_000
// A `!` interrupt that never settles (engine bug) must not hold its message forever.
export const INTERRUPT_WAIT_CAP_MS = 30_000

/**
 * `before` (a `!` interrupt) is awaited inside the slot, so the message is
 * admitted only after it settles; its failure is logged, never fatal.
 */
export function reserveUserIngress(
  sessionId: string,
  task: () => Promise<void>,
  opts: { before?: Promise<unknown>; capMs?: number; beforeCapMs?: number } = {},
): Promise<void> {
  const { before, capMs = INGRESS_WAIT_CAP_MS, beforeCapMs = INTERRUPT_WAIT_CAP_MS } = opts
  // Handle an early rejection now; the slot still observes it below.
  before?.catch(() => {})
  const previous = tails.get(sessionId) ?? Promise.resolve()
  let timer: ReturnType<typeof setTimeout> | undefined
  const capped = Promise.race([
    previous,
    new Promise<void>(resolve => { timer = setTimeout(resolve, capMs) }),
  ]).finally(() => clearTimeout(timer))
  const run = capped.then(async () => {
    if (before) {
      let beforeTimer: ReturnType<typeof setTimeout> | undefined
      const timedOut = new Promise<void>(resolve => {
        beforeTimer = setTimeout(() => {
          process.stderr.write(`daemon: interrupt for ${sessionId} unsettled after ${beforeCapMs}ms, delivering anyway\n`)
          resolve()
        }, beforeCapMs)
      })
      try { await Promise.race([before, timedOut]) } catch (err) {
        process.stderr.write(`daemon: interrupt failed for ${sessionId}: ${err instanceof Error ? err.message : err}\n`)
      } finally { clearTimeout(beforeTimer) }
    }
    await task()
  })
  const tail = run.catch(err => {
    process.stderr.write(`daemon: user ingress task failed for ${sessionId}: ${err}\n`)
  })
  tails.set(sessionId, tail)
  void tail.finally(() => { if (tails.get(sessionId) === tail) tails.delete(sessionId) })
  return run
}

/**
 * Whether the session took the message; `sent` is absent for one typed into its pane or held for its next idle. Taken in the session's own
 * thread, the operator's words answer the questions it had asked when they were sent; what a tap says, and words it only overheard, answer none.
 */
export async function tookMessage(sent: Promise<DeliveryResult> | undefined, sessionId: string, msg: InboundMessage): Promise<boolean> {
  if (sent && (await sent).status !== 'accepted') return false
  const info = registry.get(transport.current(sessionId))
  if (info?.threadId === registry.resolveThreadId(msg) && fromOperator(msg) && !msg.tapped) operatorReplied(info, msg.createdAt.getTime(), msg.id)
  return true
}
