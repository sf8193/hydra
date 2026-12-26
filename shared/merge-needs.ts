// Which of the board's needs are PRs to merge: the server merges only these, and the page asks only when there are any.

import { needMark, type BoardNeed } from './home-board.js'
import type { BoardResponse, PrFacts } from './web-api.js'

export const PR = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+(?:[/?#]|$)/

/** The "Merge PR" needs on the operator that this chat's sessions hold, each with its PR: the progress act and its link, never a link in prose. */
export function mergesOn({ board, threads }: BoardResponse, thread: string): { need: string; url: string }[] {
  const all = (needs: BoardNeed[]): BoardNeed[] => needs.flatMap(n => [n, ...all(n.folded ?? [])])
  return all(board.onYou?.needs ?? []).flatMap(n => {
    if (n.act?.verb !== 'merge' || n.act.via !== 'pr' || !n.session || threads[n.session.sessionId] !== thread) return []
    const url = [n.direct?.url, n.moveUrl].find(u => u && PR.test(u))
    // With the PR, so a tap for one never stands for another asked under the same words.
    return url ? [{ need: `${needMark(n.session.sessionId, n)}\n${url}`, url }] : []
  })
}

export const anyFailed = (pr: PrFacts): boolean => pr.failed || pr.checks.some(c => c.state === 'failed')
