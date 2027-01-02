// The `hold` tool, through the gate and dispatch a bridge call takes: set, list and lift on the caller's own thread, the lift that
// reaches threads below it, the same words never replacing a hold, and who has the tool.
import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from 'bun:test'
import { existsSync, readFileSync, rmSync } from 'fs'
import { join } from 'path'
import { STATE_DIR } from '../../infra/config.js'
import { on } from '../../infra/event-bus.js'
import { _resetProgressLogForTesting } from '../../infra/progress-log.js'
import { _unbindProgressLogForTesting, bindProgressLog } from '../../app/progress-log.js'
import { parseProgressEntry, progressLogDir } from '../../shared/progress-log.js'
import { executeTool } from '../../app/bridge-dispatch.js'
import { bindDashboard } from '../../app/dashboard.js'
import { registry, threadRegistry, type SessionInfo } from '../../sessions/registry.js'
import { registerProtocol } from '../../sessions/protocol-registry.js'
import { applyProgress } from '../../app/progress.js'
import { getToolsForSession, isToolAllowed, refusalText } from '../../sessions/tool-surface.js'
import { HOLD_TOOL, type Hold, type HoldEvent } from '../../shared/holds.js'

const NOW = Date.UTC(2026, 11, 25, 19, 0, 0)
const SET = { dont: "don't deploy the certs", until: 'the bank grants the role', by: 'bank', key: 'CASE-3' }
const restrictedPolicy = { specialist: 'ops', restricted: true, id: 'x' }
const confinedPolicy = { specialist: 'ops', restricted: false, canOnlyWriteTo: { workdir: '/w', denyCommands: [], cannotRead: [], servers: [] }, id: 'x' }

let events: HoldEvent[] = []
let offs: (() => void)[] = []

function session(id: string, over: Partial<SessionInfo> = {}): SessionInfo {
  const threadId = over.threadId ?? `th-${id}`
  if (!threadRegistry.get(threadId)) threadRegistry.threads.set(threadId, {
    threadId, topic: 'work', respawnCount: 0, createdAt: NOW, lastActive: NOW, totalMessages: 0,
    sessionHistory: [{ sessionId: id, tmuxName: id, startedAt: NOW, originType: 'spawn', messageCount: 0, engine: 'claude', ...(over.parentId ? { parentId: over.parentId } : {}) }],
  } as any)
  const s = { sessionId: id, tmuxName: id, threadId, topic: 'work', createdAt: NOW, lastActive: NOW, listening: false, engine: 'claude', sessionType: 'thread_owner',
    adapter: { isConnected: () => true, liveness: () => 'alive' }, ...over } as any as SessionInfo
  registry.set(id, s)
  if (s.sessionType === 'thread_owner') registry.setThread(threadId, id)
  return s
}
const end = (s: SessionInfo) => { threadRegistry.get(s.threadId)!.sessionHistory[0]!.endedAt = NOW + 1; registry.delete(s.sessionId); registry.deleteThread(s.threadId) }
const holdsOf = (s: SessionInfo): readonly Hold[] => threadRegistry.get(s.threadId)?.holds ?? []
async function hold(caller: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
  const r = await executeTool(HOLD_TOOL, args, caller)
  return { text: r.content[0].text, isError: !!r.isError }
}
function clear(): void {
  for (const id of [...registry.sessions.keys()]) registry.delete(id)
  for (const id of [...registry.threadToSession.keys()]) registry.deleteThread(id)
  for (const id of [...threadRegistry.threads.keys()]) threadRegistry.threads.delete(id)
}

beforeEach(() => { clear(); events = []; offs = [on('session:holds-changed', e => { events.push(...e.events) }, 'test')] })
afterEach(() => { for (const off of offs) off(); clear() })

describe('on the caller\'s own thread', () => {
  test('sets, lists and lifts, saying each change once', async () => {
    const s = session('a')
    expect(await hold('a', {})).toEqual({ text: 'No active holds on this thread.', isError: false })
    const set = await hold('a', SET)
    const [h] = holdsOf(s)
    expect(h).toMatchObject({ dont: SET.dont, until: SET.until, by: { external: 'bank' }, key: 'CASE-3', setBy: 'a' })
    expect(set).toEqual({ text: `Hold ${h!.id} set.`, isError: false })
    expect((await hold('a', {})).text).toContain(`${h!.id} [CASE-3]: ${SET.dont} — until ${SET.until} (lifted by: bank)`)
    expect(events).toEqual([{ action: 'set', id: h!.id, dont: SET.dont, until: SET.until, by: { external: 'bank' }, key: 'CASE-3' }])

    expect((await hold('a', { lift: h!.id, reason: 'role granted' })).text).toBe(`Hold ${h!.id} lifted.`)
    expect(threadRegistry.get(s.threadId)).not.toHaveProperty('holds')
    expect(events).toHaveLength(2)
    expect(events[1]).toMatchObject({ action: 'lift', id: h!.id, reason: 'role granted' })
    expect(events[1]).not.toHaveProperty('of_thread')
  })

  test('an exact repeat changes nothing, even at the limit', async () => {
    const s = session('a')
    await hold('a', SET)
    for (let i = 1; i < 12; i++) await hold('a', { ...SET, dont: `hold ${i}` })
    const before = structuredClone(holdsOf(s))
    events = []
    expect(await hold('a', { ...SET, dont: "DON'T  deploy the certs", key: 'case-3' })).toEqual({ text: `Hold ${before[0]!.id} already active.`, isError: false })
    expect(holdsOf(s)).toEqual(before)
    expect(events).toEqual([])
  })

  test.each([['until', { until: 'the audit ends' }], ['by', { by: 'you' }], ['key', { key: 'CASE-9' }], ['no key', { key: undefined }]])(
    'the same dont with a different %s replaces nothing: both stand, and the result names the older one', async (_what, change) => {
      const s = session('a')
      await hold('a', SET)
      const first = structuredClone(holdsOf(s)[0]!)
      const r = await hold('a', { ...SET, ...change })
      expect(holdsOf(s)).toHaveLength(2)
      expect(holdsOf(s)[0]).toEqual(first)
      const second = holdsOf(s)[1]!
      expect(second.id).not.toBe(first.id)
      expect(r.text).toStartWith(`Hold ${second.id} set. Nothing was replaced`)
      expect(r.text).toContain(first.id)
      expect(r.text).toContain(`Existing holds with the same dont:\n- ${first.id}`)
      expect(r.text).toContain(first.until)
      expect(events.map(e => e.id)).toEqual([first.id, second.id])
    })

  test('the 13th is refused, listing the active ones', async () => {
    const s = session('a')
    for (let i = 0; i < 12; i++) await hold('a', { ...SET, dont: `hold ${i}` })
    events = []
    const r = await hold('a', { ...SET, dont: 'one more' })
    expect(r.isError).toBe(true)
    expect(r.text).toContain('max 12')
    for (const h of holdsOf(s)) expect(r.text).toContain(h.id)
    expect(holdsOf(s)).toHaveLength(12)
    expect(events).toEqual([])
  })

  test('a malformed call and an unknown id change nothing and say so', async () => {
    const s = session('a')
    await hold('a', SET)
    const before = structuredClone(holdsOf(s))
    events = []
    const mixed = await hold('a', { ...SET, lift: before[0]!.id, reason: 'x' })
    expect(mixed).toMatchObject({ isError: true }); expect(mixed.text).toContain('nothing was changed')
    const unknown = await hold('a', { lift: 'h-nope', reason: 'done' })
    expect(unknown).toMatchObject({ isError: true }); expect(unknown.text).toContain('h-nope'); expect(unknown.text).toContain(before[0]!.id)
    expect(holdsOf(s)).toEqual(before)
    expect(events).toEqual([])
  })

  // Guards: a dropped field turned a mistyped lift into a list, and lost the case a hold was for, with no word to the caller.
  test.each([['id', { id: 'h-1' }], ['id', { id: null }], ['item', { ...SET, item: 'C-9' }], ['item', { ...SET, item: null }]])('an unknown field (%s) is refused by name, and nothing is set', async (field, args) => {
    const s = session('a')
    const r = await hold('a', args)
    expect(r.isError).toBe(true)
    expect(r.text).toBe(`hold failed: unknown argument "${field}" for hold; expected: dont, until, by, key, lift, reason`)
    expect(holdsOf(s)).toEqual([])
  })

  test('a field of the wrong type is refused', async () => {
    session('a')
    expect((await hold('a', { ...SET, by: { external: 'bank' } })).text).toBe('hold failed: invalid argument "by": expected string')
  })

  describe('add_holds where the tool set two holds with the same words', () => {
    const until = (u: string) => ({ dont: SET.dont, until: u, by: { external: 'bank' }, key: SET.key })
    async function two() {
      const s = session('a')
      await hold('a', { ...SET, until: 'A' }); await hold('a', { ...SET, until: 'B' })
      const before = structuredClone(holdsOf(s))
      expect(before).toHaveLength(2)
      events = []
      const add = (progress: Record<string, unknown>) => JSON.stringify(applyProgress(s, { in_flight: 'i', next: 'n', needs_you: [], holder: 'me', ...progress } as never))
      return { s, before, add }
    }

    // Guards: the repeat of B matched A first and overwrote it, so A was gone without a lift.
    test('an exact repeat of the second leaves both as they were', async () => {
      const { s, before, add } = await two()
      expect(add({ add_holds: [until('B')] })).toContain(`hold ${before[1]!.id} already active`)
      expect(holdsOf(s)).toEqual(before)
      expect(events).toEqual([])
    })

    test('a third version is refused naming both, and the rest of the batch does not run', async () => {
      const { s, before, add } = await two()
      const said = add({ add_holds: [{ ...until('x'), dont: 'something else' }, until('C')] })
      expect(said).toContain('holds were NOT set: multiple active holds match')
      for (const h of before) expect(said).toContain(h.id)
      expect(holdsOf(s)).toEqual(before)
      expect(events).toEqual([])
    })

    test('lifting one in the same batch leaves one match, which is updated', async () => {
      const { s, before, add } = await two()
      add({ lift_holds: [{ id: before[0]!.id, reason: 'done' }], add_holds: [until('C')] })
      expect(holdsOf(s).map(h => [h.id, h.until])).toEqual([[before[1]!.id, 'C']])
    })
  })

  // Guards: a thread past the limit (it took over another's holds) could not repeat or update the holds it has.
  test('past the limit, add_holds still updates a hold and refuses a new one', () => {
    const s = session('a')
    threadRegistry.get(s.threadId)!.holds = Array.from({ length: 13 }, (_, i) => ({ id: `h-${i}`, dont: `hold ${i}`, until: 'A', by: 'me', setAt: NOW, setBy: 'a' }))
    const add = (dont: string) => JSON.stringify(applyProgress(s, { in_flight: 'i', next: 'n', needs_you: [], holder: 'me', add_holds: [{ dont, until: 'B', by: 'me' }] } as never))
    expect(add('hold 3')).toContain('hold h-3 updated')
    expect(add('new')).toContain('max 12')
    expect(holdsOf(s).map(h => h.until)).toEqual(Array.from({ length: 13 }, (_, i) => i === 3 ? 'B' : 'A'))
  })

  test('the progress log has the set and the lift, and no line for a list or an exact repeat', async () => {
    const dir = progressLogDir(STATE_DIR)
    const s = session('a')
    setSystemTime(NOW); rmSync(dir, { recursive: true, force: true }); _resetProgressLogForTesting(); _unbindProgressLogForTesting(); bindProgressLog()
    try {
      await hold('a', SET); await hold('a', SET); await hold('a', {})
      await hold('a', { lift: holdsOf(s)[0]!.id, reason: 'role granted' })
      const file = join(dir, '2026-12-25.jsonl')
      const lines = existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map(l => parseProgressEntry(l)) : []
      expect(lines.map(l => [l?.session, l?.hold?.action])).toEqual([['a', 'set'], ['a', 'lift']])
    } finally { _unbindProgressLogForTesting(); rmSync(dir, { recursive: true, force: true }); setSystemTime() }
  })

  test('a set and a lift are saved, so a restart keeps them', async () => {
    const s = session('a')
    const saved: number[] = []
    const spy = spyOn(threadRegistry, 'persist').mockImplementation(() => { saved.push(holdsOf(s).length) })
    try { await hold('a', SET); await hold('a', { lift: holdsOf(s)[0]!.id, reason: 'done' }) } finally { spy.mockRestore() }
    expect(saved).toEqual([1, 0])
  })

  test('a change redraws the board', async () => {
    session('a'); offs.push(bindDashboard())
    const drawn: unknown[] = []
    const spy = spyOn(globalThis, 'setTimeout').mockImplementation(((_: unknown, ms?: number) => { drawn.push(ms); return 0 }) as never)
    try { await hold('a', SET) } finally { spy.mockRestore() }
    expect(drawn).toHaveLength(1)
  })
})

describe('a hold on another thread', () => {
  test.each(['live', 'ended'])('a session above a %s child lifts its hold, and the event names the child', async state => {
    session('lead'); const child = session('child', { parentId: 'lead' })
    await hold('child', SET)
    const id = holdsOf(child)[0]!.id
    if (state === 'ended') end(child)
    expect((await hold('lead', { lift: id, reason: 'done' })).text).toBe(`Hold ${id} lifted. It was on child's thread.`)
    expect(holdsOf(child)).toEqual([])
    expect(events.at(-1)).toMatchObject({ action: 'lift', id, of_session: 'child', of_thread: child.threadId })
  })

  test('a session not above it, and a restricted one that is, are refused as if the hold did not exist', async () => {
    session('other'); session('boxed', { policy: restrictedPolicy } as any)
    const child = session('child', { parentId: 'boxed' })
    await hold('child', SET)
    const id = holdsOf(child)[0]!.id
    for (const caller of ['other', 'boxed']) {
      const real = await hold(caller, { lift: id, reason: 'done' })
      const fake = await hold(caller, { lift: 'h-fake99', reason: 'done' })
      expect(real.isError).toBe(true)
      expect(real.text.replace(id, 'ID')).toBe(fake.text.replace('h-fake99', 'ID'))
    }
    expect(holdsOf(child)).toHaveLength(1)
  })
})

describe('who has it', () => {
  test.each([['a thread owner', {}], ['a restricted session', { policy: restrictedPolicy }], ['a write-confined session', { policy: confinedPolicy }]])('%s sets a hold with no chat_id', async (_who, over) => {
    const s = session('a', over as any)
    expect(getToolsForSession('a').map(t => t.name as string)).toContain(HOLD_TOOL)
    expect((await hold('a', SET)).isError).toBe(false)
    expect(holdsOf(s)).toHaveLength(1)
  })

  // Guards: a helper offered a tool that dispatch then refuses on every call.
  test('a protocol\'s private helper, a thread owner by kind, is neither offered it nor allowed it, and cannot set one through progress', () => {
    session('helper'); session('a')
    let helper: string | undefined = 'helper'
    registerProtocol('hold-test', { isParticipant: () => false, isThreadOccupied: () => false, childRequiresPrivate: (id: string) => id === helper } as never)
    const has = (id: string) => [getToolsForSession(id).some(t => t.name === HOLD_TOOL), isToolAllowed(id, HOLD_TOOL)]
    const add = (id: string) => applyProgress(registry.get(id)!, { in_flight: 'i', next: 'n', needs_you: [], holder: 'me', add_holds: [{ dont: 'x', until: 'y', by: 'me' }] } as never)
    try {
      expect([has('helper'), has('a')]).toEqual([[false, false], [true, true]])
      expect(JSON.stringify(add('helper'))).toContain('private helper'); add('a')
      expect([holdsOf(registry.get('helper')!).length, holdsOf(registry.get('a')!).length]).toEqual([0, 1])
    } finally { helper = undefined }
  })

  // Guards: the gate let write confinement widen a guest to a tool its list never offers.
  test('a write-confined guest is refused it, and keeps what guests have', () => {
    session('guest', { sessionType: 'thread_guest', policy: confinedPolicy } as any)
    expect(getToolsForSession('guest').map(t => t.name as string)).not.toContain(HOLD_TOOL)
    expect([isToolAllowed('guest', HOLD_TOOL), isToolAllowed('guest', 'reply')]).toEqual([false, true])
    const has = refusalText('guest', HOLD_TOOL).split('It has ')[1]!
    expect(has).toContain('reply'); expect(has).not.toContain(HOLD_TOOL)
  })

  test('main, an orchestrator and a guest do not: not offered, and refused', async () => {
    const host = session('host'); await hold('host', SET)
    session('guest', { threadId: host.threadId, sessionType: 'thread_guest' }); session('orch', { sessionType: 'master_orchestrator' })
    for (const id of ['main', 'orch', 'guest']) {
      expect(getToolsForSession(id).map(t => t.name as string)).not.toContain(HOLD_TOOL)
      expect(isToolAllowed(id, HOLD_TOOL)).toBe(false)
      expect((await hold(id, { lift: holdsOf(host)[0]!.id, reason: 'x' })).isError).toBe(true)
    }
    expect(holdsOf(host)).toHaveLength(1)
  })
})
