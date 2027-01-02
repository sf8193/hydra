// The board's order and its fold (app/dashboard.ts buildBoard): what wants the operator first, then working, then idle, each by last
// activity; a session idle past LONG_IDLE_MS named on one line instead of a row.
import { describe, expect, test } from 'bun:test'
import { __test as dashboardTest, homeBoardFor } from '../../app/dashboard.js'
import { WebGateway } from '../../gateways/web.js'
import { gateway } from '../../infra/config.js'
import { transport } from '../../sessions/bridge-transport.js'
import { registry } from '../../sessions/registry.js'
import { nowMs } from '../../shared/clock.js'
import { LONG_IDLE_MS, heldOf, type HomeStatus } from '../../shared/home-board.js'
import { DEFAULT_LAYOUT } from '../../shared/home-layout.js'
import { fakeAdapter } from './test-harness.js'

type Row = Parameters<NonNullable<typeof dashboardTest>['buildBoard']>[0][number]
const NOW = 10 * LONG_IDLE_MS
const row = (name: string, status: HomeStatus, idleFor: number): Row => ({
  name, sessionId: name, emoji: '🦬', desc: name, lastActive: NOW - idleFor, status, actionable: false, url: `https://x.test/${name}`,
  oauthUrl: null, watches: [], contextLinks: [], artifacts: [], sessionType: 'thread_owner', openLines: false, now: NOW,
})
/** The needs a row draws as items of its own (the top On you did not list them): derived items. */
const drawnNeeds = (s: { progress?: { overview?: { groups: { items: { derived?: true; move: string }[] }[] } } }): string[] => s.progress?.overview?.groups.flatMap(g => g.items.filter(i => i.derived).map(i => i.move)) ?? []
const build = (rows: Row[], first?: string) => dashboardTest!.buildBoard(rows, 0, [], { at: NOW, scope: first ? { own: first } : undefined, fits: () => true })

describe('the board fold', () => {
  test('idle a day exactly keeps its row; a minute more is named in the line instead', () => {
    const board = build([row('day', 'idle', LONG_IDLE_MS), row('dayplus', 'idle', LONG_IDLE_MS + 60_000)])
    expect(board.sessions.map(s => s.name)).toEqual(['day'])
    expect(board.longIdle).toEqual([{ name: 'dayplus', url: 'https://x.test/dayplus' }])
  })

  // Guards: a quiet board hiding the sessions that do want the operator: only idle, nothing asked, folds.
  test('a session that wants the operator, or is working, keeps its row however long since it was active', () => {
    const old = 9 * LONG_IDLE_MS
    const board = build([row('asks', 'needs_you', old), row('dead', 'disconnected', old), row('busy', 'working', old), row('dialog', 'plan_mode', old)])
    expect(board.sessions).toHaveLength(4)
    expect(board.longIdle).toEqual([])
  })

  test('folded sessions are named most recently active first', () => {
    const board = build([row('nine', 'idle', 9 * LONG_IDLE_MS), row('two', 'idle', 2 * LONG_IDLE_MS), row('five', 'idle', 5 * LONG_IDLE_MS)])
    expect(board.longIdle.map(s => s.name)).toEqual(['two', 'five', 'nine'])
  })

  test("a scoped board's own session stays first with its row, whatever its status and however long idle", () => {
    const board = build([row('asks', 'needs_you', 60_000), row('lead', 'idle', 3 * LONG_IDLE_MS), row('busy', 'working', 0)], 'lead')
    expect(board.sessions.map(s => s.name)).toEqual(['lead', 'asks', 'busy'])
    expect(board.longIdle).toEqual([])
  })

  // Guards: live sessions idle > 24h (and all-idle subtrees) disappearing into board.longIdle on gateways with keepLongIdle: true, breaking flat foldRows, or breaking notListed math.
  test('keepLongIdle keeps >24h idle sessions and all-idle subtrees in board.sessions for nested and flat boards, with longIdle empty and no notListed', () => {
    const old = 2 * LONG_IDLE_MS
    const rows: Row[] = [
      row('solo', 'idle', old),
      row('parent', 'idle', old),
      { ...row('child', 'idle', old), parentId: 'parent' },
    ]
    const treeOnly = { modules: ['on_you', 'tree'] as const }
    const nested = dashboardTest!.buildBoard(rows, 0, [], { at: NOW, fits: () => true, nests: true, keepLongIdle: true, layout: treeOnly })
    expect(nested.sessions.map(s => s.name)).toEqual(['solo', 'parent'])
    expect(nested.sessions[1]!.children?.map(c => c.name)).toEqual(['child'])
    expect(nested.longIdle).toEqual([])
    expect(nested.notListed).toBeUndefined()

    const flat = dashboardTest!.buildBoard(rows, 0, [], { at: NOW, fits: () => true, nests: false, keepLongIdle: true, layout: treeOnly })
    expect(flat.sessions.map(s => s.name)).toEqual(['solo', 'parent', 'child'])
    expect(flat.longIdle).toEqual([])
    expect(flat.notListed).toBeUndefined()

    const flatProgress = dashboardTest!.buildBoard([
      { ...row('parent', 'idle', old), progress: { inFlight: 'waiting', next: 'done', needsYou: [], at: NOW - old } },
      { ...row('child', 'idle', old), parentId: 'parent' },
    ], 0, [], { at: NOW, fits: () => true, nests: false, keepLongIdle: true, layout: treeOnly })
    expect(flatProgress.sessions.map(s => s.name)).toEqual(['parent'])
    expect(flatProgress.longIdle).toEqual([])
    expect(flatProgress.notListed).toBeUndefined()

    // Default (keepLongIdle unset) still folds an all-idle subtree into longIdle on a nested board too (Discord/Slack).
    const folded = dashboardTest!.buildBoard(rows, 0, [], { at: NOW, fits: () => true, nests: true })
    expect(folded.sessions).toEqual([])
    expect(folded.longIdle.map(s => s.name)).toEqual(['solo', 'parent', 'child'])
  })

  // Guards: keepLongIdle: true not wired from WebGateway.homeDrawing through homeDrawn() into homeBoardFor().
  test('homeBoardFor with WebGateway.homeDrawing keeps >24h idle sessions in board.sessions', async () => {
    const id = 'web-long-idle-e2e'
    const threadId = 'web-00000000-0000-4000-8000-00000000cafe'
    const hadDrawing = Object.prototype.hasOwnProperty.call(gateway, 'homeDrawing')
    const prevDrawing = gateway.homeDrawing
    Object.assign(gateway, { homeDrawing: new WebGateway('/unused').homeDrawing })
    registry.set(id, {
      sessionId: id, tmuxName: id, threadId, topic: 'idle test', createdAt: 1, lastActive: nowMs() - 2 * LONG_IDLE_MS,
      listening: false, engine: 'claude', sessionType: 'thread_owner',
      adapter: fakeAdapter({ liveness: () => 'alive', usage: () => null, turn: () => ({ live: 'idle', activityAt: null, confirmedComplete: false, answer: () => null }) }),
    } as never)
    transport.set(id, { sessionId: id, buf: '', socket: { write: () => true, end() {}, destroyed: false } } as never)
    try {
      const board = await homeBoardFor('', true, 60, DEFAULT_LAYOUT)
      const row = board.sessions.find(s => s.sessionId === id)
      expect(row?.status.state).toBe('idle')
      expect(board.longIdle).toEqual([])
    } finally {
      if (hadDrawing) Object.assign(gateway, { homeDrawing: prevDrawing })
      else delete (gateway as { homeDrawing?: unknown }).homeDrawing
      transport.delete(id)
      registry.delete(id)
    }
  })
})

describe('the board order', () => {
  test('what wants the operator, then working, then idle; within each, most recently active first', () => {
    const board = build([
      row('idle-new', 'idle', 60_000), row('work-old', 'working', 3_600_000), row('asks', 'needs_you', 7_200_000),
      row('work-new', 'working', 0), row('login', 'login_required', 60_000), row('idle-old', 'idle', 3_600_000),
    ])
    expect(board.sessions.map(s => s.name)).toEqual(['login', 'asks', 'work-new', 'work-old', 'idle-new', 'idle-old'])
  })

  test('each row is aged from its last activity', () => {
    const board = build([row('a', 'idle', 30_000), row('b', 'idle', 2 * 3_600_000 + 5 * 60_000)])
    expect(board.sessions.map(s => s.age)).toEqual(['just now', '2h 5m ago'])
  })

  // Guards: a row that says nothing of its progress's age until it is behind the session's work, or one that flags every idle session, a resumed
  // one (a resume moves lastActive and keeps the old progress) or a finished one the operator wrote to.
  test('a row flags its progress as stale only when the session has been active well past it', () => {
    const at = NOW - 3 * 3_600_000
    const withProgress = (name: string, activeAgo: number, said: number, status: 'working' | 'idle' = 'working') =>
      ({ ...row(name, status, activeAgo), progress: { inFlight: 'a', next: 'b', needsYou: [], at: said } })
    const board = build([
      withProgress('behind', 0, at),                       // worked up to now, last said 3h ago
      withProgress('current', 0, NOW - 5 * 60_000),        // said it 5m ago
      withProgress('quiet', 3 * 3_600_000, at),            // said it 3h ago and has done nothing since
      withProgress('edge', 0, NOW - 30 * 60_000),          // exactly 30 minutes: not yet
      withProgress('resumed', 0, at, 'idle'),              // active now only because it was resumed or written to, and not working
    ])
    const stale = Object.fromEntries(board.sessions.map(s => [s.name, s.progress!.stale]))
    expect(stale).toEqual({ behind: '3h ago', current: undefined, quiet: undefined, edge: undefined, resumed: undefined })
  })

  // Guards: a row that contradicts itself, an Idle chip beside a "Needs you" line the operator already answered; and a need listed twice, in the On you at the top and in its row.
  test('a need the operator answered is nowhere; an open one is in the board-wide On you and not repeated in its row', () => {
    const progress = { inFlight: 'build', next: 'ship', needsYou: ['pick a name'], at: NOW - 60_000 }
    const selfOf = (b: ReturnType<typeof build>) => b.sessions[0].progress!.self?.move
    const boardOf = (openNeed: boolean) => build([{ ...row('s', openNeed ? 'needs_you' : 'idle', 0), progress, openLines: openNeed }])
    expect(boardOf(true).onYou!.needs.map(n => [n.session?.name, n.text, n.since])).toEqual([['s', 'pick a name', NOW - 60_000]])
    expect(selfOf(boardOf(true))).toBe('build · next: ship')
    expect(drawnNeeds(boardOf(true).sessions[0])).toEqual([])
    expect(boardOf(false).onYou).toEqual({ needs: [], more: 0, pastDay: 0 })
    expect(selfOf(boardOf(false))).toBe('build · next: ship')
    expect(drawnNeeds(boardOf(false).sessions[0])).toEqual([])
  })

  // Guards: a need dropped from both places when the block at the top is full.
  test('past the lines the On you lists, the need stays in its row and the rest is counted', () => {
    const rows = Array.from({ length: 12 }, (_, i) => ({ ...row(`s${i}`, 'needs_you', 0), progress: { inFlight: 'a', next: 'b', needsYou: [`need ${i}`], at: NOW - (12 - i) * 60_000 }, openLines: true }))
    const board = build(rows)
    expect(board.onYou!.needs).toHaveLength(10)
    expect(board.onYou!.more).toBe(2)
    expect(board.onYou!.needs[0]!.text).toBe('need 0')
    const drawn = (name: string) => drawnNeeds(board.sessions.find(s => s.name === name)!)
    expect(drawn('s0')).toEqual([])
    expect(drawn('s11')).toEqual(['need 11'])
  })

  // Guards: two sessions' items that share a key (a ticket two sessions both carry) merged into one, so one of the operator's asks is on no list; heldOf already keys by session and key.
  test('On you: the same item key in two sessions is two entries, each its own session\'s, oldest first; a builder\'s item that a parent follows is the parent\'s one', () => {
    const item = (since: number) => ({ key: 'BANK-1', move: 'approve', holder: 'you' as const, since, seen: since })
    const rows = [
      { ...row('a', 'needs_you', 0), progress: { inFlight: 'a', next: 'b', needsYou: [], at: NOW, overview: { at: NOW, items: [item(NOW - 5000)] } } },
      { ...row('b', 'needs_you', 0), progress: { inFlight: 'a', next: 'b', needsYou: [], at: NOW, overview: { at: NOW, items: [item(NOW - 9000)] } } },
    ]
    expect(build(rows).onYou!.needs.map(n => [n.session?.name, n.key, n.since])).toEqual([['b', 'BANK-1', NOW - 9000], ['a', 'BANK-1', NOW - 5000]])
    // The same key on a parent's item that names the builder and on that builder's own overview is one ask: the parent's.
    const follow = [
      { ...row('lead', 'needs_you', 0), progress: { inFlight: 'a', next: 'b', needsYou: [], at: NOW, overview: { at: NOW, items: [{ ...item(NOW - 5000), builder: 'kid' }] } } },
      { ...row('kid', 'needs_you', 0), progress: { inFlight: 'a', next: 'b', needsYou: [], at: NOW, overview: { at: NOW, items: [item(NOW - 9000)] } } },
    ]
    expect(build(follow).onYou!.needs.map(n => [n.session?.name, n.key])).toEqual([['lead', 'BANK-1']])
  })

  // Guards: a grandparent, a parent and a builder carrying one key: the builder's item was listed under an entry the parent's had already folded into the grandparent's, so its row drew it again.
  test('a chain of builders on one key is one ask, the top one\'s, and no row below it draws it again', () => {
    const item = (since: number, builder?: string) => ({ key: 'BANK-1', move: 'approve', holder: 'you' as const, since, seen: since, ...(builder ? { builder } : {}) })
    const own = (name: string, it: ReturnType<typeof item>) => ({ ...row(name, 'needs_you', 0), progress: { inFlight: 'a', next: 'b', needsYou: [], at: NOW, overview: { at: NOW, items: [it] } } })
    const board = build([own('top', item(NOW - 1000, 'mid')), own('mid', item(NOW - 2000, 'kid')), own('kid', item(NOW - 3000))])
    expect(board.onYou!.needs.map(n => [n.session?.name, n.key])).toEqual([['top', 'BANK-1']])
    const keysIn = (name: string) => (board.sessions.find(s => s.name === name)!.progress?.overview?.groups ?? []).flatMap(g => g.items.map(i => i.key))
    expect(keysIn('mid')).toEqual([])
    expect(keysIn('kid')).toEqual([])
  })

  // Guards: the same chain held by me or by someone else: heldOf folded one hop, so the builder's item was listed under an entry already gone and its row drew it again.
  test('a chain of builders on one key, held by me or by others, is one item and no row below the top draws it again', () => {
    for (const holder of ['me', { external: 'legal' }] as const) {
      const item = (since: number, builder?: string) => ({ key: 'BANK-1', move: 'wait', holder, since, seen: since, ...(builder ? { builder } : {}) })
      const own = (name: string, it: ReturnType<typeof item>) => ({ ...row(name, 'idle', 0), progress: { inFlight: 'a', next: 'b', needsYou: [], at: NOW, overview: { at: NOW, items: [it] } } })
      const board = build([own('top', item(NOW - 1000, 'mid')), own('mid', item(NOW - 2000, 'kid')), own('kid', item(NOW - 3000))])
      const held = holder === 'me' ? board.onMe : board.onOthers
      expect(held!.items.map(n => [n.session?.name, n.key])).toEqual([['top', 'BANK-1']])
      // Every session's item is accounted for as listed (the top's entry), so no row draws it again.
      const rows = [own('top', item(NOW - 1000, 'mid')), own('mid', item(NOW - 2000, 'kid')), own('kid', item(NOW - 3000))]
      const { listed, held: heldNow } = heldOf(rows as never, holder === 'me' ? 'me' : 'others', () => true, NOW)
      expect([...listed].sort()).toEqual(['kid\nBANK-1', 'mid\nBANK-1', 'top\nBANK-1'].map(k => k.replace(/^(\w+)/, m => rows.find(r => r.name === m)!.sessionId)).sort())
    }
  })

  // Guards: a session with an overview also drawing its needs_you lines, which put a case on the board a second time (here as on you, while its overview holds it for someone else).
  test('one source per session: with an overview its needs_you lines are drawn nowhere; without one they are', () => {
    const overview = { at: NOW, items: [
      { key: 'CASE-83', move: 'legal is reviewing', holder: { external: 'legal' }, seen: NOW },
      { key: 'CASE-90', move: 'pick a vendor', holder: 'you' as const, since: NOW - 5000, seen: NOW - 5000 },
    ] }
    const lines = ['CASE-83 needs a nod', 'approve the plan']
    const rows = [
      { ...row('lead', 'needs_you', 0), openLines: true, progress: { inFlight: 'a', next: 'b', needsYou: lines, at: NOW, overview } },
      { ...row('plain', 'needs_you', 0), openLines: true, progress: { inFlight: 'a', next: 'b', needsYou: ['sign it'], at: NOW - 1000 } },
    ]
    const board = build(rows)
    expect(board.onYou!.needs.map(n => [n.session?.name, n.key ?? n.text])).toEqual([['lead', 'CASE-90'], ['plain', 'sign it']])
    const drawn = (name: string) => drawnNeeds(board.sessions.find(s => s.name === name)!)
    expect(drawn('lead')).toEqual([])
    // The plain session's line is listed at the top, so its row does not repeat it.
    expect(drawn('plain')).toEqual([])
  })

  // Guards: a board of one session's tree repeating, above its own row, the items that row draws in full; and naming the session on each line of its own block.
  test('a scoped board: its own overview is drawn once, in its row; without one the block is drawn and does not name the session', () => {
    const overview = { at: NOW, items: [{ key: 'K-1', move: 'approve', holder: 'you' as const, since: NOW - 5000, seen: NOW - 5000 }] }
    const withOverview = build([{ ...row('root', 'needs_you', 0), progress: { inFlight: 'a', next: 'b', needsYou: [], at: NOW, overview } }], 'root')
    expect(withOverview.onYou).toBeNull()
    const ov = withOverview.sessions[0]!.progress!.overview!
    expect(ov.groups[0]!.items.map(i => i.key)).toEqual(['K-1'])
    expect(ov.groups[0]!.above).toBeUndefined()
    const plain = build([{ ...row('root', 'needs_you', 0), openLines: true, progress: { inFlight: 'a', next: 'b', needsYou: ['pick one'], at: NOW - 1000 } }], 'root')
    expect(plain.onYou!.needs).toMatchObject([{ text: 'pick one', since: NOW - 1000, emoji: plain.sessions[0]!.emoji }])
  })

  // Guards: a need waiting for days heading the block of every session; and a need folded out of the block vanishing from the board.
  test('an all-sessions board lists needs oldest first, a wait past a day before a fresh one; a need is never folded into a row', () => {
    const progress = (at: number) => ({ inFlight: 'a', next: 'b', needsYou: ['sign it'], at })
    const rows = [
      { ...row('stale', 'needs_you', 0), openLines: true, progress: progress(NOW - LONG_IDLE_MS - 1) },
      { ...row('fresh', 'needs_you', 0), openLines: true, progress: progress(NOW - 60_000) },
    ]
    const board = build(rows)
    expect(board.onYou).toMatchObject({ more: 0, pastDay: 0 })
    expect(board.onYou!.needs.map(n => n.session?.name)).toEqual(['stale', 'fresh'])
    const drawn = (name: string) => drawnNeeds(board.sessions.find(s => s.name === name)!)
    expect(drawn('stale')).toEqual([])
    expect(drawn('fresh')).toEqual([])
    // Past the room, the count says how many of the rest are past a day.
    expect(build(rows, 'fresh').onYou).toMatchObject({ pastDay: 0 })
  })

  // Guards: an operator's reply clearing an item the session still holds on them, which left an On you above a row that said nothing was needed.
  test('an item held by you stays on the board after the operator writes; a needs_you line goes', () => {
    const progress = { inFlight: 'a', next: 'b', needsYou: ['pick one'], at: NOW - 1000, overview: { at: NOW, items: [{ key: 'K-1', move: 'approve', holder: 'you' as const, since: NOW - 5000, seen: NOW - 5000 }] } }
    const board = build([{ ...row('a', 'needs_you', 0), openLines: false, progress }])
    expect(board.onYou!.needs.map(n => n.key)).toEqual(['K-1'])
    expect(board.onYou!.more).toBe(0)
    expect(drawnNeeds(board.sessions[0])).toEqual([])
  })
})
