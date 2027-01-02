// Overview items that name a builder, fuzzed, over generated trees (an owner whose overview names the sessions under it, some that are gone, with every
// shape of progress and every status). Three properties:
//  1. Where no item names a live builder, the board is the one the committed pin holds: the same bytes, asserted against the sha1 of every generated board
//     (fixtures/builder-turn-main-boards.json, written from the code before builders' turns existed).
//  2. Where every item sends its holder, builders named or not, the board is that one too, but for its headline (it counts items now, not builders' chips): every
//     item that sends a holder renders as it did (asserted the same way, headline left out).
//  3. An item that sends none follows its builder's effective turn, read from the facts themselves; one with no turn to follow waits on the builder; the header
//     counts the items held by you (and the owner's own status need), never a builder's chip.
// The counts are printed.
//
// The boards are drawn at a fixed clock (NOW, handed to rowsOf and buildBoard), so a rendered age ("2h") never moves the hashes. A change that moves a board
// on purpose regenerates the pin in one command, then the diff of the fixture is the review:
//   REGEN_BUILDER_TURN_FIXTURE=1 sh scripts/test.sh daemon/__tests__/builder-turn-fuzz.test.ts
import { afterAll, afterEach, expect, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'fs'
import { createHash } from 'crypto'
import { registry } from '../../sessions/registry.js'
import type { SessionInfo, SessionProgress } from '../../sessions/registry.js'
import { __test as dashboardTest } from '../../app/dashboard.js'
import { effectiveTurnOf } from '../../app/turn.js'
import { homeTroubleMove, standingProgress } from '../../infra/home-status.js'
import { NEEDS_LAYOUT } from '../../shared/home-layout.js'
import { itemsOf, type HomeStatus, type OverviewHolder } from '../../shared/home-board.js'

const NOW = 1_786_503_000_000
const HOUR = 3_600_000
const ALL: HomeStatus[] = ['disconnected', 'working', 'blocked', 'login_required', 'usage_limit', 'plan_mode', 'resume_prompt', 'unknown_dialog', 'needs_you', 'idle']
const QUIET: HomeStatus[] = ['disconnected', 'working', 'blocked', 'idle']
const MOVE: Partial<Record<HomeStatus, string>> = { login_required: 'Send /login', usage_limit: 'Dismiss usage limit', plan_mode: 'Approve plan', resume_prompt: 'Resume from summary', unknown_dialog: 'Answer the dialog' }
const rng = (seed: number) => () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32 }
const pick = <T>(r: () => number, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!

type Gen = { sessions: SessionInfo[]; statuses: Map<string, HomeStatus>; owner: SessionInfo }

/** `named`: whether the owner's items name builders. Without, the items name none and no session asks, so the generated board is the pinned one to the byte. */
function generate(seed: number, named: boolean, follow = false): Gen {
  const r = rng(seed)
  const n = 2 + Math.floor(r() * 5)
  const names = Array.from({ length: n }, (_, i) => `bf${seed}x${i}`)
  const statuses = new Map<string, HomeStatus>()
  const sessions: SessionInfo[] = []
  for (let i = 0; i < n; i++) {
    const id = `bt-${names[i]}`
    // Without builders named, no session may ask on the board by a declared "you" either: a folded session that asks was counted in the header before builders' turns, and no longer is (the next test).
    const holder: OverviewHolder | undefined = pick(r, named ? [undefined, 'you', 'me', { external: 'legal' }] as const : [undefined, 'me', { external: 'legal' }] as const)
    let overview: SessionProgress['overview']
    if (i === 0) {
      const items = Array.from({ length: 1 + Math.floor(r() * 5) }, (_, k) => {
        const own = pick(r, ['you', 'me', { external: 'bank' }] as const)
        const builder = named && r() < 0.8 ? (r() < 0.15 ? 'ghost' : names[1 + Math.floor(r() * (n - 1))]!) : undefined
        const leaves = !!builder && follow && r() < 0.6
        return { key: `K${k}`, move: `m${k}`, ...(leaves ? {} : { holder: own }), seen: NOW - HOUR, name: `n${k}`, ...(builder ? { builder } : {}), links: ['https://github.com/x/y/pull/1'] }
      })
      overview = { at: NOW - HOUR, items } as never
    }
    const progress = (i === 0 || r() < 0.75) ? {
      inFlight: pick(r, ['', 'building']), next: pick(r, ['', 'open the PR', 'wait']), needsYou: named && r() < 0.3 ? ['pick one'] : [], at: NOW - pick(r, [1000, HOUR]),
      ...(holder ? { holder } : {}), ...(r() < 0.3 ? { nextUrl: 'https://x.test/n' } : {}), ...(overview ? { overview } : {}),
    } as SessionProgress : undefined
    const info = {
      sessionId: id, tmuxName: names[i], topic: 't', threadId: `${id}-thread`, threadUrl: `https://chat.test/${id}`, createdAt: NOW - 9 * HOUR, lastActive: NOW - 1000 * (i + 1),
      listening: false, engine: 'claude', adapter: { stop: async () => {}, liveness: () => 'alive', isConnected: () => false, usage: () => null }, sessionType: 'thread_owner',
      lastOperatorMessageAt: 0, ...(progress ? { progress } : {}), ...(i > 0 ? { parentId: `bt-${names[0]}` } : {}),
    } as unknown as SessionInfo
    registry.set(id, info)
    sessions.push(info)
    statuses.set(id, pick(r, named ? ALL : QUIET))
  }
  return { sessions, statuses, owner: sessions[0]! }
}

afterEach(() => { for (const s of [...registry.values()]) if (s.sessionId.startsWith('bt-bf')) registry.delete(s.sessionId) })
const probe = (g: Gen) => async (s: SessionInfo) => ({ status: g.statuses.get(s.sessionId)!, actionable: false, oauthUrl: null })
const board = (rows: any[], scope?: { own: string }) => dashboardTest!.buildBoard(rows, 0, [], { at: NOW, ...(scope ? { scope } : {}), fits: () => true })

// The pin: the sha1 of the boards drawn from each generated tree (the list board and the owner's own board, as JSON; the headline and a status's `since` left
// out of `held`), by seed, for every seed the tests generate. REGEN_BUILDER_TURN_FIXTURE=1 writes it from this run instead of asserting against it.
const FIXTURE = new URL('./fixtures/builder-turn-main-boards.json', import.meta.url)
const REGEN = !!process.env.REGEN_BUILDER_TURN_FIXTURE
type Pin = { none: Record<string, string>; held: Record<string, string> }
const MAIN: Pin = REGEN ? { none: {}, held: {} } : JSON.parse(readFileSync(FIXTURE, 'utf8'))
const fresh: Pin = { none: {}, held: {} }
afterAll(() => { if (REGEN) writeFileSync(FIXTURE, '{\n"none": {\n' + Object.entries(fresh.none).map(([k, v]) => `"${k}": "${v}"`).join(',\n') + '\n},\n"held": {\n' + Object.entries(fresh.held).map(([k, v]) => `"${k}": "${v}"`).join(',\n') + '\n}\n}\n') })
/** The fields a board has gained since the boards were pinned (the layout, whether it nests, what a layout with no tree draws, a row's last activity, whether it holds a need): the pin is of what the board says, not of how it is laid out. */
const LAYOUT_KEYS = new Set(['layout', 'nested', 'troubleOnly', 'line', 'agent', 'activeAt', 'holds'])
/** The tag a need of a status gained ("⚠ Login needed"): a need with no key, the board says it in its text and now also in this field. Left out so the pin still proves nothing else changed. */
const isTrouble = (parent: unknown, k: string) => k === 'label' && typeof parent === 'object' && parent !== null && 'since' in parent && 'text' in parent && !('key' in parent)
/** What a need gained for the small board: the emoji of the session its case rolls up to, the builder's items it stands for, and a card's case kept. Left out for the same reason. */
const isSmallGain = (parent: unknown, k: string) => typeof parent === 'object' && parent !== null && 'since' in parent && 'text' in parent && (k === 'emoji' || k === 'folded' || (k === 'case' && 'decision' in parent))
/** The ids a need and its `session` gained, for the web page to name an ask and match a row by. Left out for the same reason. */
const isNeedId = (parent: unknown, k: string) => k === 'askId' || (k === 'sessionId' && typeof parent === 'object' && parent !== null && Object.keys(parent).join() === 'sessionId,name,url')
/** A need's mark that it is hydra's line on a state, not a question. */
const isStateMark = (k: string, x: unknown) => k === 'state' && x === true
const pinned = (v: unknown) => JSON.stringify(v, function (k, x) { return LAYOUT_KEYS.has(k) || isTrouble(this, k) || isSmallGain(this, k) || isNeedId(this, k) || isStateMark(k, x) ? undefined : x })
const hashOf = (v: string) => createHash('sha1').update(v).digest('hex')

test('with no item naming a builder, the boards are the pinned ones, byte for byte', async () => {
  for (let seed = 1; seed <= 1500; seed++) {
    const g = generate(seed, false)
    const { rows } = await dashboardTest!.rowsOf(g.sessions, 99, new Map(), probe(g), NOW)
    const h = hashOf(pinned([board(rows), board(rows, { own: g.owner.sessionId })]))
    fresh.none[seed] = h
    if (!REGEN) expect(h, `seed ${seed}`).toBe(MAIN.none[seed]!)
    for (const s of g.sessions) registry.delete(s.sessionId)
  }
  if (!REGEN) expect(Object.keys(MAIN.none).length).toBe(1500)
  console.log(`builder-turn fuzz, no item naming a builder: ${Object.keys(fresh.none).length} boards, each equal to its pinned hash`)
})

// A status's `since` is the clock of the run (hydra first read it just now), so it is left out with the headline.
const withoutHeadline = (v: unknown) => JSON.stringify(v, function (k, x) { return k === 'headline' || k === 'since' || LAYOUT_KEYS.has(k) || isTrouble(this, k) || isSmallGain(this, k) || isNeedId(this, k) || isStateMark(k, x) ? undefined : x })

test('with every item sending its holder, builders named, the board is the pinned one but for its headline, and each item is as sent', async () => {
  for (let seed = 10_001; seed <= 11_500; seed++) {
    const g = generate(seed, true)
    const { rows } = await dashboardTest!.rowsOf(g.sessions, 99, new Map(), probe(g), NOW)
    const boards = [board(rows), board(rows, { own: g.owner.sessionId })]
    const ownerRow = (dashboardTest!.withBuilderTurns?.(rows) ?? rows).find(r => r.sessionId === g.owner.sessionId)!   // (main has no turns to read)
    const sent = g.owner.progress!.overview!.items
    expect(itemsOf(ownerRow as never).items.filter(i => !i.derived), `seed ${seed}`).toEqual(sent as never)
    const h = hashOf(withoutHeadline(boards))
    fresh.held[seed - 10_000] = h
    if (!REGEN) expect(h, `seed ${seed}`).toBe(MAIN.held[seed - 10_000]!)
    for (const s of g.sessions) registry.delete(s.sessionId)
  }
  if (!REGEN) expect(Object.keys(MAIN.held).length).toBe(1500)
  console.log(`builder-turn fuzz, every item sending its holder: ${Object.keys(fresh.held).length} boards, each equal to its pinned hash, each item as sent`)
})

test('an item that sends no holder follows its builder\'s turn or waits on the builder; the header counts items', async () => {
  const c = { boards: 0, items: 0, followed: 0, waits: 0, sent: 0, chips: 0 }
  for (let seed = 20_001; seed <= 21_500; seed++) {
    const g = generate(seed, true, true)
    const { rows } = await dashboardTest!.rowsOf(g.sessions, 99, new Map(), probe(g), NOW)
    const b = board(rows, { own: g.owner.sessionId })
    const ownerRow = dashboardTest!.withBuilderTurns(rows).find(r => r.sessionId === g.owner.sessionId)!
    const items = itemsOf(ownerRow as never).items.filter(i => !i.derived)
    const sent = g.owner.progress!.overview!.items
    expect(items.length, `seed ${seed}`).toBe(sent.length)
    const claimed = new Map<string, string>()
    for (const it of items) {
      const was = sent.find(s => s.key === it.key)!
      c.items++
      expect([it.name, it.url, it.links, it.builder, it.key], `seed ${seed}`).toEqual([was.name, was.url, was.links, was.builder, was.key])
      if (was.holder) { c.sent++; expect([it.holder, it.move, it.moveUrl, it.since], `seed ${seed} ${it.key}`).toEqual([was.holder, was.move, was.moveUrl, was.since]); continue }
      // The builder's turn from the facts themselves, not from the row.
      const live = g.sessions.find(s => s !== g.owner && s.tmuxName.toLowerCase() === was.builder!.toLowerCase())
      const t = live ? effectiveTurnOf(live, g.statuses.get(live.sessionId)) : undefined
      if (t?.holder && !claimed.has(was.builder!.toLowerCase())) {
        claimed.set(was.builder!.toLowerCase(), was.key)
        c.followed++
        expect([it.holder, it.move, it.moveUrl, it.since], `seed ${seed} ${it.key}`).toEqual([t.holder, t.next || was.move, t.nextUrl, t.since ?? was.seen] as never)
      } else {
        c.waits++
        expect([it.holder, it.move, it.moveUrl, it.since], `seed ${seed} ${it.key}`).toEqual([{ external: was.builder }, claimed.has(was.builder!.toLowerCase()) ? `with ${claimed.get(was.builder!.toLowerCase())}` : (live && standingProgress(live)?.next) || 'no turn yet', undefined, was.seen] as never)
      }
    }
    // The header counts the items held by you and the owner's own status need: never a builder's chip.
    const headline = b.sessions[0]!.progress!.overview!.headline!
    const you = itemsOf(ownerRow as never).items.filter(i => i.holder === 'you').length + (ownerRow.statusNeed && !ownerRow.turnCarried ? 1 : 0)
    expect(headline, `seed ${seed}`).toMatch(new RegExp(`^${you} on you`))
    c.chips += b.sessions[0]!.progress!.overview!.others?.filter(o => o.needs).length ?? 0
    c.boards++
    for (const s of g.sessions) registry.delete(s.sessionId)
  }
  console.log(`builder-turn fuzz, items that follow: ${c.boards} boards, ${c.items} items; sent a holder ${c.sent}; followed a builder's turn ${c.followed}; waited on the builder ${c.waits}; header equal to items held by you in all, with ${c.chips} builder chips asking that it did not count`)
  expect(c.followed).toBeGreaterThan(500)
  expect(c.waits).toBeGreaterThan(300)
})

test('where a layout draws no tree, every trouble state of every session is exactly one ⚠ item in On you, even when an item of another session carries it', async () => {
  let sessions = 0, tagged = 0
  for (let seed = 20_001; seed <= 21_500; seed++) {
    const g = generate(seed, true, true)
    const { rows } = await dashboardTest!.rowsOf(g.sessions, 99, new Map(), probe(g), NOW)
    const b = dashboardTest!.buildBoard(rows, 0, [], { at: NOW, layout: NEEDS_LAYOUT, fits: () => true, uncut: true })
    const troubled = rows.filter(r => homeTroubleMove(r.status)).length
    const tags = (b.onYou?.needs ?? []).filter(n => /^⚠ (?!Needs you)/.test(n.label ?? '')).length
    expect(tags, `seed ${seed}`).toBe(troubled)
    sessions += troubled; tagged += tags
    for (const s of g.sessions) registry.delete(s.sessionId)
  }
  console.log(`builder-turn fuzz, trouble as an item: ${sessions} sessions in trouble, ${tagged} ⚠ items`)
})
