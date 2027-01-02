// What ends an ask with nobody clearing it: its PR merged or closed, or the operator wrote back. The facts come as events; sessions/items.ts
// closes the items, and the thread that asked for a merge is told once that its PR ended.

import { githubGql, readPr } from '../connectors/github/pr-merge.js'
import { isMergedPr, recordMergedPr } from '../connectors/github/merged-prs.js'
import { _resetPrEndsForTesting, forgetPrClosed, reopenedSince, tellPrEndedOnce, type PrEnd } from '../connectors/github/pr-end.js'
import { retryWatchFailure } from '../connectors/github/pr-feedback.js'
import { ensureMergeCloseWatch } from '../connectors/github/pr-watch.js'
import type { DeliveryResult } from '../engines/engine-adapter.js'
import type { InboundMessage } from '../gateways/gateway.js'
import { emit, on, type EventMap } from '../infra/event-bus.js'
import { operatorReplied } from '../infra/home-status.js'
import { fromOperator } from '../sessions/access.js'
import { transport } from '../sessions/bridge-transport.js'
import { closeAnswerItems, closeItemsByPr, openMergeAsks, setMergedPrLookup, stampMergeSha } from '../sessions/items.js'
import { registry, threadRegistry } from '../sessions/registry.js'
import { nowMs } from '../shared/clock.js'
import type { PrFacts } from '../shared/web-api.js'
import { canonicalPr, prKey } from '../shared/pr-url.js'
import { attr } from '../shared/untrusted-text.js'
import { deliverToTarget, toSession, type DeliverOpts, type DeliverOutcome } from './targets.js'

export type CloserPorts = {
  /** `to`: a thread, or a guest's session. */
  deliver(t: { to: string }, text: string, opts: DeliverOpts): Promise<DeliverOutcome>
  /** A PR as GitHub has it, and when GitHub was asked. */
  readHead(prUrl: string): Promise<Pick<PrFacts, 'sha' | 'state' | 'title'> & { at: number }>
}
const live: CloserPorts = {
  deliver: (t, text, opts) => { const guest = registry.get(t.to); return guest ? toSession(guest, text, opts) : deliverToTarget(t, text, opts) },
  readHead: async url => { const at = nowMs(); return { ...(await readPr(url, githubGql)).facts, at } },
}
let ports = live

/** The notices of an end under way, by PR, end and who is told. */
const notices = new Map<string, ReturnType<typeof tellEnd>>()

/** As tellEnd. A merge is final, so a second caller shares the notice under way and its failure: the next poll tries again, not this one. A close is not: the PR can close again meanwhile. `onFail` hears why a delivery failed, one shared too. */
export async function notifyPrEndedOnce(end: PrEnd & { title?: string; at?: number }, onFail?: (reason: string) => void): Promise<boolean> {
  const key = `${end.how} ${prKey(end.prUrl)} ${end.to}`
  const notice = (end.how === 'merged' && notices.get(key)) || tellEnd(end).finally(() => notices.delete(key))
  notices.set(key, notice)
  const came = await notice
  if (typeof came === 'string') onFail?.(came)
  return came === true
}

/** Tells the session that asked for the merge, never its parent or its host, that the PR ended. False: it had been told already. A string: why this did not land (its watch tells it then; a guest has none). */
const tellEnd = async ({ title, at, ...end }: PrEnd & { title?: string; at?: number }): Promise<boolean | string> => {
  let came: boolean | string = false
  await tellPrEndedOnce(end, async () => {
    const { prUrl, how, to } = end
    const note = `[PR] ${prUrl}${title ? ` ${attr(title)}` : ''} was ${how === 'merged' ? 'merged' : 'closed without merging'}. Your ask to merge it is closed. Do what comes next.`
    const r = await ports.deliver({ to }, note, { initiator: 'item-closers', source: 'pr-watch', queue: true })
    came = r.ok || r.failure.reason
    if (!r.ok) {
      process.stderr.write(`daemon: items: ${to} was not told that ${prUrl} was ${how}: ${r.failure.reason}\n`)
      if (!retryWatchFailure(r.failure.kind)) return 'drop'
      // The next poll tries again, though the thread had stopped watching or its session has ended. A guest has no watch to do it.
      if (threadRegistry.get(to)) ensureMergeCloseWatch(prUrl, registry.getByThread(to) ?? '', to)
    }
    return r.ok
  }, at)
  return came
}

/** The asks whose own read of the PR's head is under way, by id and rev. */
const reading = new Set<string>()

function onMergeAsked({ threadId, sessionId, asks }: EventMap['items:merge-asked']): void {
  // A guest's watch would be its host's: the poll covers its ask without one.
  const asker = sessionId ? undefined : registry.getByThread(threadId)
  for (const { askId, rev, prUrl } of asks) {
    const read = `${askId} ${rev}`
    forgetPrClosed(prUrl, nowMs(), sessionId ?? threadId)   // asked for while closed, it is told so again; who else was told has no news
    if (asker) ensureMergeCloseWatch(prUrl, asker, threadId)
    reading.add(read)
    ports.readHead(prUrl).then(({ sha, state, title, at }) => {
      if (state === 'OPEN') stampMergeSha(askId, rev, sha, false, at)
      emit('pr:observed', { prUrl, state, sha, title, at })
    }).catch(err => process.stderr.write(`daemon: items: the head of ${prUrl} was not read for ${askId}, so the next poll gives it: ${err instanceof Error ? err.message : err}\n`))
      .finally(() => reading.delete(read))
  }
}

async function onPrObserved({ prUrl: seen, state, sha, title, at }: EventMap['pr:observed']): Promise<void> {
  const prUrl = canonicalPr(seen)?.prUrl
  if (!prUrl) return
  if (state !== 'CLOSED') forgetPrClosed(prUrl, at)   // merged, it was opened again after any close
  if (state === 'OPEN') {
    // An ask whose own read failed covers the first head a poll sees: a push in between is missed, every later one shows.
    if (sha) for (const ask of openMergeAsks()) if (ask.prUrl === prUrl) stampMergeSha(ask.askId, ask.rev, sha, reading.has(`${ask.askId} ${ask.rev}`), at)
    return
  }
  if (state === 'CLOSED' && reopenedSince(prUrl, at)) return
  const closed = closeItemsByPr(prUrl, state === 'MERGED' ? 'merged' : 'pr_closed', at)
  if (state === 'MERGED') for (const threadId of closed.length ? closed.map(c => c.threadId) : [undefined]) recordMergedPr({ prUrl, title, threadId, at })
  const askers = new Set(closed.map(c => c.sessionId ?? c.threadId))
  await Promise.all([...askers].map(to => notifyPrEndedOnce({ prUrl, how: state === 'MERGED' ? 'merged' : 'closed', to, title, at })))
}

/**
 * Whether the session took the message. `sent` is absent for one typed into its pane. In the session's own thread,
 * the operator's words answer the questions it had asked when they were sent; what a tap says, and words it only overheard, answer none.
 */
export async function answerOnceTaken(sent: Promise<DeliveryResult> | undefined, sessionId: string, msg: InboundMessage): Promise<boolean> {
  if (sent && (await sent).status !== 'accepted') return false
  const info = registry.get(transport.current(sessionId))
  if (info?.threadId === registry.resolveThreadId(msg) && fromOperator(msg) && !msg.tapped) operatorReplied(info, msg.createdAt.getTime(), msg.id)
  return true
}

let offs: Array<() => void> = []
export function bindItemClosers(wired: CloserPorts = live): void {
  ports = wired
  setMergedPrLookup(isMergedPr)
  offs = [
    on('items:merge-asked', onMergeAsked, 'item-closers: watch a PR asked to merge, and read its head'),
    on('pr:observed', onPrObserved, 'item-closers: stamp a new head, or close the asks of a PR that ended'),
    on('operator:replied', ({ sessionId, at, messageId }) => { const info = registry.get(sessionId); if (info) closeAnswerItems(info, at, messageId) }, 'item-closers: close the questions a reply answers'),
  ]
}

export function _unbindItemClosersForTesting(): void {
  for (const off of offs) off()
  offs = []
  reading.clear()
  notices.clear()
  _resetPrEndsForTesting()
  ports = live
  setMergedPrLookup(() => false)
}
