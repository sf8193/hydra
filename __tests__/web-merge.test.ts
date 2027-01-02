// Guards: merging what the operator did not see or was not asked to, merging twice, or calling a merged PR unmerged.
import { expect, test } from 'bun:test'
import { mergeAct, type MergeDeps } from '../app/web-merge.js'
import { MERGE, READ, readPr } from '../connectors/github/pr-merge.js'
import { clearIdempotency, listIdempotencyEntries } from '../infra/idempotency.js'
import { kept } from '../web/store.js'
import type { ProjectedAsk } from '../shared/project-board.js'
import { mergesIn } from '../shared/waiting.js'
import type { BoardResponse } from '../shared/web-api.js'

const url = 'https://github.com/o/r/pull/7'
const merge = { verb: 'merge' as const, via: 'pr' as const }
const ASK: ProjectedAsk = { kind: 'item', ask: 'merge', key: 'PR', normKey: 'pr', askId: 'a-1', rev: 1, text: 'Merge #7?', askedAt: 0, threadId: 'web-otter', prUrl: url, pushedSince: false, canDone: false, canSnooze: true }
const boardWith = (...asks: ProjectedAsk[]) => ({ asks, threads: { s1: 'web-otter', s2: 'web-lead' }, board: { onYou: { needs: [{ text: 'Merge #7?', since: 0, askId: 'a-1', session: { sessionId: 's2', name: 'lead', url: '' } }] } } }) as unknown as BoardResponse

/** A GitHub stand-in. `lose`: it merges and the answer never arrives. */
function github(o: { sha?: string; state?: string; lose?: boolean; refuse?: string; base?: string; timeout?: boolean; body?: string } = {}) {
  const seen = { merges: 0, said: [] as string[] }
  let state = o.state ?? 'OPEN'
  const deps: MergeDeps = {
    asks: () => [ASK],
    say: async (_thread, _key, text) => { seen.said.push(text); return true },
    gql: async query => {
      if (query.startsWith('mutation')) {
        seen.merges++
        if (o.timeout) throw new Error('timed out')
        if (o.refuse) return { errors: [{ message: o.refuse, type: 'UNPROCESSABLE' }] }
        state = 'MERGED'
        if (o.lose) throw new Error('socket closed')
        return { data: {} }
      }
      return { data: { repository: { viewerDefaultMergeMethod: 'SQUASH', pullRequest: { id: 'P', title: 'Fix', body: o.body ?? '', state, isDraft: false, mergeable: 'MERGEABLE', headRefOid: o.sha ?? 'aaa', baseRefName: o.base ?? 'main', additions: 1, deletions: 1, changedFiles: 1, reviewThreads: { nodes: [] }, commits: { nodes: [] } } } } }
    },
  }
  return { deps, seen }
}
const tap = (deps: MergeDeps) => mergeAct('web-otter', { kind: 'merge', askId: 'a-1', sha: 'aaa', base: 'main', url, failed: false, open: 0 }, deps)

// Guards: a child's merge with no button in the chat of the parent whose line draws it, or one offered in a chat that has nothing to do with it.
test('a merge is offered where it was asked and where the board draws it', () => {
  const res = boardWith(ASK, { ...ASK, askId: 'a-2', ask: 'do', prUrl: undefined } as never)
  expect(['web-otter', 'web-lead', 'web-other'].map(t => mergesIn(res, t).map(a => a.askId))).toEqual([['a-1'], ['a-1'], []])
})

test('a moved head, a closed need and a refusal merge nothing and tell nothing', async () => {
  const moved = github({ sha: 'bbb' })
  expect(await tap(moved.deps)).toBe('It changed since you looked')
  expect(await tap(github({ base: 'other' }).deps)).toBe('It changed since you looked')
  const gone = github()
  expect(await tap({ ...gone.deps, asks: () => [] })).toContain('Nobody is asking')
  const no = github({ refuse: 'Required status check is failing' })
  expect(await tap(no.deps)).toBe('Not merged: Required status check is failing')
  expect([moved.seen.merges, gone.seen.merges, moved.seen.said, gone.seen.said, no.seen.said]).toEqual([0, 0, [], [], []])
})

test('already merged, or merged with its answer lost, is merged: one call at most, and the session is told', async () => {
  const done = github({ state: 'MERGED' })
  const lost = github({ lose: true })
  expect(await tap(done.deps)).toBeUndefined()
  for (const e of listIdempotencyEntries()) clearIdempotency(e.key)   // two merges, not one tapped twice
  expect(await tap(lost.deps)).toBeUndefined()
  expect([done.seen.merges, lost.seen.merges]).toEqual([0, 1])
  expect(lost.seen.said).toEqual(['Merged: "Fix" (o/r#7)'])
})

// A stand-in answers any text, so a query GitHub cannot parse passes every other test.
test('the braces of both queries balance', () => {
  for (const q of [READ, MERGE]) expect([...q].reduce((n, c) => c === '{' ? n + 1 : c === '}' ? n - 1 : n, 0)).toBe(0)
})

test('no answer is never called not merged: from GitHub, or for a tap still on its way when the app closed', async () => {
  expect(await tap(github({ timeout: true }).deps)).toBe("Couldn't confirm the merge: timed out")
  // GitHub's own timeout comes as an error with no type.
  const slow = github()
  const gql = slow.deps.gql!
  expect(await tap({ ...slow.deps, gql: (q, v) => q.startsWith('mutation') ? Promise.resolve({ errors: [{ message: 'Something went wrong' }] }) : gql(q, v) })).toBe("Couldn't confirm the merge: Something went wrong")
  const sending = { key: 'k', thread: 't', text: 'Merge', state: 'sending' as const, act: { kind: 'merge' as const, askId: 'a-1', sha: 'aaa', base: 'main', url, failed: false, open: 0 } }
  for (const state of ['sending', 'held'] as const) expect(kept([{ ...sending, state }])[0]!.state).toBe('unsure')
})

// Guards: a description cut inside an address, which would still be a link, to somewhere else; and an age counted from the wrong time.
test('a card keeps the description\'s markdown, cuts it between words, and says when GitHub was asked', async () => {
  const read = async (body: string) => (await readPr(url, github({ body }).deps.gql!)).facts
  const before = Date.now()
  expect((await read('## Why\n\n\n- one\n  - nested\n- two\nfive')).about).toBe('## Why\n\n\n- one\n  - nested\n- two')
  const long = await read(`${'word '.repeat(75)}https://example.com/a/very/long/address/that/goes/on`)
  expect(long.about).toBe(`${'word '.repeat(75).trim()} …`)
  expect(long.at!).toBeGreaterThanOrEqual(before)
})
