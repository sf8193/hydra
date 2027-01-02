// `[feeds.<id>]`: a session's stored progress moves on, and each feed that covers it posts one message of what changed.
import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from 'bun:test'
import { applyProgress } from '../../app/progress.js'
import { _closeFeedWindowsForTesting, _resetFeedsForTesting, bindFeeds } from '../../app/feeds.js'
import { EMPTY_CONFIG } from '../../config/load.js'
import { gateway } from '../../infra/config.js'
import { _resetForTesting as resetBus } from '../../infra/event-bus.js'
import { _setHydraConfigForTesting } from '../../infra/hydra-config.js'
import { killSession } from '../../app/session-lifecycle.js'
import { applySessionItems } from '../../sessions/items.js'
import { ENDED_PROGRESS_MS } from '../../sessions/ended-progress.js'
import { markDead, registry, threadRegistry, ThreadRegistry } from '../../sessions/registry.js'
import type { Feed } from '../../shared/feed.js'
import { fakeAdapter } from './test-harness.js'
import { emojiOf } from '../../sessions/anchor-state.js'

const PLACE = '200000000000000001'
let sent: [string, string][] = []
let spy: { mockRestore(): void }
const session = (id: string, over: object = {}): any => {
  const info = { sessionId: id, tmuxName: id, topic: '', threadId: `${id}-t`, threadUrl: `https://x.test/${id}`, createdAt: 1, lastActive: 1, listening: false, engine: 'claude', sessionType: 'thread_owner', parentId: null, ...over }
  registry.set(id, info as any)
  return info
}
const feeds = (...fs: Partial<Feed>[]) => _setHydraConfigForTesting({ ...EMPTY_CONFIG, feeds: Object.fromEntries(fs.map((f, n) => [`f${n}`, { id: `f${n}`, place: { kind: 'channel', channel: PLACE }, scope: 'all', style: { kind: 'changes' }, ...f } as Feed])) })
const say = (info: any, holder: 'you' | 'me', items: object[] = []) => applyProgress(info, { in_flight: 'x', next: 'go', needs_you: [], holder, overview: { items } } as any)
const item = (over: object = {}) => ({ key: 'A-1', move: 'fix it', holder: 'me', ...over })

beforeEach(() => {
  process.stderr.write = (() => true) as any
  sent = []
  spy = spyOn(gateway, 'send').mockImplementation((async (c: string, t: string) => { sent.push([c, t]); return { id: 'm', channelId: c } }) as any)
  resetBus(); _resetFeedsForTesting(); bindFeeds()
})
afterEach(() => { spy.mockRestore(); _resetFeedsForTesting(); resetBus(); _setHydraConfigForTesting(undefined); for (const id of ['otter', 'kid', 'other']) registry.delete(id) })

test('no feed declared: nothing is posted', async () => {
  _setHydraConfigForTesting({ ...EMPTY_CONFIG })
  say(session('otter'), 'me')
  await _closeFeedWindowsForTesting()
  expect(sent).toEqual([])
})

test('changes inside the window are one message, one line an item, first to last', async () => {
  feeds({})
  const otter = session('otter')
  say(otter, 'me', [item({ label: 'investigating' })])
  await _closeFeedWindowsForTesting()
  sent = []
  say(otter, 'me', [item({ label: 'fixing' })])
  say(otter, 'me', [item({ label: 'testing', holder: 'you' })])
  await _closeFeedWindowsForTesting()
  expect(sent).toHaveLength(1)
  expect(sent[0]![0]).toBe(PLACE)
  expect(sent[0]![1].split('\n')).toHaveLength(1)
  expect(sent[0]![1]).toStartWith('- **A-1** · `investigating` → `testing` · On me → On you · ')
  expect(sent[0]![1]).toContain('[otter](<')
})

test('a change that went back inside the window posts nothing', async () => {
  feeds({})
  const otter = session('otter')
  say(otter, 'me', [item()])
  await _closeFeedWindowsForTesting()
  sent = []
  say(otter, 'you', [item({ holder: 'you' })])
  say(otter, 'me', [item()])
  await _closeFeedWindowsForTesting()
  expect(sent).toEqual([])
})

test('a label-only change says nothing when the operator\'s line leaves labels out', async () => {
  const f = { f: { id: 'f', place: { kind: 'channel', channel: PLACE }, scope: 'all', style: { kind: 'changes' } } as Feed }
  _setHydraConfigForTesting({ ...EMPTY_CONFIG, feeds: f, home: { discord: { line: ['key', 'name', 'holder', 'move', 'since', 'builder'] } } })
  const otter = session('otter')
  say(otter, 'me', [item({ label: 'investigating' })])
  await _closeFeedWindowsForTesting()
  sent = []
  say(otter, 'me', [item({ label: 'fixing' })])
  await _closeFeedWindowsForTesting()
  expect(sent).toEqual([])
})

test('a refused or kept progress opens no window', async () => {
  feeds({})
  const otter = session('otter')
  applyProgress(otter, null)
  applyProgress(otter, { in_flight: '', next: '', needs_you: [] } as any)
  await _closeFeedWindowsForTesting()
  expect(sent).toEqual([])
})

test('a specialist\'s feed takes its sessions and those under them, and no other', async () => {
  feeds({ scope: { specialist: 'ops' } })
  const otter = session('otter', { policy: { specialist: 'ops' } })
  const kid = session('kid', { parentId: 'otter' })
  const other = session('other')
  for (const s of [otter, kid, other]) say(s, 'me')
  await _closeFeedWindowsForTesting()
  expect(sent.map(([, t]) => /\[(\w+)\]/.exec(t)![1])).toEqual(['otter', 'kid'])
})

test('an under feed takes the sessions under the specialist, at any depth, and never its own', async () => {
  feeds({ scope: { under: 'ops' } })
  const otter = session('otter', { policy: { specialist: 'ops', restricted: false } })
  const kid = session('kid', { parentId: 'otter' })
  const grandkid = session('grandkid', { parentId: 'kid' })
  const other = session('other')
  try {
    for (const s of [otter, kid, grandkid, other]) say(s, 'me')
    await _closeFeedWindowsForTesting()
    expect(sent.map(([, t]) => /\[(\w+)\]/.exec(t)![1])).toEqual(['kid', 'grandkid'])
  } finally { registry.delete('grandkid') }
})

test('a place of another platform posts nowhere', async () => {
  feeds({ place: { kind: 'channel', channel: PLACE, platform: 'slack' } })
  say(session('otter'), 'me')
  await _closeFeedWindowsForTesting()
  expect(sent).toEqual([])
})

describe('place = "own": each session\'s lines in its own thread', () => {
  const OWN = '200000000000000011', KID = '200000000000000012'
  const own = { place: { kind: 'own' } } as const
  const told: string[] = []
  beforeEach(() => { told.length = 0; process.stderr.write = ((l: string) => { told.push(l); return true }) as any })
  afterEach(() => { registry.delete('guest'); registry.deleteThread(OWN) })

  test("posts in the session's own thread, the same lines with the session's own chip left out", async () => {
    feeds({}, own)
    const otter = session('otter', { threadId: OWN })
    say(otter, 'me', [item({ label: 'investigating' })])
    await _closeFeedWindowsForTesting()
    expect(sent.map(([c]) => c)).toEqual([PLACE, OWN])
    // The session's own turn is named by the session, in both; an item's line ends with the session's chip only in the channel.
    const [inChannel, inOwn] = sent.map(([, t]) => t.split('\n'))
    expect(inOwn![0]).toBe(inChannel![0]!)
    expect(inChannel![1]).toEndWith('[otter](<https://x.test/otter>)')
    expect(inOwn![1]).toBe('- **A-1** · `investigating` · new → On me · fix it')
    expect(inOwn).toHaveLength(2)
  })

  test('each covered session posts in its own thread, and one the scope leaves out posts nowhere', async () => {
    feeds({ ...own, scope: { specialist: 'ops' } })
    const otter = session('otter', { threadId: OWN, policy: { specialist: 'ops', restricted: false } })
    const kid = session('kid', { threadId: KID, parentId: 'otter' })
    const other = session('other', { threadId: '200000000000000013' })
    for (const s of [otter, kid, other]) say(s, 'me')
    await _closeFeedWindowsForTesting()
    expect(sent.map(([c]) => c)).toEqual([OWN, KID])
  })

  test('a session that ended inside its window posts in its thread while a successor holds it, and not once the thread has ended', async () => {
    feeds({}, own)
    say(session('otter', { threadId: OWN }), 'you')
    registry.delete('otter')
    session('kid', { threadId: OWN }); registry.setThread(OWN, 'kid')
    await _closeFeedWindowsForTesting()
    expect(sent.map(([c]) => c)).toEqual([PLACE, OWN])
    sent = []
    registry.deleteThread(OWN); registry.delete('kid')
    say(session('otter', { threadId: OWN }), 'me')
    registry.delete('otter')
    await _closeFeedWindowsForTesting()
    expect(sent.map(([c]) => c)).toEqual([PLACE])
  })

  test("a restricted specialist's thread gets no lines, and the log says why once", async () => {
    feeds(own)
    const otter = session('otter', { threadId: OWN, policy: { specialist: 'ops' } })
    for (const h of ['me', 'you'] as const) { say(otter, h); await _closeFeedWindowsForTesting() }
    expect(sent).toEqual([])
    expect(told.filter(l => l.includes('feeds.f0: otter is a restricted specialist'))).toHaveLength(1)
  })

  test('a session with no thread of its own posts nothing for the feed, and says why once', async () => {
    feeds(own)
    const guest = session('guest', { threadId: OWN, sessionType: 'thread_guest' })
    const main = session('other', { threadId: KID, sessionType: 'master_orchestrator' })
    for (let n = 0; n < 2; n++) { say(guest, n ? 'you' : 'me'); say(main, n ? 'you' : 'me'); await _closeFeedWindowsForTesting() }
    expect(sent).toEqual([])
    expect(told.filter(l => l.includes('feeds.f0: guest has no thread of its own'))).toHaveLength(1)
    expect(told.filter(l => l.includes('feeds.f0: other has no thread of its own'))).toHaveLength(1)
  })
})

describe('style = "handoffs": only steps that change hands, case → holder → steps', () => {
  const handoffs = { style: { kind: 'handoffs', numbers: 'circles', size: 'normal' } } as const
  const step = (key: string, holder: unknown, move: string) => item({ key, holder, move, move_url: `https://x.test/${key.replace('·', '-')}` })

  test('a hand-offs feed and a default feed on the same session each post their own text', async () => {
    feeds({}, handoffs)
    const otter = session('otter')
    say(otter, 'me', [step('INC-1', 'you', 'Start the dry runs'), step('INC-1·2', 'me', 'Start the sync')])
    await _closeFeedWindowsForTesting()
    sent = []
    say(otter, 'me', [step('INC-1', 'you', 'Start the dry runs'), step('INC-1·2', 'you', 'Start the sync')])
    await _closeFeedWindowsForTesting()
    expect(sent.map(([c]) => c)).toEqual([PLACE, PLACE])
    expect(sent[0]![1]).toStartWith('- **INC-1·2** · On me → On you')
    expect(sent[1]![1]).toBe([
      `- ${emojiOf(otter)} **INC-1**`,
      '  - 🫵 **You**',
      '    - ❶ [Start the dry runs](<https://x.test/INC-1>)',
      '    - ❷ [Start the sync](<https://x.test/INC-1-2>)',
    ].join('\n'))
  })

  test('a reworded step posts only in the default feed; a closed case is one line', async () => {
    feeds({}, handoffs)
    const otter = session('otter')
    say(otter, 'me', [step('INC-1', 'you', 'Start the dry runs')])
    await _closeFeedWindowsForTesting()
    sent = []
    say(otter, 'me', [step('INC-1', 'you', 'Start both dry runs')])
    await _closeFeedWindowsForTesting()
    expect(sent).toHaveLength(1)
    sent = []
    say(otter, 'me', [])
    await _closeFeedWindowsForTesting()
    expect(sent[1]![1]).toBe(`- ${emojiOf(otter)} **INC-1** › ✅ done`)
  })

  test('size = "small" posts the same case as the gateway\'s small drawing', async () => {
    feeds({ style: { kind: 'handoffs', numbers: 'circles', size: 'small' } })
    const otter = session('otter')
    applyProgress(otter, { in_flight: 'x', next: 'go', needs_you: [], holder: 'me', overview: { items: [step('INC-1', 'you', 'Run the task')] } } as any, { askUrl: 'https://x.test/reply' })
    await _closeFeedWindowsForTesting()
    expect(sent[0]![1]).toBe(`-# ${emojiOf(otter)} **INC-1**\n-# ⠀⠀🫵 **You** ›\n-# ⠀⠀⠀⠀◦ ❶ [Run the task](<https://x.test/reply>) ➢ [x.test ↗](<https://x.test/INC-1>)`)
  })

  test('a step asked of the operator in a reply links to that reply, and its move_url follows as a second link', async () => {
    feeds(handoffs)
    const otter = session('otter')
    applyProgress(otter, { in_flight: 'x', next: 'go', needs_you: [], holder: 'me', overview: { items: [step('INC-1', 'you', 'Run the task')] } } as any, { askUrl: 'https://x.test/reply' })
    await _closeFeedWindowsForTesting()
    expect(sent[0]![1]).toBe(`- ${emojiOf(otter)} **INC-1**\n  - 🫵 **You** › [Run the task](<https://x.test/reply>) · [x.test ↗](<https://x.test/INC-1>)`)
  })

  test('with place = "own", in the session\'s own thread; a holder hydra runs is a session, any other is outside', async () => {
    const OWN = '200000000000000021'
    feeds({ ...handoffs, place: { kind: 'own' } })
    const otter = session('otter', { threadId: OWN })
    session('kid')
    try {
      say(otter, 'me', [step('A-1', { external: 'kid' }, 'Fix it'), step('A-1·2', { external: 'the bank' }, 'Release the hold'), step('A-1·3', 'me', 'Check it')])
      await _closeFeedWindowsForTesting()
      expect(sent).toEqual([[OWN, [
        `- ${emojiOf(otter)} **A-1**`,
        '  - 🤖 **kid** › [Fix it](<https://x.test/A-1>)',
        '  - 🤖 **otter** › [Check it](<https://x.test/A-1-3>)',
        '  - 🌐 **the bank** › [Release the hold](<https://x.test/A-1-2>)',
      ].join('\n')]])
    } finally { registry.deleteThread(OWN) }
  })
})

test('a session that ended inside its window still has its last change posted', async () => {
  feeds({})
  say(session('otter'), 'you')
  registry.delete('otter')
  await _closeFeedWindowsForTesting()
  expect(sent).toHaveLength(1)
})

describe('the next session in a thread is compared with the last one', () => {
  const T = 'feeds-thread'
  let n = 0, ids: string[] = [], first: any
  /** A session in the thread, with its history entry, as a spawn leaves it. */
  const start = (threadId = T, over: object = {}) => {
    const id = `feeds-s${++n}`   // its own: killSession refuses a second kill of an id for a few seconds
    ids.push(id)
    const info = session(id, { threadId, adapter: fakeAdapter({ stop: async () => {} } as any), ...over })
    if (info.sessionType !== 'thread_guest') registry.setThread(threadId, id)   // what an item's change finds its session by
    if (info.sessionType !== 'thread_guest') threadRegistry.recordSpawn(threadId, { topic: 't', respawnCount: 0, sessionId: id, tmuxName: id, originType: 'spawn', engine: 'claude', label: undefined })
    return info
  }
  const end = (info: any, ended: 'handed off' | 'killed' = 'handed off') => killSession(info, ended, { skipWorktreeDestroy: true, ended })
  /** Reports without the overview field: nothing is said of the items. */
  const turnOnly = (info: any, over: object = {}) => applyProgress(info, { in_flight: 'x', next: 'go', needs_you: [], holder: 'me', ...over } as any)
  const posted = async () => { sent = []; await _closeFeedWindowsForTesting(); return sent.flatMap(([, t]) => t.split('\n')).filter(l => l.startsWith('- ')) }
  const two = [item(), item({ key: 'B-2' })]

  beforeEach(async () => { feeds({}); first = start(); say(first, 'me', two); await posted() })
  afterEach(() => { setSystemTime(); threadRegistry.delete(T); threadRegistry.delete('feeds-other'); registry.deleteThread(T); registry.deleteThread('feeds-other'); for (const id of ids.splice(0)) registry.delete(id) })

  test('a handoff that keeps the same items posts nothing, and one that moves an item posts that line', async () => {
    await end(first)
    const kid = start()
    say(kid, 'me', two)
    expect(await posted()).toEqual([])
    await end(kid)
    say(start(), 'me', [item({ holder: 'you' }), two[1]!])
    const lines = await posted()
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('On me → On you')
  })

  test('a respawn after a crash is compared too, across a daemon restart', async () => {
    markDead(first, 'died from crash')
    const disk = new ThreadRegistry()
    disk.boot({ values: () => [][Symbol.iterator]() } as any)
    threadRegistry.threads.set(T, disk.get(T)!)
    say(start(), 'me', two)
    expect(await posted()).toEqual([])
  })

  test('an item the successor dropped is removed, one it added is new', async () => {
    await end(first)
    say(start(), 'me', [item(), item({ key: 'C-3' })])
    const lines = await posted()
    expect(lines).toHaveLength(2)
    expect(lines[0]).toMatch(/C-3.*new → On me/)
    expect(lines[1]).toMatch(/B-2.*On me → removed/)
  })

  test('a successor that has not said its items yet removes none, in one window or two, and a session between them that said nothing loses none', async () => {
    await end(first)
    const kid = start()
    turnOnly(kid)
    expect(await posted()).toEqual([])
    say(kid, 'me', two)
    expect(await posted()).toEqual([])
    await end(kid)
    const other = start()
    turnOnly(other)
    await end(other)
    await end(start())
    const last = start()
    turnOnly(last)
    say(last, 'me', two)
    expect(await posted()).toEqual([])
  })

  test('a successor that clears its overview says the items are removed', async () => {
    await end(first)
    turnOnly(start(), { overview: null })
    expect((await posted()).filter(l => l.includes('→ removed'))).toHaveLength(2)
  })

  // Guards: an open item posted as new, or a stale one of its key as removed, because the thread's last session also left items in its `progress`.
  test('an item open before the successor first speaks of its overview is not new, with its window open already or not', async () => {
    for (const open of [false, true]) {
      await end(first)
      const kid = start()
      applySessionItems(kid, null, [{ key: 'T-9', on: 'me', text: 'thread item' }, { key: 'B-2', on: 'you', ask: 'do' }]); await posted()
      if (open) turnOnly(kid)
      say(kid, 'me', two)
      expect(await posted()).toEqual([])
      applySessionItems(kid, null, [{ key: 'T-9', on: 'done' }, { key: 'B-2', on: 'done' }]); await posted()
      first = kid
    }
  })

  // Guards: an item told as done once told again as removed, from what the thread's last session left.
  test('an item the successor ended before it first speaks of its overview is not told again', async () => {
    await end(first)
    const kid = start()
    applySessionItems(kid, null, [{ key: 'A-1', on: 'me' }]); await posted()
    applySessionItems(kid, null, [{ key: 'A-1', on: 'done' }])
    expect(await posted()).toEqual([expect.stringMatching(/A-1.*→ removed/)])
    say(kid, 'me', [two[1]!])
    expect(await posted()).toEqual([])
  })

  test('the saved items are used once: cleared and sent again, they are new', async () => {
    await end(first)
    const kid = start()
    say(kid, 'me', two); await posted()
    turnOnly(kid, { overview: null }); await posted()
    say(kid, 'me', two)
    expect((await posted()).filter(l => l.includes('new →'))).toHaveLength(2)
  })

  test('a fresh session in a new thread says its items are new, and so does one a week later', async () => {
    await end(first)
    say(start('feeds-other'), 'me', two)
    expect((await posted()).filter(l => l.includes('new →'))).toHaveLength(2)
    setSystemTime(Date.now() + ENDED_PROGRESS_MS)
    say(start(), 'me', two)
    expect((await posted()).filter(l => l.includes('new →'))).toHaveLength(2)
  })

  test('a guest in the thread neither reads what was left there nor uses it up', async () => {
    await end(first)
    say(start(T, { sessionType: 'thread_guest' }), 'me', two)
    expect((await posted()).filter(l => l.includes('new →'))).toHaveLength(2)
    say(start(), 'me', two)
    expect(await posted()).toEqual([])
  })

  test('what was left is gone after a week, on the next end anywhere, and with its thread', async () => {
    await end(first)
    expect(threadRegistry.get(T)!.endedProgress).toBeDefined()
    setSystemTime(Date.now() + ENDED_PROGRESS_MS)
    await end(start('feeds-other'))
    expect(threadRegistry.get(T)!.endedProgress).toBeUndefined()
  })
})
