// Merging a PR from a session's question in the web app: only what the board asks of the operator, and only the commit they saw.

import { githubGql, mergePr, readPr, type Gql } from '../connectors/github/pr-merge.js'
import { needMark, type BoardNeed } from '../shared/home-board.js'
import type { BoardResponse, MergeCard } from '../shared/web-api.js'
import { oneLine } from '../shared/untrusted-text.js'

export type MergeDeps = {
  board: () => Promise<BoardResponse>
  /** Says `text` in the chat as the operator; the same `key` says it once. */
  say: (thread: string, key: string, text: string) => Promise<void>
  gql?: Gql
}

const PR = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+(?:[/?#]|$)/

/** The "Merge PR" needs on the operator that this chat's sessions hold, each with its PR: the progress act and its link, never a link in prose. */
export function mergesOn({ board, threads }: BoardResponse, thread: string): { need: string; url: string }[] {
  const all = (needs: BoardNeed[]): BoardNeed[] => needs.flatMap(n => [n, ...all(n.folded ?? [])])
  return all(board.onYou?.needs ?? []).flatMap(n => {
    if (n.act?.verb !== 'merge' || n.act.via !== 'pr' || !n.session || threads[n.session.sessionId] !== thread) return []
    const url = [n.direct?.url, n.moveUrl].find(u => u && PR.test(u))
    return url ? [{ need: needMark(n.session.sessionId, n), url }] : []
  })
}

const why = (err: unknown): string => err instanceof Error ? err.message : String(err)

export async function mergeCards(thread: string, deps: Pick<MergeDeps, 'board' | 'gql'>): Promise<MergeCard[]> {
  return Promise.all(mergesOn(await deps.board(), thread).map(({ need, url }) => readPr(url, deps.gql ?? githubGql).then(
    ({ facts }) => ({ need, ...facts }),
    (err: unknown) => ({ need, url, error: why(err) }))))
}

/** undefined: it is merged and the session told. A string says why not. Safe to repeat: the PR is read first. */
export async function mergeAct(thread: string, act: { need: string; sha: string }, deps: MergeDeps): Promise<string | undefined> {
  const gql = deps.gql ?? githubGql
  // Looked up again now: the question may have closed since it was shown.
  const asked = mergesOn(await deps.board(), thread).find(m => m.need === act.need)
  if (!asked) return 'Nobody is asking for this merge any more'
  try {
    let pr = await readPr(asked.url, gql)
    if (pr.facts.state === 'CLOSED') return 'It was closed without merging'
    if (pr.facts.state === 'OPEN') {
      if (pr.facts.sha !== act.sha) return 'It changed since you looked'
      // A lost answer says nothing either way, so the PR is read again before anything is said.
      const refused = await mergePr(pr.id, act.sha, pr.method, gql).catch(why)
      if (refused !== undefined) {
        pr = await readPr(asked.url, gql)
        if (pr.facts.state !== 'MERGED') return pr.facts.sha !== act.sha ? 'It changed since you looked' : `Not merged: ${refused}`
      }
    }
    // The title is its author's words sent in the operator's name: one short quoted line.
    await deps.say(thread, `merge ${asked.url} ${act.sha}`, `Merged: "${oneLine(pr.facts.title, 120)}" (${pr.facts.repo}#${pr.facts.number})`)
    return undefined
  } catch (err) {
    return `Couldn't confirm the merge: ${why(err)}`
  }
}
