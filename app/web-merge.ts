// Merging a PR from a session's question in the web app: only what the board asks of the operator, and only the commit they saw.

import { githubGql, mergePr, readPr, type Gql } from '../connectors/github/pr-merge.js'
import { mergesOn, PR } from '../shared/merge-needs.js'
import type { BoardResponse, MergeCard } from '../shared/web-api.js'
import { attr } from '../shared/untrusted-text.js'

export type MergeDeps = {
  board: () => Promise<BoardResponse>
  /** Says `text` in the chat as the operator; the same `key` says it once. */
  say: (thread: string, key: string, text: string) => Promise<void>
  gql?: Gql
}

const why = (err: unknown): string => err instanceof Error ? err.message : String(err)

/** `pr`: that one alone, asked of or not, to say what became of a merge whose answer was lost. Reading only. */
export async function mergeCards(thread: string, deps: Pick<MergeDeps, 'board' | 'gql'>, pr?: string): Promise<MergeCard[]> {
  const asked = pr === undefined ? mergesOn(await deps.board(), thread) : PR.test(pr) ? [{ need: '', url: pr }] : []
  return Promise.all(asked.map(({ need, url }) => readPr(url, deps.gql ?? githubGql).then(
    ({ facts }) => ({ need, ...facts }),
    (err: unknown) => ({ need, url, error: why(err) }))))
}

/** undefined: it is merged and the session told. A string says why not. Safe to repeat: the PR is read first. */
export async function mergeAct(thread: string, act: { need: string; sha: string; base: string; anyway: boolean }, deps: MergeDeps): Promise<string | undefined> {
  const gql = deps.gql ?? githubGql
  // Nothing here throws: a thrown act would answer every retry of its key with the same failure.
  try {
    // Looked up again now: the question may have closed since it was shown.
    const asked = mergesOn(await deps.board(), thread).find(m => m.need === act.need)
    if (!asked) return 'Nobody is asking for this merge any more'
    let pr = await readPr(asked.url, gql)
    if (pr.facts.state === 'CLOSED') return 'It was closed without merging'
    if (pr.facts.state === 'OPEN') {
      if (pr.facts.sha !== act.sha || pr.facts.base !== act.base) return 'It changed since you looked'
      if (!act.anyway && (pr.facts.failed || pr.facts.open > 0)) return 'It changed since you looked'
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
