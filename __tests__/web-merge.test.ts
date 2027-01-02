// Guards: merging what the operator did not see or was not asked to, merging twice, or calling a merged PR unmerged.
import { expect, test } from 'bun:test'
import { mkdtempSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { askedHeads } from '../app/web-merge-heads.js'
import { mergeAct, mergeAsks, type MergeDeps } from '../app/web-merge.js'
import { MERGE, READ, readPr } from '../connectors/github/pr-merge.js'
import { clearIdempotency, listIdempotencyEntries } from '../infra/idempotency.js'
import { kept } from '../web/store.js'
import type { HomeBoard } from '../shared/home-board.js'
import type { BoardResponse } from '../shared/web-api.js'

const url = 'https://github.com/o/r/pull/7'
const merge = { verb: 'merge' as const, via: 'pr' as const }
// A session that asks, and says it in a `needs_you` line too.
const progress = { inFlight: '', next: 'PR 7', needsYou: ['Merge #7?'], at: 0, holder: 'you' as const, act: merge, nextUrl: url }
const threads = { s1: 'web-otter' }
const boardNeeds = (...needs: object[]) => ({ onYou: { needs } }) as unknown as HomeBoard
const asks = (p: object) => mergeAsks(boardNeeds(), threads, () => p as typeof progress)
const boardOf = (p: object) => ({ merges: asks(p) }) as unknown as BoardResponse
const mark = asks(progress)[0]!.need

/** A GitHub stand-in. `lose`: it merges and the answer never arrives. */
function github(o: { sha?: string; state?: string; lose?: boolean; refuse?: string; base?: string; timeout?: boolean; body?: string } = {}) {
  const seen = { merges: 0, said: [] as string[] }
  let state = o.state ?? 'OPEN'
  const deps: MergeDeps = {
    board: async () => boardOf(progress),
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
const tap = (deps: MergeDeps) => mergeAct('web-otter', { kind: 'merge', need: mark, sha: 'aaa', base: 'main', url, failed: false, open: 0 }, deps)

test('only a need or a turn behind a line that asks the operator to merge a PR counts', () => {
  expect(asks(progress).map(a => a.url)).toEqual([url])
  // The board's own need: an item that follows its builder carries the builder's act and link.
  const followed = { session: { sessionId: 's1' }, text: 'Merge PR 7', act: merge, moveUrl: url }
  expect(mergeAsks(boardNeeds(followed), threads, () => undefined).map(a => a.url)).toEqual([url])
  for (const other of [{ act: { verb: 'review', via: 'pr' } }, { nextUrl: 'https://evil.test/o/r/pull/7' }, { act: undefined }, { holder: 'me' }])
    expect(asks({ ...progress, ...other })).toEqual([])
})

test('a moved head, a closed need and a refusal merge nothing and tell nothing', async () => {
  const moved = github({ sha: 'bbb' })
  expect(await tap(moved.deps)).toBe('It changed since you looked')
  expect(await tap(github({ base: 'other' }).deps)).toBe('It changed since you looked')
  const gone = github()
  expect(await tap({ ...gone.deps, board: async () => boardOf({}) })).toContain('Nobody is asking')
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
  const sending = { key: 'k', thread: 't', text: 'Merge', state: 'sending' as const, act: { kind: 'merge' as const, need: mark, sha: 'aaa', base: 'main', url, failed: false, open: 0 } }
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

// Guards: a push after the question going unmarked (a reply takes the ask off the board for a while), a reworded ask warned about old
// commits, a head read too late passed off as the one asked about, and rows kept for ever.
test('the head is noted when a merge is asked, survives a restart and a while off the board, and goes with its session', async () => {
  const file = join(mkdtempSync(join(tmpdir(), 'heads-')), 'heads.json')
  const ask = { thread: 't', need: `s1\n${url}`, url, words: 'Merge #7?' }
  let merges = [ask], threads: Record<string, string> = { s1: 't' }
  const at = (sha: string) => askedHeads(file, async () => ({ merges, threads }), github({ sha }).deps.gql!)
  // Standing before hydra looked: unknown.
  const late = at('zzz')
  await late.note()
  expect(late.of(ask)).toBeUndefined()
  merges = [{ ...ask, words: 'Merge #7, fixed?' }]
  const first = at('aaa')
  await first.note()
  expect(first.of(merges[0]!)).toBeUndefined()
  merges = [ask]
  await first.note()
  expect(first.of(ask)).toBe('aaa')
  expect(first.of({ ...ask, words: 'other' })).toBeUndefined()
  const restarted = at('bbb')
  merges = []
  await restarted.note()
  merges = [ask]
  await restarted.note()
  expect(restarted.of(ask)).toBe('aaa')
  // Resumed: the old session is gone for a while, then the same ask stands under a new id.
  merges = [], threads = {}
  await restarted.note()
  const resumed = { ...ask, need: `s2\n${url}` }
  merges = [resumed], threads = { s2: 't' }
  await restarted.note()
  expect(restarted.of(resumed)).toBe('aaa')
  // Another chat asking the same, after that session went, is a question of its own.
  merges = [], threads = {}
  await restarted.note()
  const other = { ...ask, thread: 'u', need: `s3\n${url}` }
  merges = [other], threads = { s3: 'u' }
  await restarted.note()
  expect(restarted.of(other)).toBe('bbb')
  merges = [], threads = {}
  await restarted.note()
  expect(await Bun.file(file).json()).toEqual({})
})
