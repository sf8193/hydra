// What ends an ask with nobody clearing it: its PR merged or closed, or the operator wrote back. The facts come as events; sessions/items.ts
// closes the items, and the thread that asked for a merge is told once that its PR ended.

import { githubGql, readPr } from '../connectors/github/pr-merge.js'
import { isMergedPr, recordMergedPr } from '../connectors/github/merged-prs.js'
import { ensureMergeCloseWatch } from '../connectors/github/pr-watch.js'
import { on, type EventMap } from '../infra/event-bus.js'
import { forgetPrClosed, tellPrEndedOnce } from '../infra/idempotency.js'
import { closeAnswerItems, closeItemsByPr, openMergeAsks, setMergedPrLookup, stampMergeSha } from '../sessions/items.js'
import { registry } from '../sessions/registry.js'
import { nowMs } from '../shared/clock.js'
import { canonicalPr } from '../shared/pr-url.js'
import { attr } from '../shared/untrusted-text.js'
import { deliverToTarget, type DeliverOpts, type DeliverOutcome } from './targets.js'

export type CloserPorts = {
  deliver(t: { to: string }, text: string, opts: DeliverOpts): Promise<DeliverOutcome>
  /** A PR's head on GitHub, and when GitHub was asked. */
  readHead(prUrl: string): Promise<{ sha: string; at: number }>
}
const live: CloserPorts = { deliver: deliverToTarget, readHead: async url => { const at = nowMs(); return { sha: (await readPr(url, githubGql)).facts.sha, at } } }
let ports = live

type PrEndedNotice = { prUrl: string; how: 'merged' | 'closed'; ownerThreadId: string; title?: string }

/** Tells the thread that asked for the merge, never its parent, that the PR ended. False: it had been told already, or this did not land (its watch tells it then). */
export const notifyPrEndedOnce = ({ prUrl, how, ownerThreadId, title }: PrEndedNotice): Promise<boolean> =>
  tellPrEndedOnce(prUrl, how, ownerThreadId, async () => {
    const note = `[PR] ${prUrl}${title ? ` ${attr(title)}` : ''} was ${how === 'merged' ? 'merged' : 'closed without merging'}. Your ask to merge it is closed. Do what comes next.`
    const r = await ports.deliver({ to: ownerThreadId }, note, { initiator: 'item-closers', source: 'pr-watch', queue: true })
    if (!r.ok) process.stderr.write(`daemon: items: ${ownerThreadId} was not told that ${prUrl} was ${how}: ${r.failure.reason}\n`)
    return r.ok
  })

function onMergeAsked({ threadId, sessionId, asks }: EventMap['items:merge-asked']): void {
  const asker = sessionId ?? registry.getByThread(threadId)
  for (const { askId, rev, prUrl } of asks) {
    if (asker) ensureMergeCloseWatch(prUrl, asker, threadId)
    ports.readHead(prUrl).then(head => { stampMergeSha(askId, rev, head.sha, false, head.at) },
      err => process.stderr.write(`daemon: items: the head of ${prUrl} was not read for ${askId}: ${err instanceof Error ? err.message : err}\n`))
  }
}

async function onPrObserved({ prUrl: seen, state, sha, title, at }: EventMap['pr:observed']): Promise<void> {
  const prUrl = canonicalPr(seen)?.prUrl
  if (!prUrl) return
  if (state === 'OPEN') {
    forgetPrClosed(prUrl)
    if (sha) for (const ask of openMergeAsks()) if (ask.prUrl === prUrl) stampMergeSha(ask.askId, ask.rev, sha, true, at)
    return
  }
  const closed = closeItemsByPr(prUrl, state === 'MERGED' ? 'merged' : 'pr_closed', at)
  const owners = [...new Set(closed.map(c => c.threadId))]
  if (state === 'MERGED') for (const threadId of owners.length ? owners : [undefined]) recordMergedPr({ prUrl, title, threadId, at })
  await Promise.all(owners.map(ownerThreadId => notifyPrEndedOnce({ prUrl, how: state === 'MERGED' ? 'merged' : 'closed', ownerThreadId, title })))
}

let offs: Array<() => void> = []
export function bindItemClosers(wired: CloserPorts = live): void {
  ports = wired
  setMergedPrLookup(isMergedPr)
  offs = [
    on('items:merge-asked', onMergeAsked, 'item-closers: watch a PR asked to merge, and read its head'),
    on('pr:observed', onPrObserved, 'item-closers: stamp a new head, or close the asks of a PR that ended'),
    on('operator:replied', ({ sessionId, at }) => { const info = registry.get(sessionId); if (info) closeAnswerItems(info, at) }, 'item-closers: close the questions a reply answers'),
  ]
}

export function _unbindItemClosersForTesting(): void {
  for (const off of offs) off()
  offs = []
  ports = live
  setMergedPrLookup(() => false)
}
