// Guards: merging what the operator did not see or was not asked to, merging twice, or calling a merged PR unmerged.
import { expect, test } from 'bun:test'
import { mergeAct, type MergeDeps } from '../app/web-merge.js'
import { MERGE, READ } from '../connectors/github/pr-merge.js'
import { kept } from '../web/store.js'
import { mergesOn } from '../shared/merge-needs.js'
import type { BoardResponse } from '../shared/web-api.js'

const url = 'https://github.com/o/r/pull/7'
const need = { session: { sessionId: 's1', name: 'otter', url: '' }, text: 'Merge PR 7', key: 'PR 7', act: { verb: 'merge', via: 'pr' }, moveUrl: url, since: 0 }
const boardOf = (...needs: object[]) => ({ board: { onYou: { needs } }, threads: { s1: 'web-otter' } }) as unknown as BoardResponse
const mark = mergesOn(boardOf(need), 'web-otter')[0]!.need

/** A GitHub stand-in. `lose`: it merges and the answer never arrives. */
function github(o: { sha?: string; state?: string; lose?: boolean; refuse?: string; base?: string; timeout?: boolean } = {}) {
  const seen = { merges: 0, said: [] as string[] }
  let state = o.state ?? 'OPEN'
  const deps: MergeDeps = {
    board: async () => boardOf(need),
    say: async (_thread, _key, text) => { seen.said.push(text) },
    gql: async query => {
      if (query.startsWith('mutation')) {
        seen.merges++
        if (o.timeout) throw new Error('timed out')
        if (o.refuse) return { errors: [{ message: o.refuse }] }
        state = 'MERGED'
        if (o.lose) throw new Error('socket closed')
        return { data: {} }
      }
      return { data: { repository: { viewerDefaultMergeMethod: 'SQUASH', pullRequest: { id: 'P', title: 'Fix', body: '', state, isDraft: false, mergeable: 'MERGEABLE', headRefOid: o.sha ?? 'aaa', baseRefName: o.base ?? 'main', additions: 1, deletions: 1, changedFiles: 1, reviewThreads: { nodes: [] }, commits: { nodes: [] } } } } }
    },
  }
  return { deps, seen }
}
const tap = (deps: MergeDeps) => mergeAct('web-otter', { need: mark, sha: 'aaa', base: 'main', url, failed: false, open: 0 }, deps)

test('only a merge need of this chat with a PR link counts', () => {
  for (const other of [{ ...need, act: { verb: 'review', via: 'pr' } }, { ...need, moveUrl: 'https://evil.test/o/r/pull/7' }, { ...need, act: undefined }])
    expect(mergesOn(boardOf(other), 'web-otter')).toEqual([])
  expect(mergesOn(boardOf(need), 'web-pixel')).toEqual([])
})

test('a moved head, a closed need and a refusal merge nothing and tell nothing', async () => {
  const moved = github({ sha: 'bbb' })
  expect(await tap(moved.deps)).toBe('It changed since you looked')
  expect(await tap(github({ base: 'other' }).deps)).toBe('It changed since you looked')
  const gone = github()
  expect(await tap({ ...gone.deps, board: async () => boardOf() })).toContain('Nobody is asking')
  const no = github({ refuse: 'Required status check is failing' })
  expect(await tap(no.deps)).toBe('Not merged: Required status check is failing')
  expect([moved.seen.merges, gone.seen.merges, moved.seen.said, gone.seen.said, no.seen.said]).toEqual([0, 0, [], [], []])
})

test('already merged, or merged with its answer lost, is merged: one call at most, and the session is told', async () => {
  const done = github({ state: 'MERGED' })
  const lost = github({ lose: true })
  expect([await tap(done.deps), await tap(lost.deps)]).toEqual([undefined, undefined])
  expect([done.seen.merges, lost.seen.merges]).toEqual([0, 1])
  expect(lost.seen.said).toEqual(['Merged: "Fix" (o/r#7)'])
})

// A stand-in answers any text, so a query GitHub cannot parse passes every other test.
test('the braces of both queries balance', () => {
  for (const q of [READ, MERGE]) expect([...q].reduce((n, c) => c === '{' ? n + 1 : c === '}' ? n - 1 : n, 0)).toBe(0)
})

test('no answer is never called not merged: from GitHub, or for a tap still on its way when the app closed', async () => {
  expect(await tap(github({ timeout: true }).deps)).toBe("Couldn't confirm the merge: timed out")
  const sending = { key: 'k', thread: 't', text: 'Merge', state: 'sending' as const, act: { kind: 'merge' as const, need: mark, sha: 'aaa', base: 'main', url, failed: false, open: 0 } }
  for (const state of ['sending', 'held'] as const) expect(kept([{ ...sending, state }])[0]!.state).toBe('unsure')
})
