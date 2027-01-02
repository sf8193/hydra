// The effective turn fuzzed against main's turn. Sessions are generated (progress of every shape, answered or not, in trees, with overviews that
// name their children) and read through the board's own rowsOf and buildBoard. Wherever no fact applies, the board and the turn a script reads
// must equal main's: the progress as standingProgress gives it, and main's turnOf. Where a fact applies, the turn must be what an independent
// statement of the order gives. The counts are printed.
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { registry } from '../../sessions/registry.js'
import type { SessionInfo, SessionProgress } from '../../sessions/registry.js'
import { __test as dashboardTest } from '../../app/dashboard.js'
import { effectiveTurnOf, turnOf } from '../../app/turn.js'
import { _resetReplyGuardForTesting, notePendingReply } from '../../app/reply-guard.js'
import { _clearAsks, noteSend } from '../../sessions/asks.js'
import { homeStatusMove, standingProgress } from '../../infra/home-status.js'
import type { HomeStatus, OverviewHolder } from '../../shared/home-board.js'

const NOW = 1_786_503_000_000
const HOUR = 3_600_000
const STATUSES: HomeStatus[] = ['disconnected', 'working', 'blocked', 'login_required', 'usage_limit', 'plan_mode', 'resume_prompt', 'unknown_dialog', 'needs_you', 'idle']
const QUIET_STATUSES = STATUSES.filter(s => !homeStatusMove(s))

// A small seeded generator: the same run every time, a failure names its seed.
const rng = (seed: number) => () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32 }
const pick = <T>(r: () => number, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!

type Gen = { sessions: SessionInfo[]; statuses: Map<string, HomeStatus>; facts: { pending: Set<string>; coworker: Set<string>; asks: [string, string][]; owes: Set<string> } }

function generate(seed: number, withFacts: boolean): Gen {
  const r = rng(seed)
  const n = 1 + Math.floor(r() * 6)
  const names = Array.from({ length: n }, (_, i) => `fz${seed}x${i}`)
  const sessions: SessionInfo[] = []
  const statuses = new Map<string, HomeStatus>()
  const facts = { pending: new Set<string>(), coworker: new Set<string>(), asks: [] as [string, string][], owes: new Set<string>() }
  for (let i = 0; i < n; i++) {
    const id = `et-${names[i]}`
    const answered = pick(r, [0, NOW - 3 * HOUR, NOW - 1000])
    const holder: OverviewHolder | undefined = pick(r, [undefined, 'you', 'me', { external: 'legal' }] as const)
    const items = r() < 0.4 ? Array.from({ length: Math.floor(r() * 3) }, (_, k) => ({ key: `K${k}`, move: `m${k}`, holder: pick(r, ['you', 'me', { external: 'bank' }] as const), seen: NOW - HOUR, ...(i + 1 < n && r() < 0.5 ? { builder: names[i + 1] } : {}) })) : []
    const progress: SessionProgress | undefined = r() < 0.75 ? {
      inFlight: pick(r, ['', 'building', 'testing']), next: pick(r, ['', 'open the PR', 'wait']), needsYou: r() < 0.3 ? ['pick one'] : [], at: pick(r, [NOW - 1000, NOW - HOUR, NOW - 5 * HOUR, NOW + 5]),
      ...(holder ? { holder } : {}), ...(r() < 0.3 ? { nextUrl: 'https://x.test/n' } : {}), ...(items.length ? { overview: { at: NOW - 2 * HOUR, items } } : {}),
    } as SessionProgress : undefined
    const info = {
      sessionId: id, tmuxName: names[i], topic: 't', threadId: `${id}-thread`, threadUrl: `https://chat.test/${id}`, createdAt: NOW - 9 * HOUR, lastActive: NOW - pick(r, [1000, HOUR, 30 * HOUR]),
      listening: false, engine: 'claude', adapter: { stop: async () => {}, liveness: (x: any) => x.deadAt ? 'dead' : 'alive', isConnected: () => false, usage: () => null }, sessionType: 'thread_owner',
      lastOperatorMessageAt: answered, ...(progress ? { progress } : {}), ...(i > 0 && r() < 0.6 ? { parentId: `et-${names[Math.floor(r() * i)]}` } : {}),
    } as unknown as SessionInfo
    registry.set(id, info)
    sessions.push(info)
    statuses.set(id, pick(r, withFacts ? STATUSES : QUIET_STATUSES))
    if (withFacts) {
      if (r() < 0.25) facts.pending.add(id)
      else if (r() < 0.25) facts.coworker.add(id)
      if (r() < 0.25 && n > 1) facts.asks.push([id, `et-${names[(i + 1 + Math.floor(r() * (n - 1))) % n]}`])
      if (r() < 0.25) facts.owes.add(id)
    }
  }
  for (const id of facts.pending) notePendingReply(id, { chat_id: `${id}-thread`, message_id: 'm', user: 'op', user_id: 'u', ts: '2026-01-01T00:00:00Z', operator: 'true' })
  for (const id of facts.coworker) notePendingReply(id, { chat_id: `${id}-thread`, message_id: 'c', user: 'cw', user_id: 'w', ts: '2026-01-01T00:00:00Z' })
  facts.asks.forEach(([a, b], k) => { if (a !== b) noteSend(a, b, 'question', NOW + k) })
  for (const id of facts.owes) registry.get(id)!.reportOwedSince = NOW - 1000
  return { sessions, statuses, facts }
}

/** A session's own word on its turn: the standing progress, whose "you" is no turn where an overview sent with it or since speaks for it. */
const ownWord = (s: SessionInfo) => { const p = standingProgress(s); return p?.holder === 'you' && p.overview && p.at <= p.overview.at ? { ...p, holder: undefined } : p }
/** Main's turn of a session: its own word's holder, next and next_url. */
const mainTurn = (s: SessionInfo) => { const p = ownWord(s); return p ? { ...(p.holder ? { holder: p.holder } : {}), next: p.next, ...(p.nextUrl ? { next_url: p.nextUrl } : {}) } : {} }

/** What decides a session's turn, from the spec alone: status; then, unless it declared "you", a reply owed to the operator; then an ask made since it last declared; then its own word. */
function decided(g: Gen, s: SessionInfo): { fact?: 'status' | 'reply' | 'ask'; turn: { holder?: unknown; next?: string; next_url?: string } } {
  const status = g.statuses.get(s.sessionId)!
  const move = homeStatusMove(status)
  if (move) return { fact: 'status', turn: { holder: 'you', next: move, next_url: s.threadUrl } }
  const p = ownWord(s)
  if (p?.holder !== 'you') {
    if (g.facts.pending.has(s.sessionId)) return { fact: 'reply', turn: { holder: 'me', next: 'answer the operator' } }
    // The asks as they were made, in order: a question ends the asked session's own open ask of the asker, and asking again moves an ask to the end.
    const open = new Map<string, Map<string, number>>()
    g.facts.asks.forEach(([a, c], k) => { if (a === c) return; open.get(c)?.delete(a); const m = open.get(a) ?? open.set(a, new Map()).get(a)!; m.delete(c); m.set(c, k) })
    // An ask counts unless the session declared a holder since (its `at` after the ask, which was made at NOW + k).
    const ask = [...open.get(s.sessionId) ?? []].filter(([, k]) => !p?.holder || NOW + k >= p.at).sort((x, y) => x[1] - y[1])[0]
    if (ask) return { fact: 'ask', turn: { holder: { external: registry.get(ask[0])!.tmuxName }, next: 'answer to my question', next_url: registry.get(ask[0])!.threadUrl } }
  }
  return { turn: mainTurn(s) }
}

const counts = { boards: 0, sessions: 0, noFact: 0, status: 0, reply: 0, ask: 0, owes: 0, coworker: 0 }
const quiet = { boards: 0, sessions: 0 }
beforeEach(() => { _resetReplyGuardForTesting(); _clearAsks() })
afterEach(() => { for (const s of [...registry.values()]) if (s.sessionId.startsWith('et-fz')) registry.delete(s.sessionId); _resetReplyGuardForTesting(); _clearAsks() })

const probe = (g: Gen) => async (s: SessionInfo) => ({ status: g.statuses.get(s.sessionId)!, actionable: false, oauthUrl: null })
const board = (rows: any[]) => dashboardTest!.buildBoard(rows, 0, [], { at: NOW, fits: () => true })

test('with no fact applying, the board and the turn equal main\'s across generated sessions', async () => {
  for (let seed = 1; seed <= 1500; seed++) {
    const g = generate(seed, false)
    const { rows } = await dashboardTest!.rowsOf(g.sessions, 99, new Map(), probe(g))
    const mainRows = rows.map(r => ({ ...r, progress: standingProgress(g.sessions.find(s => s.sessionId === r.sessionId)!) }))
    expect(JSON.stringify(board(rows)), `seed ${seed}`).toBe(JSON.stringify(board(mainRows)))
    for (const s of g.sessions) {
      expect(turnOf(s, g.statuses.get(s.sessionId)), `seed ${seed} ${s.tmuxName}`).toEqual(mainTurn(s))
      expect(effectiveTurnOf(s, g.statuses.get(s.sessionId)).fact, `seed ${seed}`).toBeUndefined()
      quiet.sessions++
    }
    quiet.boards++
    for (const s of g.sessions) registry.delete(s.sessionId)
  }
})

test('with facts, each session\'s turn is the first fact in the order, and a session none of them touches reads as main\'s', async () => {
  let touched = 0
  for (let seed = 10_001; seed <= 11_500; seed++) {
    const g = generate(seed, true)
    const { rows } = await dashboardTest!.rowsOf(g.sessions, 99, new Map(), probe(g))
    const b = board(rows)
    for (const s of g.sessions) {
      const status = g.statuses.get(s.sessionId)!
      const { fact, turn } = decided(g, s)
      expect(turnOf(s, status), `seed ${seed} ${s.tmuxName}`).toEqual(turn as never)
      expect(effectiveTurnOf(s, status).fact, `seed ${seed} ${s.tmuxName}`).toBe(fact)
      const row = rows.find(r => r.sessionId === s.sessionId)!
      if (fact === 'status') {
        // The operator is needed: the move is a need of its own, in the top On you; the session's progress, and so how it folds, is as it said.
        const stood = standingProgress(s)
        if (!stood) expect(row.progress, `seed ${seed}`).toBeUndefined()   // none is made: a session without progress is no root, as before
        else {
          expect(row.progress, `seed ${seed}`).toMatchObject({ by: 'status', holder: 'you', next: homeStatusMove(status) })
          const strip = ({ holder, next, nextUrl, by, ...rest }: any) => rest   // everything else it said, overview and lines included, is untouched
          expect(strip(row.progress), `seed ${seed}`).toEqual(strip(stood))
        }
        expect(row.statusNeed?.move, `seed ${seed}`).toBe(homeStatusMove(status))
        expect(b.onYou?.needs.some(n => n.text === homeStatusMove(status)), `seed ${seed} ${s.tmuxName}`).toBe(true)
        counts.status++
      } else {
        expect(row.statusNeed, `seed ${seed}`).toBeUndefined()
        if (fact) { counts[fact]++; if (row.progress) expect(row.progress.by, `seed ${seed}`).toBe(fact) } else { expect(row.progress, `seed ${seed}`).toEqual(standingProgress(s)); counts.noFact++ }
      }
      if (fact === 'ask' || fact === 'reply') expect(ownWord(s)?.holder, `seed ${seed}: a declared "you" is never replaced by these`).not.toBe('you')
      if (g.facts.coworker.has(s.sessionId) && !g.facts.pending.has(s.sessionId)) counts.coworker++
      if (g.facts.owes.has(s.sessionId)) counts.owes++
      counts.sessions++; touched += fact ? 1 : 0
    }
    counts.boards++
    for (const s of g.sessions) registry.delete(s.sessionId)
  }
  console.log(`effective-turn fuzz, no fact: ${quiet.boards} boards, ${quiet.sessions} sessions, board and turn equal to main's in all`)
  expect(touched).toBeGreaterThan(1000)
  console.log(`effective-turn fuzz, facts: ${counts.boards} boards, ${counts.sessions} sessions; untouched (equal to main): ${counts.noFact}; decided by status ${counts.status}, reply ${counts.reply}, ask ${counts.ask}; coworker-only pending (never a fact) ${counts.coworker}; owing a report ${counts.owes}`)
})
