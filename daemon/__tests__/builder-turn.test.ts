import { afterEach, describe, expect, test } from 'bun:test'
import { registry } from '../../sessions/registry.js'
import type { SessionInfo } from '../../sessions/registry.js'
import { __test as dashboardTest } from '../../app/dashboard.js'
import { _resetReplyGuardForTesting, notePendingReply } from '../../app/reply-guard.js'
import { _clearAsks, noteSend } from '../../sessions/asks.js'
import { itemsListed, lendersOf, liveNamesOf, overviewOf, turnOf } from '../../app/turn.js'
import { itemAskKey } from '../../shared/home-board.js'
import { occupied } from '../../sessions/occupancy.js'
import { occupancy } from '../../sessions/session-reachability.js'
import type { HomeStatus } from '../../shared/home-board.js'
import { waiting } from '../../web/tree.js'

process.stderr.write = (() => true) as any
const now = Date.now()
const mk = (id: string, name: string, over: Partial<SessionInfo> = {}): SessionInfo => {
  const info = {
    sessionId: id, tmuxName: name, topic: 't', threadId: `${id}-thread`, createdAt: now - 60_000, lastActive: now - 1000,
    threadUrl: `https://chat.test/${id}`, listening: false, engine: 'claude', adapter: { stop: async () => {}, liveness: (i: any) => i.deadAt ? 'dead' : 'alive', isConnected: () => false, usage: () => null }, sessionType: 'thread_owner', ...over,
  } as SessionInfo
  registry.set(id, info)
  return info
}
const progress = (over: Record<string, unknown> = {}) => ({ inFlight: 'building', next: 'open the PR', needsYou: [] as string[], at: now - 5000, ...over }) as NonNullable<SessionInfo['progress']>
afterEach(() => { for (const s of [...registry.values()]) if (s.sessionId.startsWith('bt-')) registry.delete(s.sessionId); _resetReplyGuardForTesting(); _clearAsks() })

const boardOf = async (ss: SessionInfo[], status: (s: SessionInfo) => HomeStatus) => {
  const { rows } = await dashboardTest!.rowsOf(ss, 50, new Map(), async s => ({ status: status(s), actionable: false, oauthUrl: null }))
  return dashboardTest!.buildBoard(rows, 0, [], { at: now, fits: () => true })
}
const item = (key: string, builder: string | undefined, holder: any, move = 'm') => ({ key, move, ...(holder ? { holder } : {}), ...(builder ? { builder } : {}), seen: now - 1000 })
const follow = (key: string, builder: string, move = 'm') => item(key, builder, undefined, move)

const flat = (board: any) => (board.sessions[0].progress.overview.groups as any[]).flatMap(g => g.items.map((i: any) => ({ ...i, group: g.kind })))
const ownerOf = (items: unknown[], over: Record<string, unknown> = {}) => mk('bt-o', 'owner', { progress: progress({ overview: { at: now, items } as never, ...over }) })
const ownBoard = async (ss: SessionInfo[], status: (s: SessionInfo) => HomeStatus) => {
  const { rows } = await dashboardTest!.rowsOf(ss, 50, new Map(), async s => ({ status: status(s), actionable: false, oauthUrl: null }))
  return dashboardTest!.buildBoard(rows, 0, [], { at: now, scope: { own: 'bt-o' }, fits: () => true })
}
const headline = (b: any, name = 'owner') => b.sessions.find((s: any) => s.name === name).progress.overview.headline as string

// Guards: the host died while a guest still ran in its thread; On you listed the host's card under the guest's name.
describe('a row draws the decision cards of its own session', () => {
  const card = (id: string, session: string) => ({ event: 'asked', kind: 'ask', id, session, thread: 'bt-h-thread', messageId: `m-${id}`, question: `Q ${id}?`, options: ['x', 'y'], pick: 'a', at: new Date(now - 3_600_000).toISOString() }) as any
  const draws = async (ss: SessionInfo[], cards: Array<[string, any[]]>) => {
    const { rows } = await dashboardTest!.rowsOf(ss, 50, new Map(cards), async () => ({ status: 'idle' as HomeStatus, actionable: false, oauthUrl: null }))
    return Object.fromEntries(rows.map(r => [r.name, (r.decisions ?? []).map(d => d.id)]))
  }
  test('a thread guest draws only the cards it asked, and the thread owner draws the thread\'s', async () => {
    const host = mk('bt-h', 'host', { threadId: 'bt-h-thread' })
    const guest = mk('bt-g', 'critic', { threadId: 'bt-h-thread', sessionType: 'thread_guest' })
    expect(await draws([host, guest], [['bt-h-thread', [card('d-host', 'host'), card('d-critic', 'critic')]]])).toEqual({ host: ['d-host', 'd-critic'], critic: ['d-critic'] })
  })
  test('with the host gone, the guest draws none of the host\'s cards', async () => {
    const guest = mk('bt-g', 'critic', { threadId: 'bt-h-thread', sessionType: 'thread_guest' })
    expect(await draws([guest], [['bt-h-thread', [card('d-host', 'host')]]])).toEqual({ critic: [] })
  })
})

describe('an item that sends a holder is exactly as sent', () => {
  test('an owner\'s "you" is its need while its builder is on a turn of its own, or at a login: the header, the top On you and the item all say it', async () => {
    const owner = ownerOf([{ ...item('INC-1', 'inv1', 'you', 'approve the refund'), name: 'INC-1' }])
    const inv1 = mk('bt-inv1', 'inv1', { parentId: 'bt-o', progress: progress({ holder: 'me', next: 'write the RCA' }) })
    for (const status of ['working', 'login_required'] as const) {
      const st = (s: SessionInfo): HomeStatus => s === inv1 ? status : 'working'
      const board = await boardOf([owner, inv1], st)
      expect(flat(await ownBoard([owner, inv1], st))[0]).toMatchObject({ group: 'you', holder: 'you', move: 'approve the refund' })
      expect(board.onYou!.needs.map(n => n.key ?? n.session?.name)).toEqual(status === 'working' ? ['INC-1'] : ['INC-1', 'inv1'])
      expect(headline(board)).toMatch(/^1 on you/)
    }
  })

  // Guards: a PM typed "worker: finish the review" and the row kept saying it after the worker had finished.
  test('a holder that is the builder itself follows the builder\'s turn; with no turn to follow it stays as sent', async () => {
    const owner = ownerOf([{ ...item('PR-84', 'b1', { external: 'b1' }, 'finish the review'), meanwhile: 'mine' }, item('PR-84b', 'b1', { external: 'b1' }, 'second row'), item('PR-85', 'gone', { external: 'gone' }, 'typed words')])
    const b1 = mk('bt-b1', 'b1', { parentId: 'bt-o', progress: progress({ holder: { external: 'legal' }, next: 'ask for the merge' }) })
    expect(flat(await ownBoard([owner, b1], () => 'working')).map((i: any) => [i.key, i.move, i.meanwhile]).sort()).toEqual([['PR-84', 'ask for the merge', 'mine'], ['PR-84b', 'with PR-84', undefined], ['PR-85', 'typed words', undefined]])
  })

  test('a builder\'s own needs are listed as the builder\'s, as they are on main: its status, and its needs_you lines beside an item that follows it', async () => {
    const owner = ownerOf([follow('INC-6', 'inv6')])
    const inv6 = mk('bt-inv6', 'inv6', { parentId: 'bt-o', progress: progress({ holder: 'you', next: 'choose A or B', needsYou: ['choose A or B for INC-6'] }) })
    const board = await boardOf([owner, inv6], () => 'working')
    expect(board.onYou!.needs.map(n => [n.key ?? null, n.session?.name ?? null, n.text])).toEqual([['INC-6', 'owner', 'choose A or B'], [null, 'inv6', 'choose A or B for INC-6']])
    // On its own board too: the line is the builder's, drawn under its chip beside the item.
    expect(flat(await ownBoard([owner, inv6], () => 'working'))[0]).toMatchObject({ move: 'choose A or B', chip: { lines: ['choose A or B for INC-6'] } })
  })
})

describe('an item that sends no holder follows its builder\'s effective turn', () => {
  test('its declared turn: holder, next as the move, and next_url, with the owner\'s own words on the item left as written', async () => {
    const owner = ownerOf([{ ...follow('T-1', 'b1', 'wait for b1'), name: 'the thing', url: 'https://t.test/1', links: ['https://github.com/x/y/pull/9'], moveUrl: 'https://owner.test/own' }])
    mk('bt-b1', 'b1', { parentId: 'bt-o', progress: progress({ holder: { external: 'legal' }, next: 'legal reviews', nextUrl: 'https://l.test/r' }) })
    const [i] = flat(await ownBoard([owner, registry.get('bt-b1')!], () => 'working'))
    expect(i).toMatchObject({ key: 'T-1', name: 'the thing', url: 'https://t.test/1', group: 'others', holder: { external: 'legal' }, move: 'legal reviews', moveUrl: 'https://l.test/r' })
    expect(i.links).toEqual([expect.objectContaining({ url: 'https://github.com/x/y/pull/9' })])
  })

  test('its status: a turn of you is the item once: the header counts it, the top On you lists it once, and the builder\'s same need is not listed again', async () => {
    const owner = ownerOf([follow('T-1', 'b1')])
    const b1 = mk('bt-b1', 'b1', { parentId: 'bt-o', progress: progress({ holder: 'me' }) })
    const st = (s: SessionInfo): HomeStatus => s === b1 ? 'plan_mode' : 'working'
    const board = await boardOf([owner, b1], st)
    expect(flat(await ownBoard([owner, b1], st))[0]).toMatchObject({ group: 'you', holder: 'you', move: 'Approve plan', moveUrl: 'https://chat.test/bt-b1' })
    expect(headline(board)).toMatch(/^1 on you/)
    expect(board.onYou!.needs.map(n => [n.key, n.text])).toEqual([['T-1', 'Approve plan']])
  })

  test('the reply and ask rules carry through: an operator reply owed is on the builder (me), an ask open is on the asked session (the owner itself: me)', async () => {
    const owner = ownerOf([follow('T-1', 'b1'), follow('T-2', 'b2')])
    const b1 = mk('bt-b1', 'b1', { parentId: 'bt-o', progress: progress({ holder: { external: 'legal' } }) })
    const b2 = mk('bt-b2', 'b2', { parentId: 'bt-o', progress: progress({ holder: { external: 'legal' }, at: now - 9000 }) })
    notePendingReply('bt-b1', { chat_id: 'bt-b1-thread', message_id: 'm', user: 'op', user_id: 'u', ts: '2026-01-01T00:00:00Z', operator: 'true' })
    noteSend('bt-b2', 'bt-o', 'question', now)
    const items = flat(await ownBoard([owner, b1, b2], () => 'working'))
    expect(items.find(i => i.key === 'T-1')).toMatchObject({ group: 'me', holder: 'me', move: 'answer the operator' })
    expect(items.find(i => i.key === 'T-2')).toMatchObject({ group: 'me', holder: 'me', move: 'answer to my question' })   // asked of the owner itself: its own move
  })

  test('with no turn to follow it waits on the builder, with the builder\'s last known next step or "no turn yet": it has none, ended, is not under the owner', async () => {
    const owner = ownerOf([follow('T-1', 'b1'), follow('T-2', 'b2'), follow('T-3', 'ghost'), follow('T-4', 'stray')])
    const b1 = mk('bt-b1', 'b1', { parentId: 'bt-o', progress: progress({ next: 'read the logs' }) })
    const b2 = mk('bt-b2', 'b2', { parentId: 'bt-o', progress: progress({ holder: 'you', next: 'x' }), deadAt: now })
    expect(occupied(occupancy(b2))).toBe(false)
    const root = mk('bt-x', 'other-root', {})
    const stray = mk('bt-stray', 'stray', { parentId: 'bt-x', progress: progress({ holder: 'you', next: 'elsewhere' }) })
    const items = flat(await ownBoard([owner, b1, root, stray], () => 'working'))
    expect(items.map(i => [i.key, i.holder, i.move])).toEqual([
      // A builder on the board is a live session, so the step it holds is hydra's (me, listed first); one that is ended or not on the board is an outside holder.
      ['T-1', 'me', 'read the logs'], ['T-4', 'me', 'no turn yet'], ['T-2', { external: 'b2' }, 'no turn yet'], ['T-3', { external: 'ghost' }, 'no turn yet'],
    ].map(([k, h, m]) => [k, h, m]) as never)
  })

  test('a builder with a turn and an empty next step leaves the item\'s own move', async () => {
    const owner = ownerOf([follow('T-1', 'b1', 'wait for b1')])
    mk('bt-b1', 'b1', { parentId: 'bt-o', progress: progress({ holder: { external: 'legal' }, next: '', inFlight: 'reviewing' }) })
    expect(flat(await ownBoard([owner, registry.get('bt-b1')!], () => 'working'))[0]).toMatchObject({ holder: { external: 'legal' }, move: 'wait for b1' })
  })

  test('its wait is that of the turn, from when hydra first saw it, never the builder\'s last progress: re-sending the same turn does not start it again', async () => {
    const owner = ownerOf([{ ...follow('INC-2', 'inv2'), seen: now - 3 * 86_400_000 }])
    // Sent a second ago, the same turn first seen a minute ago: listed, with the minute.
    mk('bt-inv2', 'inv2', { parentId: 'bt-o', progress: progress({ holder: 'you', next: 'pick A or B', at: now - 1000, turnSeen: now - 60_000 } as never) })
    const board = await boardOf([owner, registry.get('bt-inv2')!], () => 'working')
    expect(board.onYou).toMatchObject({ more: 0, pastDay: 0 })
    expect(board.onYou!.needs.map(n => [n.key, n.text, n.since])).toEqual([['INC-2', 'pick A or B', now - 60_000]])
    // The turn first seen three days ago is an old need, whenever it was sent.
    registry.get('bt-inv2')!.progress!.turnSeen = now - 3 * 86_400_000
    const old = await boardOf([owner, registry.get('bt-inv2')!], () => 'working')
    expect(old.onYou!.needs.map(n => n.wait)).toEqual(['⚠ 3d'])   // listed with its wait, not folded away
  })

  test('two items following one builder count its turn once: the first takes it, the other says it is with the first', async () => {
    const owner = ownerOf([follow('T-1', 'b1', 'first'), follow('T-2', 'b1', 'second')])
    const b1 = mk('bt-b1', 'b1', { parentId: 'bt-o', progress: progress({ holder: 'me', next: 'rebuild' }) })
    const st = (s: SessionInfo): HomeStatus => s === b1 ? 'login_required' : 'working'
    const board = await boardOf([owner, b1], st)
    expect(headline(board)).toMatch(/^1 on you/)
    expect(board.onYou!.needs.map(n => [n.key, n.text])).toEqual([['T-1', 'Send /login']])
    expect(flat(await ownBoard([owner, b1], st)).find(i => i.key === 'T-2')).toMatchObject({ holder: 'me', move: 'with T-1' })
  })

  test('a builder with its own row (it states its own overview) is followed too: its status is listed once', async () => {
    const owner = ownerOf([follow('T-1', 'b1')])
    const b1 = mk('bt-b1', 'b1', { parentId: 'bt-o', progress: progress({ holder: 'me', overview: { at: now, items: [item('S-1', 'none', 'me', 'inner')] } as never }) })
    const board = await boardOf([owner, b1], s => s === b1 ? 'login_required' : 'working')
    expect(board.onYou!.needs.filter(n => n.text === 'Send /login')).toHaveLength(1)
    expect(headline(board, 'b1')).toMatch(/^0 on you/)
  })

  // Guards: a message typed on the web under hydra's own "Send /login" taken for the answer to a question, and refused once the login is done.
  test('a builder\'s status is hydra\'s line, not a question, on its own row and on the item that follows it', async () => {
    const owner = ownerOf([follow('T-1', 'b1')])
    const b1 = mk('bt-b1', 'b1', { parentId: 'bt-o', progress: progress({ holder: 'me' }) })
    const answers = async (status: HomeStatus) => {
      const { rows } = await dashboardTest!.rowsOf([owner, b1], 50, new Map(), async s => ({ status: s.sessionId === 'bt-b1' ? status : 'working', actionable: false, oauthUrl: null }))
      return waiting(dashboardTest!.buildBoard(rows, 0, [], { at: now, nests: true, fits: () => true })).map(w => [w.name, w.asks.at(-1)!.text, w.asks.flatMap(a => a.state ? [] : a.text)])
    }
    expect(await answers('login_required')).toEqual([['owner', 'Send /login', []], ['b1', 'Send /login', []]])
    // Its own word is still a question.
    Object.assign(b1.progress!, { holder: 'you', next: 'which clock?' })
    expect(await answers('working')).toContainEqual(['owner', 'which clock?', ['which clock?']])
  })

  test('what an item says of a builder\'s turn is not said again under its chip or in the line of the other builders', async () => {
    const owner = ownerOf([follow('INC-1', 'crab'), follow('INC-3', 'owl')])
    const crab = mk('bt-crab', 'crab', { parentId: 'bt-o', progress: progress({ holder: 'you', next: 'approve the ledger correction' }) })
    const owl = mk('bt-owl', 'owl', { parentId: 'bt-o', progress: progress({ holder: 'me' }) })
    const st = (s: SessionInfo): HomeStatus => s === owl ? 'login_required' : 'working'
    expect(flat(await ownBoard([owner, crab, owl], st)).map(i => [i.key, i.chip?.lines ?? null])).toEqual([['INC-1', null], ['INC-3', null]])
    expect((await boardOf([owner, crab, owl], st)).sessions[0]!.progress!.overview!.others).toBeUndefined()
  })
})

describe('one ask is one entry, and the owner\'s own move is its own', () => {
  test('a builder\'s next of "you" that is also its needs_you line, case apart, is the item\'s: counted once, listed once, and not again under the chip', async () => {
    for (const line of ['approve the refund', 'Approve the refund']) {
      const owner = ownerOf([follow('INC-21', 'inv21')])
      const inv21 = mk('bt-inv21', 'inv21', { parentId: 'bt-o', progress: progress({ holder: 'you', next: 'approve the refund', needsYou: [line] }) })
      const board = await boardOf([owner, inv21], () => 'working')
      expect(board.onYou!.needs.map(n => [n.key ?? null, n.text])).toEqual([['INC-21', 'approve the refund']])
      expect(headline(board)).toMatch(/^1 on you/)
      expect(flat(await ownBoard([owner, inv21], () => 'working'))[0].chip.lines).toBeUndefined()
    }
  })

  test('a builder waiting on its owner, by a declared holder or by an ask, is the owner\'s own move: me, not others', async () => {
    const owner = ownerOf([follow('INC-50', 'inv50'), follow('INC-51', 'inv51')])
    mk('bt-inv50', 'inv50', { parentId: 'bt-o', progress: progress({ holder: { external: 'owner' }, next: 'review my RCA draft' }) })
    mk('bt-inv51', 'inv51', { parentId: 'bt-o', progress: progress({ holder: 'me' }) })
    noteSend('bt-inv51', 'bt-o', 'question', now)
    const b = await ownBoard([owner, registry.get('bt-inv50')!, registry.get('bt-inv51')!], () => 'working')
    expect(flat(b).map(i => [i.key, i.group, i.holder, i.move])).toEqual([['INC-50', 'me', 'me', 'review my RCA draft'], ['INC-51', 'me', 'me', 'answer to my question']])
    expect(headline(b)).toMatch(/^0 on you · 2 on me/)
  })
})

describe('hydra list --json says what the board says', () => {
  test('an item that follows its builder has the builder\'s effective turn in the listed overview', () => {
    const owner = ownerOf([follow('T-1', 'b1', 'wait'), item('T-2', 'b1', 'me', 'mine')])
    const b1 = mk('bt-b1', 'b1', { parentId: 'bt-o', progress: progress({ holder: { external: 'legal' }, next: 'legal reviews', nextUrl: 'https://l.test/r' }) })
    const lenders = lendersOf([owner, b1], ['working', 'working'])
    expect(overviewOf(owner, lenders).overview!.items.map(i => [i.key, i.holder, i.move, i.moveUrl])).toEqual([['T-1', { external: 'legal' }, 'legal reviews', 'https://l.test/r'], ['T-2', 'me', 'mine', undefined]])
  })

  // Guards: the on-call wake check reading a step that is stale on the board: the items a script gets are the board's, fields and holders resolved, none when none.
  test('items: the overview as the board reads it, in the tool\'s field names; absent when a session has none', () => {
    const owner = ownerOf([
      { ...follow('T-1', 'b1', 'wait'), name: 'Wire', label: 'stuck', url: 'https://l.test/t1', links: ['https://l.test/a'] },
      { ...item('T-2', 'b1', { external: 'b1' }, 'ask b1'), moveUrl: 'https://l.test/m', since: 123 },
      item('T-3', undefined, { external: 'bank' }, 'wait for the bank'),
    ])
    const b1 = mk('bt-b1', 'b1', { parentId: 'bt-o', progress: progress({ holder: { external: 'legal' }, next: 'legal reviews', nextUrl: 'https://l.test/r' }) })
    const lenders = lendersOf([owner, b1], ['working', 'working'])
    const listed = itemsListed(owner, lenders, liveNamesOf([owner, b1])).items!
    expect(listed[0]).toMatchObject({ key: 'T-1', name: 'Wire', label: 'stuck', holder: { external: 'legal' }, move: 'legal reviews', move_url: 'https://l.test/r', url: 'https://l.test/t1', builder: 'b1', links: ['https://l.test/a'] })
    expect(typeof listed[0]!.since).toBe('number')
    expect(listed[1]).toMatchObject({ key: 'T-2', holder: 'me', heldBy: 'b1', move: 'with T-1' })   // b1's turn is T-1's; this one says so
    expect(listed[2]).toMatchObject({ key: 'T-3', holder: { external: 'bank' } })
    expect(listed[2]!.since).toBe(now - 1000)   // no `since` sent: when hydra first saw it (`seen`)
    expect(Object.keys(listed[2]!).sort()).toEqual(['holder', 'key', 'move', 'since'])   // nothing absent is written as undefined
    expect(itemsListed(b1, lenders, liveNamesOf([owner, b1]))).toEqual({})
  })

  // Guards: a script reading the reply's link as where the move is done, once the board links an item's act to the reply that carried it.
  test('move_url is the session\'s own, even when the board links the act to the reply that carried the item', () => {
    const owner = ownerOf([{ ...item('T-9', undefined, { external: 'ops' }, 'run it'), moveUrl: 'https://l.test/task' }])
    owner.progress = { ...owner.progress!, askUrls: { [itemAskKey('T-9', 'run it')]: 'https://discord.com/channels/1/2/3' } }
    const lenders = lendersOf([owner], ['working'])
    expect(itemsListed(owner, lenders, liveNamesOf([owner])).items![0]!.move_url).toBe('https://l.test/task')
  })

  // Guards: a step held by a session that is gone read as hydra's own, as if a live session were acting on it.
  test('items: a step held by a dead session stays an outside holder; the board and the list name the same live sessions', () => {
    const owner = ownerOf([item('T-1', undefined, { external: 'b1' }, 'ask b1')])
    const b1 = mk('bt-b1', 'b1', { parentId: 'bt-o', progress: progress(), deadAt: now })
    const lenders = lendersOf([owner, b1], ['working', 'working'])
    expect(liveNamesOf([owner, b1]).has('b1')).toBe(false)
    expect(itemsListed(owner, lenders, liveNamesOf([owner, b1])).items![0]).toMatchObject({ holder: { external: 'b1' } })
    expect(itemsListed(owner, lenders, liveNamesOf([owner, b1])).items![0]).not.toHaveProperty('heldBy')
  })

  // Guards: a parent copying a builder's phase into its overview and letting it drift once the builder moves on,
  // and losing an item's phase when its builder has not sent one, on a second item (`with <key>`), or with no turn.
  test('an item following its builder takes the builder\'s phase when sent, keeps its own when none (all three branches), and keeps phase across turn facts', async () => {
    const owner = ownerOf([
      { ...follow('INC-1', 'b1', 'fallback'), name: 'Wire cancel', phase: ['investigating'] },
      { ...follow('INC-1b', 'b1', 'second'), name: 'Wire cancel 2', phase: ['deciding'] },
      { ...follow('INC-2', 'b2', 'fallback'), name: 'Ledger sync', phase: ['investigating'] },
      { ...follow('INC-3', 'b3', 'fallback'), name: 'Fee audit', phase: ['investigating'] },
      { ...item('INC-4', 'b4', { external: 'b4' }, 'check logs'), name: 'Typed row', phase: ['deciding'] },
      { ...item('INC-4b', 'b2', { external: 'b2' }, 'override me'), name: 'Typed second', phase: ['remediating'] },
      { ...item('INC-5', 'b1', 'you', 'approve it'), name: 'Explicit you', phase: ['remediating'] },
      { ...follow('INC-6', 'ghost', 'waiting'), name: 'No turn', phase: ['fixing'] },
    ])
    const b1 = mk('bt-b1', 'b1', { parentId: 'bt-o', progress: progress({ holder: 'me', next: 'push fix', phase: ['fixing'] }) })
    const b2 = mk('bt-b2', 'b2', { parentId: 'bt-o', progress: progress({ holder: 'you', next: 'pick the refund path', phase: ['fixed', 'deciding'] }) })
    const b3 = mk('bt-b3', 'b3', { parentId: 'bt-o', progress: progress({ holder: 'me', next: 'verify totals' }) })
    const b4 = mk('bt-b4', 'b4', { parentId: 'bt-o', progress: progress({ holder: { external: 'ops' }, next: 'wait on ops' }) })

    const all = [owner, b1, b2, b3, b4]
    const items = flat(await ownBoard(all, () => 'working'))
    expect(items.find(i => i.key === 'INC-1')?.phase).toEqual(['fixing'])           // builder's phase wins
    expect(items.find(i => i.key === 'INC-1b')?.phase).toEqual(['deciding'])        // second item on same builder (`with INC-1`) keeps its own phase
    expect(items.find(i => i.key === 'INC-2')?.phase).toEqual(['fixed', 'deciding'])
    expect(items.find(i => i.key === 'INC-3')?.phase).toEqual(['investigating'])    // builder sent no phase: item keeps its own
    expect(items.find(i => i.key === 'INC-4')?.phase).toEqual(['deciding'])         // typed onBuilder keeps its own phase when builder sends none
    expect(items.find(i => i.key === 'INC-4b')?.phase).toEqual(['remediating'])     // second item on b2 (`with INC-2`) keeps its own phase
    expect(items.find(i => i.key === 'INC-5')?.phase).toEqual(['remediating'])
    expect(items.find(i => i.key === 'INC-6')?.phase).toEqual(['fixing'])           // builder with no turn (`no turn yet`) keeps its own phase

    // Typed onBuilder takes the builder's phase once the builder sends one.
    b4.progress = progress({ holder: { external: 'ops' }, next: 'wait on ops', phase: ['remediating'] })
    expect(flat(await ownBoard(all, () => 'working')).find(i => i.key === 'INC-4')?.phase).toEqual(['remediating'])

    // Status override (login_required), owed reply, and open ask: builder's phase stays on the followed item and on turnOf.
    const stuckBoard = await boardOf(all, s => s === b1 ? 'login_required' : 'working')
    expect(stuckBoard.onYou!.needs.find(n => n.key === 'INC-1')).toMatchObject({ label: '⚠ Login needed', phase: ['fixing'] })
    expect(turnOf(b1, 'login_required')).toMatchObject({ holder: 'you', next: 'Send /login', phase: ['fixing'] })
    notePendingReply('bt-b1', { chat_id: 'bt-b1-thread', message_id: 'm', user: 'op', user_id: 'u', ts: '2026-01-01T00:00:00Z', operator: 'true' })
    expect(turnOf(b1, 'working')).toMatchObject({ holder: 'me', next: 'answer the operator', phase: ['fixing'] })
    expect(flat(await ownBoard(all, () => 'working')).find(i => i.key === 'INC-1')?.phase).toEqual(['fixing'])
    noteSend('bt-b4', 'bt-o', 'question', now)
    expect(turnOf(b4, 'working')).toMatchObject({ holder: { external: 'owner' }, next: 'answer to my question', phase: ['remediating'] })
    expect(flat(await ownBoard(all, () => 'working')).find(i => i.key === 'INC-4')?.phase).toEqual(['remediating'])

    // hydra list --json (`turnOf`, `overviewOf`, `itemsListed`) carries the phase too.
    const lenders = lendersOf(all, all.map(() => 'working'))
    expect(turnOf(b2, 'working')).toMatchObject({ phase: ['fixed', 'deciding'] })
    expect(turnOf(b3, 'working')).not.toHaveProperty('phase')
    const listed = itemsListed(owner, lenders, liveNamesOf(all)).items!
    expect(listed.find(i => i.key === 'INC-1')?.phase).toEqual(['fixing'])
    expect(listed.find(i => i.key === 'INC-2')?.phase).toEqual(['fixed', 'deciding'])
    expect(listed.find(i => i.key === 'INC-3')?.phase).toEqual(['investigating'])
  })
})
