// Merging a PR from a session's question in the web app: only what the board asks of the operator, and only the commit they saw.

import { githubGql, mergePr, readPr, type Gql } from '../connectors/github/pr-merge.js'
import { mergesOn } from '../shared/merge-needs.js'
import type { BoardResponse, MergeCard } from '../shared/web-api.js'
import { oneLine } from '../shared/untrusted-text.js'

export type MergeDeps = {
  board: () => Promise<BoardResponse>
  /** Says `text` in the chat as the operator; the same `key` says it once. */
  say: (thread: string, key: string, text: string) => Promise<void>
  gql?: Gql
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
    // A failed say is only logged: it is merged whether or not the session hears, and the question stays to tell it again.
    await deps.say(thread, `merge ${asked.url} ${act.sha}`, `Merged: "${oneLine(pr.facts.title, 120)}" (${pr.facts.repo}#${pr.facts.number})`)
      .catch(err => process.stderr.write(`daemon: web: merged ${asked.url}, but the session was not told: ${why(err)}\n`))
    return undefined
  } catch (err) {
    return `Couldn't confirm the merge: ${why(err)}`
  }
}
