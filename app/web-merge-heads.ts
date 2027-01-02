// The commit each merge ask stood at when hydra first saw it, so the card can say what was pushed since. Kept on disk, a row for each ask,
// until its session is gone: an ask that leaves the board for a while (answered, a dialog) and returns is the same one, and a session
// resumed in the same chat takes its row back, from memory only. A row is `sha: null` where hydra did not see the head in time or GitHub
// did not give it: the card then says nothing rather than guess.
//
// An ask is new when its words change. A session that pushes and asks again in the same words is not told apart: nothing records which
// reply sent an ask again, so it is still warned.
//
// It goes once web/merge.tsx merges by `askId`: an item's ask keeps its own head (shared/items.ts askedSha).

import { existsSync, readFileSync } from 'fs'
import { githubGql, readPr, type Gql } from '../connectors/github/pr-merge.js'
import { atomicWriteFileSync } from '../infra/atomic-write.js'
import type { BoardResponse, MergeAsk } from '../shared/web-api.js'

type Row = { thread: string; words: string; sha: string | null }
type Asking = Pick<BoardResponse, 'merges' | 'threads'>

export function askedHeads(file: string, board: () => Promise<Asking>, gql: Gql = githubGql) {
  let rows: Record<string, Row> = {}
  /** The rows of gone sessions, by chat, PR and words: a resumed one asks on under a new id, once it is up. */
  const left = new Map<string, Row>()
  /** Until one read has worked, an ask with no row may have stood a while: its head now is not the one it was asked at. */
  let looked = false
  const log = (what: string, err: unknown) => process.stderr.write(`daemon: web: ${what}: ${err instanceof Error ? err.message : err}\n`)
  try { if (existsSync(file)) rows = JSON.parse(readFileSync(file, 'utf8')) } catch (err) { log('the heads merges were asked at can\'t be read', err) }

  async function read(): Promise<void> {
    const { merges = [], threads } = await board()
    const next: Record<string, Row> = {}
    for (const [need, row] of Object.entries(rows)) {
      const [session, url] = need.split('\n')
      if (session! in threads) next[need] = row
      else left.set(`${row.thread}\n${url}\n${row.words}`, row)
    }
    await Promise.all(merges.map(async ({ thread, need, url, words }) => {
      if (next[need]?.words === words) return
      const key = `${thread}\n${url}\n${words}`, resumed = left.get(key)
      if (resumed) { left.delete(key); next[need] = resumed; return }
      const sha = looked ? await readPr(url, gql).then(pr => pr.facts.sha, err => { log(`the head of ${url} was not noted`, err); return null }) : null
      next[need] = { thread, words, sha }
    }))
    looked = true
    if (JSON.stringify(next) === JSON.stringify(rows)) return
    rows = next
    atomicWriteFileSync(file, JSON.stringify(rows), 0o600)
  }

  // One read at a time; changes that arrive meanwhile make one more.
  let running: Promise<void> | undefined, again = false
  return {
    /** Call at the start and when the board changes. */
    note(): Promise<void> {
      if (running) { again = true; return running }
      return running = (async () => {
        do { again = false; await read().catch(err => log('the merge asks were not looked at', err)) } while (again)
        running = undefined
      })()
    },
    of: ({ need, words }: MergeAsk): string | undefined => (rows[need]?.words === words && rows[need].sha) || undefined,
  }
}
