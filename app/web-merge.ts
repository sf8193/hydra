// Merging a PR from a session's question in the web app: only what the board asks of the operator, and only the commit they saw.

import { githubGql, mergePr, readPr, type Gql } from '../connectors/github/pr-merge.js'
import { standingProgress } from '../infra/home-status.js'
import { registry, type SessionProgress } from '../sessions/registry.js'
import { anyFailed, PR } from '../shared/merge-needs.js'
import { linesAreNeeds, type BoardNeed, type HomeBoard } from '../shared/home-board.js'
import type { Act, BoardResponse, MergeAsk, MergeCard } from '../shared/web-api.js'
import { attr } from '../shared/untrusted-text.js'

export type MergeDeps = {
  board: () => Promise<BoardResponse>
  /** Says `text` in the chat as the operator; the same `key` says it once. */
  say: (thread: string, key: string, text: string) => Promise<void>
  gql?: Gql
}

const standing = (sessionId: string): SessionProgress | undefined => { const s = registry.get(sessionId); return s && standingProgress(s) }

/**
 * The merges asked of the operator: an act "merge PR" with its link, never a link in prose. The board's needs carry them (a board cut
 * to a gateway's room, as Slack's is, has no button for what it cut), a followed
 * builder's step too. A turn the board drew a `needs_you` line in place of has neither, so that one is read from the progress itself
 * (a status that replaces the turn, such as an open dialog, is not applied to it: the session still asked).
 */
export function mergeAsks(board: HomeBoard, threads: Record<string, string>, progressOf = standing): MergeAsk[] {
  const all = (needs: BoardNeed[]): BoardNeed[] => needs.flatMap(n => [n, ...all(n.folded ?? [])])
  const drawn = all(board.onYou?.needs ?? []).map(n => ({ sessionId: n.session?.sessionId, act: n.act, urls: [n.direct?.url, n.moveUrl] }))
  const hidden = Object.keys(threads).flatMap(sessionId => {
    const p = progressOf(sessionId)
    return p?.holder === 'you' && p.needsYou.length && linesAreNeeds(p) ? [{ sessionId, act: p.act, urls: [p.nextUrl] }] : []
  })
  const asks = [...drawn, ...hidden].flatMap(({ sessionId, act, urls }) => {
    const thread = sessionId === undefined ? undefined : threads[sessionId]
    const url = urls.find(u => u && PR.test(u))
    // With the PR, so a tap for one never stands for another.
    return act?.verb === 'merge' && act.via === 'pr' && thread && url ? [{ thread, need: `${sessionId}\n${url}`, url }] : []
  })
  return [...new Map(asks.map(a => [a.need, a])).values()]
}

const asksIn = (board: BoardResponse, thread: string): MergeAsk[] => board.merges?.filter(m => m.thread === thread) ?? []

const why = (err: unknown): string => err instanceof Error ? err.message : String(err)

/** The merges under way, by PR: a read or a second tap waits, so neither calls a merge still running "not merged". */
const running = new Map<string, Promise<unknown>>()

/** `pr`: that one alone, asked of or not, to say what became of a merge whose answer was lost. Reading only. */
export async function mergeCards(thread: string, deps: Pick<MergeDeps, 'board' | 'gql'>, pr?: string): Promise<MergeCard[]> {
  const asked = pr === undefined ? asksIn(await deps.board(), thread) : PR.test(pr) ? [{ need: '', url: pr }] : []
  if (pr !== undefined) await running.get(pr)
  return Promise.all(asked.map(({ need, url }) => readPr(url, deps.gql ?? githubGql).then(
    ({ facts }) => ({ need, ...facts }),
    (err: unknown) => ({ need, url, error: why(err) }))))
}

type Tapped = Extract<Act, { kind: 'merge' }>

/** undefined: it is merged and the session told. A string says why not. Safe to repeat: the PR is read first. */
export function mergeAct(thread: string, act: Tapped, deps: MergeDeps): Promise<string | undefined> {
  // Noted before anything is awaited. `merge` never throws, so the next in line always runs.
  const turn = (running.get(act.url) ?? Promise.resolve()).then(() => merge(thread, act, deps))
  running.set(act.url, turn)
  void turn.then(() => { if (running.get(act.url) === turn) running.delete(act.url) })
  return turn
}

async function merge(thread: string, act: Tapped, deps: MergeDeps): Promise<string | undefined> {
  const gql = deps.gql ?? githubGql
  // Nothing here throws: a thrown act would answer every retry of its key with the same failure.
  try {
    // Looked up again now: the question may have closed since it was shown.
    const asked = asksIn(await deps.board(), thread).find(m => m.need === act.need)
    if (!asked) return 'Nobody is asking for this merge any more'
    let pr = await readPr(asked.url, gql)
    if (pr.facts.state === 'CLOSED') return 'It was closed without merging'
    if (pr.facts.state === 'OPEN') {
      if (pr.facts.sha !== act.sha || pr.facts.base !== act.base) return 'It changed since you looked'
      if ((!act.failed && anyFailed(pr.facts)) || pr.facts.open > act.open) return 'It changed since you looked'
      // No answer says nothing either way, so the PR is read again before anything is said.
      let lost = false
      const refused = await mergePr(pr.id, act.sha, pr.method, gql).catch(err => { lost = true; return why(err) })
      if (refused !== undefined) {
        pr = await readPr(asked.url, gql)
        if (pr.facts.state !== 'MERGED') return lost ? `Couldn't confirm the merge: ${refused}` : pr.facts.sha !== act.sha ? 'It changed since you looked' : `Not merged: ${refused}`
      }
    }
    // The title is its author's words sent in the operator's name: quoted so it cannot end its own quote.
    try { await deps.say(thread, `merge ${asked.url} ${act.sha}`, `Merged: ${attr(pr.facts.title)} (${pr.facts.repo}#${pr.facts.number})`) }
    catch (err) { return `Merged, but the session was not told: ${why(err)}` }
    return undefined
  } catch (err) {
    return `Couldn't confirm the merge: ${why(err)}`
  }
}
