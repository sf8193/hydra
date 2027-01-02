// Merging a PR from a session's question in the web app: only what the board asks of the operator, and only the commit they saw.

import { githubGql, mergePr, readPr, type Gql } from '../connectors/github/pr-merge.js'
import { recordMergedPr } from '../connectors/github/merged-prs.js'
import { prEndedTold, tellPrEndedOnce } from '../connectors/github/pr-end.js'
import { endWatchesAbove } from '../connectors/github/pr-watch.js'
import { emit } from '../infra/event-bus.js'
import { standingProgress } from '../infra/home-status.js'
import { registry, type SessionProgress } from '../sessions/registry.js'
import { openMergeAsks } from '../sessions/items.js'
import { nowMs } from '../shared/clock.js'
import { PR, prKey } from '../shared/pr-url.js'
import { linesAreNeeds, mergePrUrl, type BoardNeed, type HomeBoard } from '../shared/home-board.js'
import type { Act, BoardResponse, MergeAsk, MergeCard } from '../shared/web-api.js'
import { attr } from '../shared/untrusted-text.js'
import { notifyPrEndedOnce } from './item-closers.js'

export type MergeDeps = {
  board: () => Promise<BoardResponse>
  /** Says `text` in the chat as the operator; the same `key` says it once. Whether its session took it: posted is not delivered. */
  say: (thread: string, key: string, text: string) => Promise<boolean>
  gql?: Gql
}

const standing = (sessionId: string): SessionProgress | undefined => { const s = registry.get(sessionId); return s && standingProgress(s) }

/**
 * The merges asked of the operator: an act "merge PR" with its link, never a link in prose.
 * - The board's needs carry them, a followed builder's step too. A board cut to a gateway's room, as Slack's is, has no button for what it cut.
 * - A turn the board drew a `needs_you` line in place of has neither, so it is read from the progress. A status that replaces the turn,
 *   such as an open dialog, is not applied to it: the session still asked.
 */
export function mergeAsks(board: HomeBoard, threads: Record<string, string>, progressOf = standing): MergeAsk[] {
  const all = (needs: BoardNeed[]): BoardNeed[] => needs.flatMap(n => [n, ...all(n.folded ?? [])])
  const drawn = all(board.onYou?.needs ?? []).map(n => ({ sessionId: n.session?.sessionId, url: mergePrUrl(n), words: n.text, ask: n.text }))
  const hidden = Object.keys(threads).flatMap(sessionId => {
    const p = progressOf(sessionId)
    return p?.holder === 'you' && p.needsYou.length && linesAreNeeds(p) ? [{ sessionId, url: mergePrUrl({ act: p.act, moveUrl: p.nextUrl }), words: [...p.needsYou, p.next].join('\n'), ...(p.needsYou.length === 1 && { ask: p.needsYou[0] }) }] : []
  })
  // The board's own need wins where the board and the progress name the same merge: its words stay when the progress is answered.
  const asks = [...hidden, ...drawn].flatMap(({ sessionId, url, words, ask }: { sessionId?: string; url?: string; words: string; ask?: string }) => {
    const thread = sessionId === undefined ? undefined : threads[sessionId]
    // With the PR, so a tap for one never stands for another.
    return thread && url ? [{ thread, need: `${sessionId}\n${url}`, url, words, ...(ask && { ask }) }] : []
  })
  return [...new Map(asks.map(a => [a.need, a])).values()]
}

const asksIn = (board: BoardResponse, thread: string): MergeAsk[] => board.merges?.filter(m => m.thread === thread) ?? []

const why = (err: unknown): string => err instanceof Error ? err.message : String(err)

/** The merges under way, by PR: a read or a second tap waits, so neither calls a merge still running "not merged". */
const running = new Map<string, Promise<unknown>>()

const card = (need: string, url: string, gql: Gql): Promise<MergeCard> => readPr(url, gql).then(
  ({ facts }) => ({ need, ...facts }),
  (err: unknown) => ({ need, url, error: why(err) }))

export async function mergeCards(thread: string, deps: Pick<MergeDeps, 'board' | 'gql'> & { askedAt?: (ask: MergeAsk) => string | undefined }): Promise<MergeCard[]> {
  return Promise.all(asksIn(await deps.board(), thread).map(async ask => ({ ...await card(ask.need, ask.url, deps.gql ?? githubGql), asked: deps.askedAt?.(ask) })))
}

/** One PR, asked of or not, to say what became of a merge whose answer was lost. Reading only; it waits for a merge under way. */
export async function prState(url: string, gql: Gql = githubGql): Promise<MergeCard[]> {
  if (!PR.test(url)) return []
  await running.get(prKey(url))
  return [await card('', url, gql)]
}

/** Told in the thread that asked, wherever the operator tapped, or to the guest that did. */
const askOf = (askId: string): { thread: string; guest?: string; url: string } | undefined => {
  const ask = openMergeAsks().find(a => a.askId === askId)
  return ask && { thread: ask.threadId, guest: ask.sessionId, url: ask.prUrl }
}

/** How long a tap waits to hear that the session was told: its message may be behind another's download or transcription. */
const TOLD_WAIT_MS = 5_000

type Tapped = Extract<Act, { kind: 'merge' }>

/** undefined: it is merged and the session told. A string says why not. Safe to repeat: the PR is read first. */
export function mergeAct(thread: string, act: Tapped, deps: MergeDeps): Promise<string | undefined> {
  // Noted before anything is awaited. `merge` never throws, so the next in line always runs.
  const turn = (running.get(prKey(act.url)) ?? Promise.resolve()).then(() => merge(thread, act, deps))
  running.set(prKey(act.url), turn)
  void turn.then(() => { if (running.get(prKey(act.url)) === turn) running.delete(prKey(act.url)) })
  return turn
}

async function merge(thread: string, act: Tapped, deps: MergeDeps): Promise<string | undefined> {
  const gql = deps.gql ?? githubGql
  // Nothing here throws: a thrown act would answer every retry of its key with the same failure.
  try {
    // Looked up again now: the question may have closed since it was shown.
    const asked: ReturnType<typeof askOf> = act.askId ? askOf(act.askId) : asksIn(await deps.board(), thread).find(m => m.need === act.need)
    if (!asked) return 'Nobody is asking for this merge any more'
    // The tap holds its place by the address it came with (`running`).
    if (prKey(asked.url) !== prKey(act.url)) return 'It changed since you looked'
    let pr = await readPr(asked.url, gql)
    if (pr.facts.state === 'CLOSED') return 'It was closed without merging'
    if (pr.facts.state === 'OPEN') {
      if (pr.facts.sha !== act.sha || pr.facts.base !== act.base) return 'It changed since you looked'
      if ((!act.failed && pr.facts.failed) || pr.facts.open > act.open) return 'It changed since you looked'
      // No answer says nothing either way, so the PR is read again before anything is said.
      let lost = false
      const refused = await mergePr(pr.id, act.sha, pr.method, gql).catch(err => { lost = true; return why(err) })
      if (refused !== undefined) {
        pr = await readPr(asked.url, gql)
        if (pr.facts.state !== 'MERGED') return lost ? `Couldn't confirm the merge: ${refused}` : pr.facts.sha !== act.sha ? 'It changed since you looked' : `Not merged: ${refused}`
      }
    }
    // The title is its author's words sent in the operator's name: quoted so it cannot end its own quote.
    recordMergedPr({ prUrl: pr.facts.url, ...(pr.facts.title && { title: pr.facts.title }), threadId: asked.thread, at: nowMs() })
    if (!asked.guest) endWatchesAbove(pr.facts.url, asked.thread)   // a guest's own ask: its host was not told, so those above it still are
    const end = { prUrl: pr.facts.url, how: 'merged' as const, to: asked.guest ?? asked.thread }
    let failed = 'it did not take the message'
    // A guest has no chat of its own, so hydra tells it, below.
    const told = asked.guest ? undefined : tellPrEndedOnce(end, () =>
      deps.say(asked.thread, `merge ${asked.url} ${act.sha}`, `Merged: ${attr(pr.facts.title)} (${pr.facts.repo}#${pr.facts.number})`)).catch(err => { failed = why(err) })
    // Only once the telling is under way: what closes the ask tells its session too, unless someone is.
    emit('pr:observed', { prUrl: pr.facts.url, state: 'MERGED', title: pr.facts.title, sha: pr.facts.sha, at: nowMs() })
    const settled = (async () => {
      try {
        // Not told in the chat, hydra tells it: asked for now, this shares the notice of what closed the ask.
        await Promise.all([told, notifyPrEndedOnce({ ...end, title: pr.facts.title }, asked.guest ? reason => { failed = reason } : undefined)])
        if (prEndedTold(end)) return undefined
        process.stderr.write(`daemon: web: ${end.prUrl} merged, but ${end.to} was not told: ${failed}\n`)   // the tap may have been answered by now
        return `Merged, but the session was not told: ${failed}`
      } catch (err) {   // only the record of who was told throws: the disk is full, say
        process.stderr.write(`daemon: web: ${end.prUrl} merged, but whether ${end.to} was told was not saved: ${why(err)}\n`)
        return `Merged, but whether the session was told was not saved: ${why(err)}`
      }
    })()
    const { promise: late, resolve } = Promise.withResolvers<undefined>()
    const timer = setTimeout(resolve, TOLD_WAIT_MS, undefined)
    return await Promise.race([settled, late]).finally(() => clearTimeout(timer))
  } catch (err) {
    return `Couldn't confirm the merge: ${why(err)}`
  }
}
