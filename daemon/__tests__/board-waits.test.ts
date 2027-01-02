// Board waits & Not started: wait_until, meanwhile, woken_at (delivery chokepoint), not_started,
// builder following, hydra list --json, and Discord (normal + small) + Slack renderers.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, setSystemTime, spyOn, test } from 'bun:test'
import type { APIEmbed } from 'discord.js'
import { parseProgress, recordProgress, storedParts } from '../../app/progress.js'
import { handleCLIRequest } from '../../app/cli-handler.js'
import { discord } from '../../shared/gateways/discord.js'
import { bindDashboard, __test as dashboardTest } from '../../app/dashboard.js'
import { effectiveTurnOf, itemsListed, lenderOf, lendersOf, liveNamesOf, overviewOf, turnOf } from '../../app/turn.js'
import { notePendingReply, clearPendingReply } from '../../app/reply-guard.js'
import { discordHomePages, onYouFits as discordFits } from '../../gateways/discord-home.js'
import { slackHomeBlocks, onYouFits as slackFits } from '../../gateways/slack-home.js'
import { on } from '../../infra/event-bus.js'
import { markUserMessaged } from '../../infra/home-status.js'
import { registry, type SessionInfo, type SessionProgress } from '../../sessions/registry.js'
import { countDelivery } from '../../sessions/message-tally.js'
import { deliverToAdapter, setDeliveryGate } from '../../sessions/bridge-transport.js'
import { heldOf, itemMark, itemsFollowing } from '../../shared/home-board.js'
import { waitClock, waitStatusText } from '../../shared/wait-text.js'
import { DEFAULT_LAYOUT, NEEDS_LAYOUT, SESSIONS_LAYOUT } from '../../shared/home-layout.js'
import { feedChanges, feedHandoffs } from '../../shared/feed.js'
import { fakeAdapter } from './test-harness.js'

const BASE = { in_flight: 'monitoring', next: 'check sweep', needs_you: [] as string[], holder: 'me' as const }
const set = (r: ReturnType<typeof parseProgress>) => {
  if (r.kind !== 'set') throw new Error(`expected set, got ${JSON.stringify(r)}`)
  return r
}

// Dec 24 2026 4:50 PM PT = 2026-12-25T00:50:00Z
const NOW = Date.parse('2026-12-25T00:50:00Z')
const TODAY_523PM = Date.parse('2026-12-25T01:23:00Z')    // Dec 24 2026 5:23 PM PT (same day)
const TODAY_446PM = Date.parse('2026-12-25T00:46:00Z')    // Dec 24 2026 4:46 PM PT (same day)
const FRI_945AM = Date.parse('2026-12-25T17:45:00Z')      // Dec 25 2026 9:45 AM PT (Friday, next day)
const PAST_400PM = Date.parse('2026-12-25T00:00:00Z')     // Dec 24 2026 4:00 PM PT (passed)

describe('parseProgress: wait_until, meanwhile, woken_at, clearing', () => {
  test('parses valid ISO 8601 wait_until and meanwhile (≤200 chars, single line) on turn progress', () => {
    const r = set(parseProgress({
      ...BASE,
      wait_until: '2026-12-25T01:23:00Z',
      meanwhile: 'following\nthe held\r\nwire  ' + 'x'.repeat(220),
    }, NOW))
    expect(r.progress.waitUntil).toBe(TODAY_523PM)
    expect(r.progress.meanwhile).toHaveLength(200)
    expect(r.progress.meanwhile).toStartWith('following the held wire')
    expect(r.progress.meanwhile).not.toContain('\n')
    expect(r.note).toBeUndefined()
  })

  test('supports timezone offsets in wait_until and drops invalid or date-only wait_until with a clear note', () => {
    const offset = set(parseProgress({ ...BASE, wait_until: '2026-12-24T17:23:00-08:00', meanwhile: 'idle' }, NOW))
    expect(offset.progress.waitUntil).toBe(TODAY_523PM)
    expect(offset.note).toBeUndefined()

    for (const bad of ['tomorrow', '5', 'not-a-date', 12345, '2026-13-99T00:00:00Z', '2026-12-25', 'Wed, 23 Dec 2026 10:00:00 GMT']) {
      const r = set(parseProgress({ ...BASE, wait_until: bad }, NOW))
      expect(r.progress.waitUntil, String(bad)).toBeUndefined()
      expect(r.note, String(bad)).toContain('wait_until dropped: must be an ISO 8601 timestamp with time')
    }
  })

  test('woken_at is not an input field: ignored if sent on progress', () => {
    const r = set(parseProgress({ ...BASE, wait_until: '2026-12-25T01:23:00Z', woken_at: '2026-12-25T00:46:00Z' } as any, NOW))
    expect(r.progress.wokenAt).toBeUndefined()
  })

  test('clearing: omitting wait_until or meanwhile in a new progress object drops them; progress: null keeps everything', () => {
    const first = set(parseProgress({
      ...BASE,
      wait_until: '2026-12-25T17:45:00Z',
      meanwhile: 'idle, nothing else to do',
    }, NOW)).progress
    first.wokenAt = TODAY_446PM

    // progress: null keeps everything (waitUntil, meanwhile, wokenAt)
    const info = { progress: first } as unknown as SessionInfo
    expect(recordProgress(info, null).changed).toBe(false)
    expect(info.progress).toBe(first)
    expect(info.progress?.waitUntil).toBe(FRI_945AM)
    expect(info.progress?.meanwhile).toBe('idle, nothing else to do')
    expect(info.progress?.wokenAt).toBe(TODAY_446PM)

    // Updating meanwhile while keeping the same wait_until preserves wokenAt
    const updated = set(parseProgress({
      ...BASE,
      wait_until: '2026-12-25T17:45:00Z',
      meanwhile: 'following the held wire',
    }, NOW + 1000, first)).progress
    expect(updated.waitUntil).toBe(FRI_945AM)
    expect(updated.meanwhile).toBe('following the held wire')
    expect(updated.wokenAt).toBe(TODAY_446PM)

    // Setting a different wait_until starts a new wait (clears wokenAt)
    const moved = set(parseProgress({
      ...BASE,
      wait_until: '2026-12-26T17:45:00Z',
    }, NOW + 2000, updated)).progress
    expect(moved.waitUntil).toBe(Date.parse('2026-12-26T17:45:00Z'))
    expect(moved.meanwhile).toBeUndefined()
    expect(moved.wokenAt).toBeUndefined()

    // New progress omitting both drops waitUntil, meanwhile and wokenAt
    const cleared = set(parseProgress(BASE, NOW + 3000, updated)).progress
    expect('waitUntil' in cleared).toBe(false)
    expect('meanwhile' in cleared).toBe(false)
    expect('wokenAt' in cleared).toBe(false)
  })

  test('storedParts includes wait_until and meanwhile when present', () => {
    const p = set(parseProgress({ ...BASE, wait_until: '2026-12-25T01:23:00Z', meanwhile: 'idle' }, NOW)).progress
    expect(storedParts(p)).toBe('in_flight, next, needs_you, holder, wait_until, meanwhile')
  })
})

describe('parseOverview: wait_until, meanwhile, not_started', () => {
  test('parses wait_until and meanwhile on overview items; drops bad or date-only wait_until with note while keeping Date.parse for since', () => {
    const rfc = 'Wed, 23 Dec 2026 10:00:00 GMT'
    const r = set(parseProgress({
      ...BASE,
      overview: {
        items: [
          { key: 'CASE-1', move: 'check sweep', holder: 'me', since: rfc, wait_until: '2026-12-25T01:23:00Z', meanwhile: 'idle\nnothing else' },
          { key: 'CASE-2', move: 'check job', holder: 'me', wait_until: 'soon', meanwhile: 'm'.repeat(250) },
          { key: 'CASE-3', move: 'date only', holder: 'me', wait_until: '2026-12-25' },
        ],
      },
    } as any, NOW))
    const items = r.progress.overview!.items
    expect(items[0]).toMatchObject({ key: 'CASE-1', since: Date.parse(rfc), waitUntil: TODAY_523PM, meanwhile: 'idle nothing else' })
    expect(items[1]).toMatchObject({ key: 'CASE-2', meanwhile: 'm'.repeat(200) })
    expect('waitUntil' in items[1]!).toBe(false)
    expect('waitUntil' in items[2]!).toBe(false)
    expect(r.note).toContain('overview dropped 2 times that are not ISO 8601')
  })

  test('not_started: true is accepted without holder or builder and keeps seen time on resend', () => {
    const first = set(parseProgress({
      ...BASE,
      overview: {
        items: [{ key: 'EX-1', name: 'New ticket', move: 'Starts when a builder slot frees', not_started: true }],
      },
    } as any, 100))
    expect(first.refused).toBeUndefined()
    expect(first.progress.overview!.items).toEqual([
      { key: 'EX-1', name: 'New ticket', move: 'Starts when a builder slot frees', notStarted: true, seen: 100 },
    ])
    const again = set(parseProgress({
      ...BASE,
      overview: {
        items: [{ key: 'ex-1', name: 'New ticket', move: 'Still queued', not_started: true }],
      },
    } as any, 500, first.progress))
    expect(again.progress.overview!.items[0]!.seen).toBe(100)
  })

  test('not_started: true refuses if holder, builder, or both are also set, or if not_started is not a boolean', () => {
    const prior = set(parseProgress({ ...BASE, overview: { items: [{ key: 'KEEP', move: 'm', holder: 'me' }] } } as any, 1)).progress
    for (const [label, item, match] of [
      ['holder set', { key: 'EX-1', move: 'queued', not_started: true, holder: 'me' }, /item EX-1: not_started cannot be set with holder/],
      ['builder set', { key: 'EX-1', move: 'queued', not_started: true, builder: 'spark' }, /item EX-1: not_started cannot be set with builder/],
      ['both set', { key: 'EX-1', move: 'queued', not_started: true, holder: 'me', builder: 'spark' }, /item EX-1: not_started cannot be set with holder and builder/],
      ['non-boolean', { key: 'EX-1', move: 'queued', not_started: 'yes' }, /item EX-1: not_started must be a boolean/],
      ['false without holder/builder', { key: 'EX-1', move: 'queued', not_started: false }, /each overview item needs/],
    ] as const) {
      const r = set(parseProgress({ ...BASE, overview: { items: [item] } } as any, NOW, prior))
      expect(r.refused, label).toMatch(match)
      expect(r.progress.overview, label).toEqual(prior.overview)
    }
  })

  test('feedChanges and feedHandoffs handle not_started items cleanly without crashing', () => {
    const ns = { key: 'EX-1', name: 'New ticket', move: 'Starts when a builder slot frees', notStarted: true as const, seen: 1 }
    const changes = feedChanges({ name: 'pm', url: 'https://chat.test/pm' }, undefined, { next: 'n', overview: { items: [ns] } })
    expect(changes.find(c => c.key === 'EX-1')?.holder).toEqual({ from: 'new', to: 'not_started' })
    expect(feedHandoffs('pm', undefined, { next: 'n', overview: { items: [ns] } }, () => false)).toEqual([])
  })
})

describe('woken_at delivery chokepoint', () => {
  const mk = (id: string, name: string, over: Partial<SessionInfo> = {}): SessionInfo => {
    const info = {
      sessionId: id, tmuxName: name, topic: 't', threadId: `${id}-thread`, createdAt: NOW - 60_000, lastActive: NOW - 1000,
      threadUrl: `https://chat.test/${id}`, listening: false, engine: 'claude',
      adapter: fakeAdapter({ deliver: async () => ({ status: 'accepted', via: 'test' }), liveness: () => 'alive', isConnected: () => true, usage: () => null }),
      sessionType: 'thread_owner', ...over,
    } as SessionInfo
    registry.set(id, info)
    return info
  }

  beforeEach(() => { setDeliveryGate(() => undefined) })
  afterEach(() => {
    setSystemTime()
    setDeliveryGate(undefined)
    for (const s of [...registry.values()]) if (s.sessionId.startsWith('bw-')) registry.delete(s.sessionId)
  })

  test('deliverToAdapter stamps wokenAt on a waiting session, updates on later delivery, and skips system notices / non-waiting sessions', async () => {
    setSystemTime(new Date(TODAY_446PM))
    const waiting = mk('bw-spark', 'bwspark', {
      progress: { inFlight: 'waiting', next: 'confirm ACH', needsYou: [], at: NOW - 3_600_000, holder: 'me', waitUntil: FRI_945AM, meanwhile: 'idle' },
    })
    const plain = mk('bw-plain', 'bwplain', {
      progress: { inFlight: 'coding', next: 'open PR', needsYou: [], at: NOW - 3_600_000, holder: 'me' },
    })

    // System notice does not stamp wokenAt
    await deliverToAdapter(waiting, { type: 'notification', content: '[system] nudge', meta: { user_id: 'system' } }, { connected: true })
    await Promise.resolve()
    expect(waiting.progress!.wokenAt).toBeUndefined()

    // Login-outage redelivery (again: true) does not stamp wokenAt
    await deliverToAdapter(waiting, { type: 'notification', content: 'replayed', again: true }, { connected: true })
    await Promise.resolve()
    expect(waiting.progress!.wokenAt).toBeUndefined()

    // Real inbound message stamps wokenAt on waiting session, not on non-waiting session
    await deliverToAdapter(waiting, { type: 'notification', content: 'held wire alert', meta: { user_id: 'u1' } }, { connected: true })
    await deliverToAdapter(plain, { type: 'notification', content: 'hello', meta: { user_id: 'u1' } }, { connected: true })
    await Promise.resolve()
    expect(waiting.progress!.wokenAt).toBe(TODAY_446PM)
    expect(plain.progress!.wokenAt).toBeUndefined()

    // Later inbound delivery via countDelivery (typed delivery path) advances wokenAt
    setSystemTime(new Date(TODAY_446PM + 120_000))
    countDelivery({ type: 'notification', content: 'follow-up', meta: { user_id: 'u1' } }, waiting)
    expect(waiting.progress!.wokenAt).toBe(TODAY_446PM + 120_000)
  })

  test('stamping woken_at emits session:woken and bindDashboard triggers a debounced board refresh', async () => {
    setSystemTime(new Date(TODAY_446PM))
    const waiting = mk('bw-wake-refresh', 'bwwake', {
      progress: { inFlight: 'waiting', next: 'confirm ACH', needsYou: [], at: NOW - 3_600_000, holder: 'me', waitUntil: FRI_945AM },
    })
    const events: { sessionId: string; wokenAt: number }[] = []
    const unsubEvent = on('session:woken', p => { events.push(p) }, 'test: woken')
    const unsubDash = bindDashboard()
    const scheduled: number[] = []
    const timerSpy = spyOn(globalThis, 'setTimeout').mockImplementation(((_fn: unknown, ms?: number) => {
      scheduled.push(Number(ms))
      return 0 as unknown as ReturnType<typeof setTimeout>
    }) as typeof setTimeout)
    try {
      countDelivery({ type: 'notification', content: 'alert', meta: { user_id: 'u1' } }, waiting)
      expect(events).toEqual([{ sessionId: 'bw-wake-refresh', wokenAt: TODAY_446PM }])
      expect(scheduled).toContain(2000)
    } finally {
      timerSpy.mockRestore()
      unsubDash()
      unsubEvent()
    }
  })

  // Guards: a question of any kind staying on the board after its answer, until something else redraws it (up to 20 s).
  test('the operator\'s answer redraws the board once, whatever waited on them, and a message that answers nothing does not', () => {
    const progress = { inFlight: 'built', next: 'merge it?', needsYou: [] as string[], at: NOW - 1000 }
    const cases: [string, Partial<SessionInfo>, number[]][] = [
      ['turn', { progress: { ...progress, holder: 'you' } }, [2000]],
      ['line', { progress: { ...progress, holder: 'me', needsYou: ['which one?'] } }, [2000]],
      ['hydra-call', { attentionAt: NOW - 1000 }, [2000]],
      ['nothing', { progress: { ...progress, holder: 'me' } }, []],
    ]
    let scheduled: number[] = []
    discord.drawsChats = true
    const unsubDash = bindDashboard()
    const timerSpy = spyOn(globalThis, 'setTimeout').mockImplementation(((_fn: unknown, ms?: number) => { scheduled.push(Number(ms)); return 0 }) as unknown as typeof setTimeout)
    try {
      for (const [name, waits, redraws] of cases) {
        scheduled = []
        markUserMessaged(mk(`bw-${name}`, `bw${name}`, { lastOperatorMessageAt: 0, ...waits }), true, NOW)
        expect(scheduled, name).toEqual(redraws)
      }
    } finally {
      timerSpy.mockRestore()
      unsubDash()
      delete discord.drawsChats
    }
  })
})

describe('builder following and hydra list --json', () => {
  const mk = (id: string, name: string, over: Partial<SessionInfo> = {}): SessionInfo => {
    const info = {
      sessionId: id, tmuxName: name, topic: 't', threadId: `${id}-thread`, createdAt: NOW - 60_000, lastActive: NOW - 1000,
      threadUrl: `https://chat.test/${id}`, listening: false, engine: 'claude',
      adapter: fakeAdapter({ liveness: () => 'alive', isConnected: () => true, usage: () => null }),
      sessionType: 'thread_owner', ...over,
    } as SessionInfo
    registry.set(id, info)
    return info
  }

  afterEach(() => {
    for (const s of [...registry.values()]) if (s.sessionId.startsWith('bw-')) registry.delete(s.sessionId)
  })

  test('an item following its builder takes waitUntil, meanwhile and wokenAt from the builder; explicit holder keeps its own; not_started stays untouched', () => {
    const pm = mk('bw-pm', 'bwpm', {
      progress: {
        inFlight: 'tracking', next: 'watch', needsYou: [], at: NOW - 1000, holder: 'me',
        overview: {
          at: NOW - 1000,
          items: [
            { key: 'CASE-1', name: 'Wire sweep', move: 'fallback', builder: 'bwspark', seen: NOW - 5000, waitUntil: PAST_400PM, meanwhile: 'stale' },
            { key: 'CASE-2', name: 'Own wait', move: 'check bank', holder: 'me', seen: NOW - 4000, waitUntil: TODAY_523PM, meanwhile: 'own meanwhile' },
            { key: 'CASE-3', name: 'Queued ticket', move: 'Starts when slot frees', notStarted: true, seen: NOW - 3000 },
          ],
        },
      },
    })
    const spark = mk('bw-spark', 'bwspark', {
      parentId: 'bw-pm',
      progress: {
        inFlight: 'watching', next: 'Confirm ACH job', needsYou: [], at: NOW - 2000, holder: 'me',
        waitUntil: FRI_945AM, meanwhile: 'following the held wire', wokenAt: TODAY_446PM,
      },
    })
    const all = [pm, spark]
    const lenders = lendersOf(all, ['idle', 'idle'], NOW)
    const ov = overviewOf(pm, lenders).overview!
    expect(ov.items[0]).toMatchObject({
      key: 'CASE-1', holder: 'me', move: 'Confirm ACH job',
      waitUntil: FRI_945AM, meanwhile: 'following the held wire', wokenAt: TODAY_446PM,
    })
    expect(ov.items[1]).toMatchObject({ key: 'CASE-2', holder: 'me', waitUntil: TODAY_523PM, meanwhile: 'own meanwhile' })
    expect(ov.items[2]).toMatchObject({ key: 'CASE-3', notStarted: true, move: 'Starts when slot frees' })
    expect('holder' in ov.items[2]!).toBe(false)

    // Builder stuck on login_required: effective turn drops waitUntil/meanwhile/wokenAt from the followed turn
    const stuckLender = lenderOf(spark, effectiveTurnOf(spark, 'login_required', NOW), new Map())
    expect(stuckLender.turn).not.toHaveProperty('waitUntil')
    expect(stuckLender.turn).not.toHaveProperty('meanwhile')
    expect(stuckLender.turn).not.toHaveProperty('wokenAt')

    // Direct itemsFollowing check: not_started does not crash
    const followed = itemsFollowing(pm.progress!.overview!.items, { sessionId: pm.sessionId, name: pm.tmuxName })
    expect(followed[2]!.item).toMatchObject({ key: 'CASE-3', notStarted: true })
  })

  test('hydra list --json returns wait_until, meanwhile, woken_at per session and on items', async () => {
    const pm = mk('bw-pm', 'bwpm', {
      progress: {
        inFlight: 'tracking', next: 'watch', needsYou: [], at: NOW - 1000, holder: 'me',
        overview: {
          at: NOW - 1000,
          items: [
            { key: 'CASE-1', name: 'Balance check', move: 'fallback', builder: 'bwspark', seen: NOW - 5000 },
            { key: 'CASE-2', name: 'New ticket', move: 'Starts when a builder slot frees', notStarted: true, seen: NOW - 3000 },
          ],
        },
      },
    })
    const spark = mk('bw-spark', 'bwspark', {
      parentId: 'bw-pm',
      progress: {
        inFlight: 'watching', next: 'Confirm ACH job', needsYou: [], at: NOW - 2000, holder: 'me',
        waitUntil: FRI_945AM, meanwhile: 'following the held wire', wokenAt: TODAY_446PM,
      },
    })
    const res = await handleCLIRequest({ type: 'cli', id: 'list-waits', command: 'list', params: {} } as any)
    expect(res.ok).toBe(true)
    const rows = res.data as any[]
    const sparkRow = rows.find(r => r.name === 'bwspark')
    expect(sparkRow).toMatchObject({
      holder: 'me',
      next: 'Confirm ACH job',
      wait_until: new Date(FRI_945AM).toISOString(),
      meanwhile: 'following the held wire',
      woken_at: new Date(TODAY_446PM).toISOString(),
    })
    const pmRow = rows.find(r => r.name === 'bwpm')
    expect(pmRow).not.toHaveProperty('wait_until')
    expect(pmRow).not.toHaveProperty('meanwhile')
    expect(pmRow).not.toHaveProperty('woken_at')
    expect(pmRow.items).toEqual([
      expect.objectContaining({
        key: 'CASE-1', holder: 'me', move: 'Confirm ACH job', builder: 'bwspark',
        wait_until: new Date(FRI_945AM).toISOString(),
        meanwhile: 'following the held wire',
        woken_at: new Date(TODAY_446PM).toISOString(),
      }),
      expect.objectContaining({
        key: 'CASE-2', name: 'New ticket', not_started: true, move: 'Starts when a builder slot frees',
      }),
    ])
    expect('holder' in pmRow.items[1]).toBe(false)
    // turnOf and itemsListed agree with CLI output
    expect(turnOf(spark, 'idle')).toMatchObject({
      wait_until: new Date(FRI_945AM).toISOString(),
      meanwhile: 'following the held wire',
      woken_at: new Date(TODAY_446PM).toISOString(),
    })
    const lenders = lendersOf([pm, spark], ['idle', 'idle'], NOW)
    expect(itemsListed(pm, lenders, liveNamesOf([pm, spark])).items).toEqual(pmRow.items)
  })

  test('turnOf and hydra list --json hide wait_until, meanwhile and woken_at when a hydra fact replaces the turn', async () => {
    const spark = mk('bw-overridden', 'bwoverridden', {
      progress: {
        inFlight: 'waiting', next: 'Confirm ACH job', needsYou: [], at: NOW - 2000, holder: 'me',
        waitUntil: FRI_945AM, meanwhile: 'following the held wire', wokenAt: TODAY_446PM,
      },
    })
    // Status override (login_required) drops wait fields from turnOf
    const loginTurn = turnOf(spark, 'login_required')
    expect(loginTurn.holder).toBe('you')
    expect(loginTurn).not.toHaveProperty('wait_until')
    expect(loginTurn).not.toHaveProperty('meanwhile')
    expect(loginTurn).not.toHaveProperty('woken_at')

    // Pending operator reply override drops wait fields from both turnOf and hydra list --json
    notePendingReply(spark.sessionId, { chat_id: spark.threadId, message_id: 'm1', user: 'op', operator: 'true' }, NOW)
    try {
      const replyTurn = turnOf(spark, 'idle')
      expect(replyTurn.holder).toBe('me')
      expect(replyTurn).not.toHaveProperty('wait_until')
      expect(replyTurn).not.toHaveProperty('meanwhile')
      expect(replyTurn).not.toHaveProperty('woken_at')

      const res = await handleCLIRequest({ type: 'cli', id: 'list-overridden', command: 'list', params: {} } as any)
      expect(res.ok).toBe(true)
      const row = (res.data as any[]).find(r => r.name === 'bwoverridden')
      expect(row).toBeDefined()
      expect(row).not.toHaveProperty('wait_until')
      expect(row).not.toHaveProperty('meanwhile')
      expect(row).not.toHaveProperty('woken_at')
    } finally {
      clearPendingReply(spark.sessionId, spark.threadId)
    }
  })
})

describe('waitClock and waitStatusText timezone formatting', () => {
  test('omits weekday when same calendar day, includes weekday within 7 days, includes date at 7+ days, omits waitStatusText once passed', () => {
    expect(waitClock(TODAY_523PM, NOW, 'America/Los_Angeles')).toBe('5:23 PM')
    expect(waitClock(FRI_945AM, NOW, 'America/Los_Angeles')).toBe('Fri 9:45 AM')
    // Under 7 days (6d 23h out from Dec 24 4:50 PM PT -> Dec 31 3:50 PM PT): weekday only
    const under7d = NOW + (7 * 24 - 1) * 60 * 60 * 1000
    expect(waitClock(under7d, NOW, 'America/Los_Angeles')).toBe('Thu 3:50 PM')
    // Exactly 7 days out (Dec 31 4:50 PM PT) and farther (Jan 15 9:45 AM PT): includes month + day
    const exact7d = NOW + 7 * 24 * 60 * 60 * 1000
    expect(waitClock(exact7d, NOW, 'America/Los_Angeles')).toBe('Thu Dec 31 4:50 PM')
    const farJan15 = Date.parse('2027-01-15T17:45:00Z')
    expect(waitClock(farJan15, NOW, 'America/Los_Angeles')).toBe('Fri Jan 15 9:45 AM')
    expect(waitStatusText(farJan15, TODAY_446PM, NOW, 'America/Los_Angeles')).toBe('⏰ checks again Fri Jan 15 9:45 AM · woken 4:46 PM')

    // Same UTC instant (2026-12-25T01:23:00Z) in UTC is Dec 25 (same day as 00:50Z) -> 1:23 AM; in NY is Dec 24 8:23 PM (same day as Dec 24 7:50 PM)
    expect(waitClock(TODAY_523PM, NOW, 'UTC')).toBe('1:23 AM')
    expect(waitClock(TODAY_523PM, NOW, 'America/New_York')).toBe('8:23 PM')

    expect(waitStatusText(TODAY_523PM, undefined, NOW, 'America/Los_Angeles')).toBe('⏰ checks again 5:23 PM')
    expect(waitStatusText(FRI_945AM, TODAY_446PM, NOW, 'America/Los_Angeles')).toBe('⏰ checks again Fri 9:45 AM · woken 4:46 PM')
    // Passed wait_until (<= now) is not drawn, even if wokenAt was recorded
    expect(waitStatusText(PAST_400PM, TODAY_446PM, NOW, 'America/Los_Angeles')).toBeUndefined()
    expect(waitStatusText(NOW, TODAY_446PM, NOW, 'America/Los_Angeles')).toBeUndefined()
    expect(waitStatusText(undefined, TODAY_446PM, NOW, 'America/Los_Angeles')).toBeUndefined()
  })

  test('formatter cache respects daemon TZ changes when no explicit timezone is passed', () => {
    const prev = { env: process.env.TZ, zone: Intl.DateTimeFormat().resolvedOptions().timeZone }
    try {
      process.env.TZ = 'America/Los_Angeles'
      expect(waitClock(TODAY_523PM, NOW)).toBe('5:23 PM')
      process.env.TZ = 'America/New_York'
      expect(waitClock(TODAY_523PM, NOW)).toBe('8:23 PM')
      process.env.TZ = 'America/Los_Angeles'
      expect(waitClock(TODAY_523PM, NOW)).toBe('5:23 PM')
    } finally {
      process.env.TZ = prev.zone
      if (prev.env === undefined) delete process.env.TZ
    }
  })
})

describe('heldOf key separation between not_started and held items', () => {
  test('a not_started item and a held item with the same key do not share an id in heldOf or itemMark', () => {
    const row = {
      sessionId: 'sess-1', name: 'pm', url: 'https://chat.test/pm', openLines: true,
      progress: {
        inFlight: 'tracking', next: 'watch', needsYou: [], at: NOW - 1000, holder: 'me' as const,
        overview: {
          at: NOW - 1000,
          items: [
            { key: 'SAME-1', move: 'Active work', holder: 'me' as const, seen: NOW - 5000 },
            { key: 'SAME-1', move: 'Queued copy', notStarted: true as const, seen: NOW - 4000 },
          ],
        },
      },
    }
    const me = heldOf([row], 'me', () => true, NOW)
    const ns = heldOf([row], 'not_started', () => true, NOW)
    expect(me.held?.items.map(i => i.text)).toEqual(['Active work'])
    expect(ns.held?.items.map(i => i.text)).toEqual(['Queued copy'])
    const meMark = itemMark('sess-1', { key: 'SAME-1', move: 'Active work', holder: 'me', seen: NOW - 5000 })
    const nsMark = itemMark('sess-1', { key: 'SAME-1', move: 'Queued copy', notStarted: true, seen: NOW - 4000 })
    expect(meMark).not.toBe(nsMark)
    expect(me.listed.has(meMark)).toBe(true)
    expect(me.listed.has(nsMark)).toBe(false)
    expect(ns.listed.has(nsMark)).toBe(true)
    expect(ns.listed.has(meMark)).toBe(false)
  })
})

describe('board renderers: Discord (small + normal + /sessions) and Slack Home', () => {
  const originalTz = { env: process.env.TZ, zone: Intl.DateTimeFormat().resolvedOptions().timeZone }
  beforeAll(() => { process.env.TZ = 'America/Los_Angeles' })
  afterAll(() => {
    process.env.TZ = originalTz.zone
    if (originalTz.env === undefined) delete process.env.TZ
  })

  type Row = Parameters<NonNullable<typeof dashboardTest>['buildBoard']>[0][number]
  const url = (i: number) => `https://discord.com/channels/1350000000000000000/${1582166272206970952n + BigInt(i)}`
  const mkRow = (id: string, emoji: string, progress: SessionProgress, over: Partial<Row> = {}, i = 0): Row => ({
    name: id, sessionId: id, emoji, desc: `${id} work`, lastActive: NOW - 60_000, status: 'working', actionable: false,
    url: url(i), oauthUrl: null, watches: [], contextLinks: [], artifacts: [], sessionType: 'thread_owner', openLines: true, now: NOW,
    progress,
    ...over,
  })

  const buildRows = (): Row[] => {
    const drumProg: SessionProgress = {
      inFlight: 'waiting', next: 'Check the sweep moved the last two refunds', needsYou: [], at: NOW - 600_000,
      holder: 'me', waitUntil: TODAY_523PM, meanwhile: 'idle, nothing else to do',
    }
    const sparkProg: SessionProgress = {
      inFlight: 'waiting', next: 'Confirm the ACH returns job runs at 9:15 AM Fri', needsYou: [], at: NOW - 600_000,
      holder: 'me', waitUntil: FRI_945AM, meanwhile: 'following the held $100,000 wire', wokenAt: TODAY_446PM,
    }
    const pastProg: SessionProgress = {
      inFlight: 'done waiting', next: 'Verify the past timer is hidden', needsYou: [], at: NOW - 600_000,
      holder: 'me', waitUntil: PAST_400PM, wokenAt: TODAY_446PM,
    }
    const pmProg: SessionProgress = {
      inFlight: 'coordinating', next: 'watch', needsYou: [], at: NOW - 1000, holder: 'me',
      overview: {
        at: NOW - 1000,
        items: [
          { key: 'CASE-101', name: 'Wire pull back', phase: ['fixed', 'remediating'], builder: 'drum', move: 'fallback', seen: NOW - 9000 },
          { key: 'CASE-102', name: 'Balance check', phase: ['fixed', 'remediating'], builder: 'spark', move: 'fallback', seen: NOW - 8000 },
          { key: 'CASE-103', name: 'Past timer', builder: 'reed', move: 'fallback', seen: NOW - 7000 },
          { key: 'CASE-104', name: 'Bank reply', holder: { external: 'the bank' }, move: 'Confirm return', seen: NOW - 6000 },
          { key: 'EXAMPLE-1', name: 'A new ticket', move: 'Starts when a builder slot frees', notStarted: true, seen: NOW - 5000 },
        ],
      },
    }
    const drum = mkRow('drum', '🥁', drumProg, {
      parentId: 'pm',
      lender: { sessionId: 'drum', name: 'drum', parentId: 'pm', turn: { holder: 'me', next: drumProg.next, waitUntil: TODAY_523PM, meanwhile: drumProg.meanwhile, since: NOW - 9000 } },
    }, 1)
    const spark = mkRow('spark', '✨', sparkProg, {
      parentId: 'pm',
      lender: { sessionId: 'spark', name: 'spark', parentId: 'pm', turn: { holder: 'me', next: sparkProg.next, waitUntil: FRI_945AM, meanwhile: sparkProg.meanwhile, wokenAt: TODAY_446PM, since: NOW - 8000 } },
    }, 2)
    const reed = mkRow('reed', '🌾', pastProg, {
      parentId: 'pm',
      lender: { sessionId: 'reed', name: 'reed', parentId: 'pm', turn: { holder: 'me', next: pastProg.next, waitUntil: PAST_400PM, wokenAt: TODAY_446PM, since: NOW - 7000 } },
    }, 3)
    const pm = mkRow('pm', '🧭', pmProg, {}, 0)
    return [pm, drum, spark, reed]
  }

  const discordText = (pages: APIEmbed[][]) => pages.flat().map(e => e.description ?? '').join('\n')

  test('Discord small /action_items draws wait_until, woken, meanwhile, omits passed wait, and draws Not started after On others', () => {
    const b = dashboardTest!.buildBoard(buildRows(), 0, [], {
      at: NOW, scope: { own: 'pm' }, title: "pm's board", fits: discordFits, layout: { ...NEEDS_LAYOUT, size: 'small' },
    })
    const text = discordText(discordHomePages(b))
    expect(text).toContain('⠀⠀◦ ❶ Check the sweep moved the last two refunds\n⠀⠀⏰ checks again 5:23 PM\n⠀⠀Meanwhile: idle, nothing else to do')
    expect(text).toContain('⠀⠀◦ ❶ Confirm the ACH returns job runs at 9:15 AM Fri\n⠀⠀⏰ checks again Fri 9:45 AM · woken 4:46 PM\n⠀⠀Meanwhile: following the held $100,000 wire')
    // Passed wait_until on reed is NOT drawn
    const reedIdx = text.indexOf('Verify the past timer is hidden')
    expect(reedIdx).toBeGreaterThan(-1)
    expect(text.slice(reedIdx, reedIdx + 120)).not.toContain('checks again')
    expect(text.slice(reedIdx, reedIdx + 120)).not.toContain('woken')
    // Not started group appears after On others with count and "no builder yet"
    const othersIdx = text.indexOf('## 🤼 On others · 1 case')
    const nsIdx = text.indexOf('## Not started · 1 case')
    expect(othersIdx).toBeGreaterThan(-1)
    expect(nsIdx).toBeGreaterThan(othersIdx)
    expect(text).toContain('## Not started · 1 case\n🧭 EXAMPLE-1 **A new ticket** · no builder yet\n⠀⠀◦ ❶ Starts when a builder slot frees')
  })

  test('Discord normal /action_items draws wait_until, woken, meanwhile and Not started after On others', () => {
    const b = dashboardTest!.buildBoard(buildRows(), 0, [], {
      at: NOW, scope: { own: 'pm' }, title: "pm's board", fits: discordFits, layout: NEEDS_LAYOUT,
    })
    const text = discordText(discordHomePages(b))
    expect(text).toContain('  ⏰ checks again 5:23 PM\n  Meanwhile: idle, nothing else to do')
    expect(text).toContain('  ⏰ checks again Fri 9:45 AM · woken 4:46 PM\n  Meanwhile: following the held $100,000 wire')
    const othersIdx = text.indexOf('## 🤼 On others · 1')
    const nsIdx = text.indexOf('## Not started · 1 case')
    expect(othersIdx).toBeGreaterThan(-1)
    expect(nsIdx).toBeGreaterThan(othersIdx)
    expect(text).toContain('EXAMPLE-1 **A new ticket** · Starts when a builder slot frees · no builder yet')
  })

  test('Slack Home draws wait_until, woken, meanwhile and Not started after On others', () => {
    const b = dashboardTest!.buildBoard(buildRows(), 0, [], {
      at: NOW, fits: slackFits, nests: true, layout: DEFAULT_LAYOUT,
    })
    const blocks = slackHomeBlocks(b)
    const mrkdwn = blocks.flatMap(bl => bl.type === 'section' ? [bl.text.text] : bl.type === 'context' ? bl.elements.map(e => e.text) : []).join('\n---\n')
    expect(mrkdwn).toContain('   ⏰ checks again 5:23 PM\n   Meanwhile: idle, nothing else to do')
    expect(mrkdwn).toContain('   ⏰ checks again Fri 9:45 AM · woken 4:46 PM\n   Meanwhile: following the held $100,000 wire')
    const othersIdx = mrkdwn.indexOf('*🤼 1 on others*')
    const nsIdx = mrkdwn.indexOf('*Not started · 1 case*')
    expect(othersIdx).toBeGreaterThan(-1)
    expect(nsIdx).toBeGreaterThan(othersIdx)
    expect(mrkdwn).toContain('EXAMPLE-1 A new ticket · Starts when a builder slot frees · no builder yet')
  })

  test('/sessions row (Discord and Slack) draws wait_until, woken and meanwhile under a session\'s own turn', () => {
    const spark = buildRows()[2]!
    const b = dashboardTest!.buildBoard([spark], 0, [], { at: NOW, fits: discordFits, layout: SESSIONS_LAYOUT })
    const d = discordText(discordHomePages(b))
    expect(d).toContain('  ⏰ checks again Fri 9:45 AM · woken 4:46 PM\n  Meanwhile: following the held $100,000 wire')
    const s = JSON.stringify(slackHomeBlocks(b))
    expect(s).toContain('   ⏰ checks again Fri 9:45 AM · woken 4:46 PM\\n   Meanwhile: following the held $100,000 wire')
  })

  test('Not started group is omitted when there are no not_started items', () => {
    const rows = buildRows()
    rows[0]!.progress!.overview!.items = rows[0]!.progress!.overview!.items.filter(i => !i.notStarted)
    const b = dashboardTest!.buildBoard(rows, 0, [], { at: NOW, fits: discordFits, layout: { ...NEEDS_LAYOUT, size: 'small' } })
    expect(discordText(discordHomePages(b))).not.toContain('Not started')
    expect(JSON.stringify(slackHomeBlocks(b))).not.toContain('Not started')
  })

  // Regression guard: when a builder also sends its own overview steps for the same case, small /action_items's ownWords() drops the parent's followed item — it must carry the builder's turn waitLine and meanwhile onto the builder's matching step.
  test('small /action_items keeps a builder\'s followed waitLine and meanwhile when the builder also sends its own steps for the case', () => {
    const rows = buildRows()
    const spark = rows[2]!
    spark.progress = {
      ...spark.progress!,
      overview: {
        at: NOW - 5000,
        items: [
          { key: 'CASE-102·5', move: 'Confirm the ACH returns job runs at 9:15 AM Fri', holder: 'me', seen: NOW - 5000 },
          { key: 'CASE-102·6', move: 'Confirm the balance gaps clear Monday', holder: 'me', seen: NOW - 4000 },
        ],
      },
    }
    const b = dashboardTest!.buildBoard(rows, 0, [], {
      at: NOW, scope: { own: 'pm' }, title: "pm's board", fits: discordFits, layout: { ...NEEDS_LAYOUT, size: 'small' },
    })
    const text = discordText(discordHomePages(b))
    expect(text).toContain('⠀⠀◦ ❶ Confirm the ACH returns job runs at 9:15 AM Fri\n⠀⠀⏰ checks again Fri 9:45 AM · woken 4:46 PM\n⠀⠀Meanwhile: following the held $100,000 wire\n⠀⠀◦ ❷ Confirm the balance gaps clear Monday')
  })
})
