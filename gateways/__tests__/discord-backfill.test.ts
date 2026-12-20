// The ledger and the backfill: what Discord's gateway lost while the daemon was not listening, fetched again.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { BACKFILL_CAP, BACKFILL_MAX_AGE_MS, SeenLedger, STALL_MS, backfillGap, snowflakeAt } from '../discord-backfill.js'

const T0 = 1_800_000_000_000
type M = { id: string; author: { bot: boolean } }
// An id made at a time, as Discord makes them: the later the time, the larger the id.
const idAt = (ms: number, n = 0): string => String(BigInt(snowflakeAt(ms)) + BigInt(n))
const person = (ms: number, n = 0): M => ({ id: idAt(ms, n), author: { bot: false } })
const bot = (ms: number, n = 0): M => ({ id: idAt(ms, n), author: { bot: true } })

let dir: string
let now: number
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'hydra-seen-')); now = T0 })
afterEach(() => rmSync(dir, { recursive: true, force: true }))
const ledger = (path: string | null = null) => new SeenLedger(path, () => now)

describe('the ledger', () => {
  test('a message is claimed once: the second claim finds it taken', () => {
    const l = ledger()
    expect(l.claim('C1', '100')).toBe(true)
    expect(l.claim('C1', '100')).toBe(false)
  })

  test('a conversation is fetched after its last seen message; a message arriving out of order does not move that back', () => {
    const l = ledger()
    const a = idAt(T0 - 3600_000), b = idAt(T0 - 1800_000)
    l.claim('C1', b)
    l.claim('C1', a)
    expect(l.after('C1', T0 - 7200_000)).toBe(b)
  })

  test('a conversation never seen starts where the gap began, and nothing starts before the age bound', () => {
    const l = ledger()
    expect(l.after('C1', T0 - 3600_000)).toBe(snowflakeAt(T0 - 3600_000 - 60_000)) // a minute of clock skew
    expect(l.after('C1', T0 - 3 * BACKFILL_MAX_AGE_MS)).toBe(snowflakeAt(T0 - BACKFILL_MAX_AGE_MS))
    // A saved id from before the gap is a stale anchor: everything before the gap was delivered live.
    l.claim('C2', idAt(T0 - 3 * BACKFILL_MAX_AGE_MS))
    expect(l.after('C2', T0)).toBe(snowflakeAt(T0 - 60_000))
    expect(l.after('C2', T0 - 3 * BACKFILL_MAX_AGE_MS)).toBe(snowflakeAt(T0 - BACKFILL_MAX_AGE_MS))
  })

  test('silence longer than a stall is a gap that began at the last proof of life, not at the next one', () => {
    const l = ledger()
    now += 10_000; l.alive()
    const lastGood = now
    now += 25 * 60_000; l.alive()
    expect(l.gapFrom()).toBe(lastGood)
    l.settled()
    expect(l.gapFrom()).toBe(now)
  })

  test('a quiet stretch shorter than a stall is no gap', () => {
    const l = ledger()
    now += STALL_MS - 1; l.alive()
    expect(l.gapFrom()).toBe(now)
  })

  test('a restart restores the ids and the moment the daemon last knew it was hearing everything', () => {
    const path = join(dir, 'seen.json')
    const first = ledger(path)
    now += 5000; first.alive()
    const id = idAt(T0 + 2000)
    first.claim('C1', id)
    const downSince = first.gapFrom()
    now += 3600_000
    const second = ledger(path)
    expect(second.restored).toBe(true)
    expect(second.gapFrom()).toBe(downSince)
    expect(second.after('C1', second.gapFrom())).toBe(id)
    expect(second.claim('C1', id)).toBe(true) // the new process has no memory of delivering it; only the anchor keeps it from being fetched
  })

  test('while a gap is open nothing the live stream sees is saved, so a crash cannot hide the gap behind a newer id', () => {
    const path = join(dir, 'seen.json')
    const first = ledger(path)
    first.claim('C1', idAt(T0 - 5000))
    const restored = ledger(path)
    const before = readFileSync(path, 'utf8')
    restored.claim('C1', idAt(T0 - 1000))
    expect(readFileSync(path, 'utf8')).toBe(before)
    restored.settled()
    expect(JSON.parse(readFileSync(path, 'utf8')).ids.C1).toBe(idAt(T0 - 1000))
  })

  test('an id in the file that is not a number is dropped, and so is a time that is not finite', () => {
    const path = join(dir, 'odd.json')
    writeFileSync(path, JSON.stringify({ ids: { C1: 'abc', C2: idAt(T0 - 1000) }, aliveAt: T0 }))
    expect(ledger(path).channels()).toEqual(['C2'])
    writeFileSync(path, '{"ids":{},"aliveAt":1e999}')
    expect(ledger(path).restored).toBe(false)
  })

  test('no file, an unreadable file, or another shape restores nothing', () => {
    expect(ledger(join(dir, 'none.json')).restored).toBe(false)
    const bad = join(dir, 'bad.json')
    writeFileSync(bad, '{not json')
    expect(ledger(bad).restored).toBe(false)
    writeFileSync(bad, JSON.stringify({ ids: [1], aliveAt: 'x' }))
    expect(ledger(bad).restored).toBe(false)
  })

  test('a clock before Discord began gives id 0, not a negative number', () => {
    expect(snowflakeAt(-5)).toBe('0')
  })

  test('a stall the socket survived, shown by minutes of steady proofs of life, is forgotten', () => {
    const l = ledger()
    now += 10 * 60_000; l.alive()
    expect(l.gapFrom()).toBe(T0)
    now += 4 * 60_000; l.alive()
    now += 4 * 60_000; l.alive()
    now += 60_000; l.alive()
    expect(l.gapFrom()).toBe(now)
  })

  test('skipAll moves every conversation to now', () => {
    const l = ledger()
    l.skipAll(['C1'])
    expect(l.after('C1', 0)).toBe(snowflakeAt(T0))
  })

  test('ids older than the age bound are not kept on disk', () => {
    const path = join(dir, 'seen.json')
    const l = ledger(path)
    l.claim('OLD', idAt(T0 - 2 * BACKFILL_MAX_AGE_MS))
    l.claim('NEW', idAt(T0 - 1000))
    expect(Object.keys(JSON.parse(readFileSync(path, 'utf8')).ids)).toEqual(['NEW'])
  })
})

describe('what a restart must not deliver again', () => {
  test('a live message delivered while a gap is open is on disk at once, and a restart finds it taken', () => {
    const path = join(dir, 'seen.json')
    ledger(path).claim('C1', idAt(T0 - 5000))
    const mid = ledger(path) // restored: its gap is open
    const live = idAt(T0 - 1000)
    expect(mid.claimLive('C1', live)).toBe(true)
    const after = ledger(path) // the process exits before the fill settles
    expect(after.claimLive('C1', live)).toBe(false)
    expect(after.after('C1', after.gapFrom())).toBe(idAt(T0 - 5000))
    after.settled()
    expect(JSON.parse(readFileSync(path, 'utf8')).live).toBeUndefined()
  })

  // The ledger file's last write and the heartbeat's last beat, as the files carry them: a build that writes no ledger leaves the file behind.
  const write = (path: string, body: object, at: number) => { writeFileSync(path, JSON.stringify(body)); utimesSync(path, at / 1000, at / 1000) }
  const reload = (path: string, beat: number) => {
    const beatPath = join(dir, 'daemon.alive')
    writeFileSync(beatPath, `${beat}\n`)
    return new SeenLedger(path, () => now, beatPath)
  }

  test('a revert and a re-land: the other build ran for hours, so the gap starts at its last beat, with nothing fetched before it', () => {
    const path = join(dir, 'seen.json')
    write(path, { ids: { C1: idAt(T0 - 6 * 3600_000) }, aliveAt: T0 - 6 * 3600_000 }, T0 - 6 * 3600_000)
    const l = reload(path, T0)
    expect(l.gapFrom()).toBe(T0)
    // Its last minute and a half was delivered by it: not fetched again.
    expect(l.after('C1', l.gapFrom())).toBe(snowflakeAt(T0))
  })

  test('a revert while a fill was open, then a re-land: the open fill is no longer this build\'s, and its stale anchors are dropped', () => {
    const path = join(dir, 'seen.json')
    write(path, { ids: { C1: idAt(T0 - 6 * 3600_000) }, aliveAt: T0 - 6 * 3600_000, holding: true, live: [] }, T0 - 6 * 3600_000)
    const l = reload(path, T0)
    expect(l.gapFrom()).toBe(T0)
    expect(l.after('C1', l.gapFrom())).toBe(snowflakeAt(T0))
  })

  test('a machine that woke, ticked once and exited keeps the stall the file recorded: the heartbeat is as new as the file, not newer', () => {
    const path = join(dir, 'seen.json')
    const slept = T0 - 2 * 3600_000
    write(path, { ids: { C1: idAt(slept - 5000) }, aliveAt: slept }, T0)
    const l = reload(path, T0)
    expect(l.gapFrom()).toBe(slept)
    expect(l.after('C1', l.gapFrom())).toBe(idAt(slept - 5000))
  })

  test('a fill that crashed keeps its own gap start and anchors, as long as no other build beat since', () => {
    const path = join(dir, 'seen.json')
    const first = ledger(path)
    first.claim('C1', idAt(T0 - 3600_000))
    const crashed = ledger(path)
    const start = crashed.gapFrom()
    crashed.passed('C1', idAt(T0 - 3_000_000))
    const reborn = reload(path, Date.now())
    expect(reborn.gapFrom()).toBe(start)
    expect(reborn.after('C1', reborn.gapFrom())).toBe(idAt(T0 - 3_000_000))
  })

  test('live ids saved by a first restart survive a second, whatever is written in between', () => {
    const path = join(dir, 'seen.json')
    ledger(path).claim('C1', idAt(T0 - 5000))
    const live = idAt(T0 - 1000)
    expect(ledger(path).claimLive('C1', live)).toBe(true)
    const second = ledger(path)
    now += 20_000; second.alive() // a heartbeat write while the gap is still open
    const third = ledger(path)
    expect(third.claimLive('C1', live)).toBe(false)
  })
})

describe('a gap opening', () => {
  test('is written at once: a heartbeat newer than the file, left by a drop, is not read after an exit as another build', () => {
    const path = join(dir, 'seen.json'), beatPath = join(dir, 'daemon.alive')
    const l = ledger(path)
    l.claim('C1', idAt(T0 - 3600_000))
    const lastGood = l.gapFrom()
    utimesSync(path, (T0 - 600_000) / 1000, (T0 - 600_000) / 1000) // the drop's minutes pass with nothing written
    l.open()
    writeFileSync(beatPath, `${Date.now()}\n`) // the reconnect's heartbeat
    const reborn = new SeenLedger(path, () => now, beatPath)
    expect(reborn.gapFrom()).toBe(lastGood)
    expect(reborn.after('C1', reborn.gapFrom())).toBe(idAt(T0 - 3600_000))
  })
})

describe('backfillGap', () => {
  const run = (l: SeenLedger, found: Record<string, M[]>, over: { channels?: string[]; gapFrom?: number } = {}) => {
    const replayed: string[] = []
    const asked: Array<[string, string, number]> = []
    return {
      replayed, asked,
      result: backfillGap<M>({
        ledger: l, gapFrom: over.gapFrom ?? T0 - 3600_000, channels: over.channels ?? Object.keys(found),
        fetchAfter: async (c, after, limit) => { asked.push([c, after, limit]); if (found[c] === undefined) throw new Error('403'); return found[c] },
        replay: async m => { replayed.push(m.id) },
        now: () => now,
      }),
    }
  }

  test('replays what came after the last seen message, oldest first, whatever order Discord returns', async () => {
    const l = ledger()
    const [a, b, c] = [person(T0 - 3000), person(T0 - 2000), person(T0 - 1000)]
    const r = run(l, { C1: [c, a, b] })
    expect(await r.result).toEqual({ replayed: 3, notRun: 0, lost: 0, overCap: 0, failed: 0, tooLong: false })
    expect(r.replayed).toEqual([a.id, b.id, c.id])
    expect(r.asked[0]![1]).toBe(snowflakeAt(T0 - 3600_000 - 60_000))
  })

  test('a message the live stream already delivered is not replayed again', async () => {
    const l = ledger()
    const [a, b] = [person(T0 - 2000), person(T0 - 1000)]
    l.claim('C1', b.id)
    const r = run(l, { C1: [a, b] })
    expect((await r.result).replayed).toBe(1)
    expect(r.replayed).toEqual([a.id])
  })

  test('after a replay, the live stream finds the same message taken', async () => {
    const l = ledger()
    const a = person(T0 - 1000)
    await run(l, { C1: [a] }).result
    expect(l.claim('C1', a.id)).toBe(false)
  })

  test('a bot message, hydra\'s own included, is never replayed, and is not fetched again later', async () => {
    const l = ledger()
    const mine = bot(T0 - 2000), human = person(T0 - 1000)
    const r = run(l, { C1: [mine, human] })
    expect(await r.result).toEqual({ replayed: 1, notRun: 0, lost: 0, overCap: 0, failed: 0, tooLong: false })
    expect(r.replayed).toEqual([human.id])
    expect(l.after('C1', 0)).toBe(human.id)
  })

  test('at most the cap per conversation: the newest ones, oldest first among them; the older are counted and not fetched again by the next gap', async () => {
    const l = ledger()
    const all = Array.from({ length: BACKFILL_CAP + 7 }, (_, i) => person(T0 - 60_000 + i * 100))
    const r = run(l, { C1: all })
    expect(await r.result).toEqual({ replayed: BACKFILL_CAP, notRun: 0, lost: 0, overCap: 7, failed: 0, tooLong: false })
    expect(r.replayed).toEqual(all.slice(7).map(m => m.id))
    expect(l.after('C1', 0)).toBe(all.at(-1)!.id)
  })

  test('the cap is per conversation', async () => {
    const l = ledger()
    // Ids are unique across conversations, as Discord's are.
    const many = (n: number, salt: number) => Array.from({ length: BACKFILL_CAP + n }, (_, i) => person(T0 - 60_000 + i * 100, salt))
    const r = run(l, { C1: many(1, 1), C2: many(2, 2) })
    expect(await r.result).toEqual({ replayed: 2 * BACKFILL_CAP, notRun: 0, lost: 0, overCap: 3, failed: 0, tooLong: false })
  })

  test('a conversation Discord will not give is counted, and the others still run', async () => {
    const l = ledger()
    const a = person(T0 - 1000)
    const r = run(l, { C2: [a] }, { channels: ['C1', 'C2'] })
    expect(await r.result).toEqual({ replayed: 1, notRun: 0, lost: 0, overCap: 0, failed: 1, tooLong: false })
  })

  test('a message the live stream claims while an earlier conversation is fetched does not move where this one is fetched from', async () => {
    const l = ledger()
    const old = idAt(T0 - 600_000), missed = person(T0 - 300_000), live = idAt(T0 - 1000)
    l.claim('C1', old)
    const asked: Record<string, string> = {}
    const out = await backfillGap<M>({
      ledger: l, gapFrom: T0 - 3600_000, channels: ['C2', 'C1'],
      fetchAfter: async (c, after) => { asked[c] = after; if (c === 'C2') l.claim('C1', live); return c === 'C1' ? [missed] : [] },
      replay: async () => {},
    })
    expect(asked.C1).toBe(old)
    expect(out.replayed).toBe(1)
  })

  test("a conversation of hydra's own posts is paged past, so a person's message behind a full page of them is still replayed", async () => {
    const l = ledger()
    const bots = Array.from({ length: 100 }, (_, i) => bot(T0 - 60_000 + i * 100, 1))
    const human = person(T0 - 1000, 2)
    const pages: string[] = []
    const out = await backfillGap<M>({
      ledger: l, gapFrom: T0 - 3600_000, channels: ['C1'],
      fetchAfter: async (_c, after) => { pages.push(after); return pages.length === 1 ? bots : [human] },
      replay: async () => {},
    })
    expect(out).toEqual({ replayed: 1, notRun: 0, lost: 0, overCap: 0, failed: 0, tooLong: false })
    expect(pages[1]).toBe(bots.at(-1)!.id)
  })

  test('a conversation listed twice is fetched once', async () => {
    const r = run(ledger(), { C1: [] }, { channels: ['C1', 'C1'] })
    await r.result
    expect(r.asked).toHaveLength(1)
  })

  test('a gap longer than the age bound replays nothing, fetches nothing, and is not filled by the next gap', async () => {
    const l = ledger()
    const r = run(l, { C1: [person(T0 - 2 * BACKFILL_MAX_AGE_MS)] }, { gapFrom: T0 - 3 * BACKFILL_MAX_AGE_MS })
    expect(await r.result).toEqual({ replayed: 0, notRun: 0, lost: 0, overCap: 0, failed: 0, tooLong: true })
    expect(r.asked).toEqual([])
    expect(l.after('C1', T0 - 3600_000)).toBe(snowflakeAt(T0))
  })

  test('each message is on disk as passed before it is delivered: a daemon that dies mid-fill delivers nothing twice', async () => {
    const path = join(dir, 'seen.json')
    const [a, b, c] = [person(T0 - 3000), person(T0 - 2000), person(T0 - 1000)]
    ledger(path).claim('C0', idAt(T0 - 3_000_000))
    const onDisk: string[] = []
    await backfillGap<M>({
      ledger: ledger(path), gapFrom: T0 - 3600_000, channels: ['C1'], now: () => now,
      fetchAfter: async () => [a, b, c],
      replay: async m => { onDisk.push(JSON.parse(readFileSync(path, 'utf8')).ids.C1) },
    })
    expect(onDisk).toEqual([a.id, b.id, c.id])
    // A new process after a death at b reads b as the last passed, and fetches only what follows it.
    writeFileSync(path, JSON.stringify({ ids: { C1: b.id }, aliveAt: T0 - 3600_000 }))
    const again: string[] = []
    await backfillGap<M>({
      ledger: ledger(path), gapFrom: T0 - 3600_000, channels: ['C1'], now: () => now,
      fetchAfter: async (_c, after) => [a, b, c].filter(m => BigInt(m.id) > BigInt(after)),
      replay: async m => { again.push(m.id) },
    })
    expect(again).toEqual([c.id])
  })

  test('a typed command refused late is counted as not run, not as replayed', async () => {
    const [a, b] = [person(T0 - 2000), person(T0 - 1000)]
    const out = await backfillGap<M>({
      ledger: ledger(), gapFrom: T0 - 3600_000, channels: ['C1'], now: () => now,
      fetchAfter: async () => [a, b],
      replay: async m => (m.id === a.id ? 'not-run' : undefined),
    })
    expect(out).toEqual({ replayed: 1, notRun: 1, lost: 0, overCap: 0, failed: 0, tooLong: false })
  })

  test('a replay that throws or times out is counted as lost, apart from replayed', async () => {
    const [a, b, c] = [person(T0 - 3000), person(T0 - 2000), person(T0 - 1000)]
    const out = await backfillGap<M>({
      ledger: ledger(), gapFrom: T0 - 3600_000, channels: ['C1'], replayTimeoutMs: 20, now: () => now,
      fetchAfter: async () => [a, b, c],
      replay: m => (m.id === a.id ? Promise.reject(new Error('boom')) : m.id === b.id ? new Promise<void>(() => {}) : Promise.resolve()),
    })
    expect(out).toEqual({ replayed: 1, notRun: 0, lost: 2, overCap: 0, failed: 0, tooLong: false })
  })

  test('a replay that never answers is given up on, and the next message is still delivered', async () => {
    const [a, b] = [person(T0 - 2000), person(T0 - 1000)]
    const got: string[] = []
    const out = await backfillGap<M>({
      ledger: ledger(), gapFrom: T0 - 3600_000, channels: ['C1'], replayTimeoutMs: 20, now: () => now,
      fetchAfter: async () => [a, b],
      replay: m => (m.id === a.id ? new Promise<void>(() => {}) : (got.push(m.id), Promise.resolve())),
    })
    expect(out.replayed).toBe(1)
    expect(out.lost).toBe(1)
    expect(got).toEqual([b.id])
  })

  test('a replay that throws does not stop the rest', async () => {
    const l = ledger()
    const [a, b] = [person(T0 - 2000), person(T0 - 1000)]
    const got: string[] = []
    const out = await backfillGap<M>({
      ledger: l, gapFrom: T0 - 3600_000, channels: ['C1'],
      fetchAfter: async () => [a, b],
      replay: async m => { got.push(m.id); if (m.id === a.id) throw new Error('boom') },
    })
    expect(out.replayed).toBe(1)
    expect(out.lost).toBe(1)
    expect(got).toEqual([a.id, b.id])
  })
})
