// The Discord gateway after a socket that could not resume: what it lost is fetched again and handed to the daemon's inbound path.
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { ChannelType, Client, Events } from 'discord.js'
import { DiscordGateway } from '../discord.js'
import { BACKFILL_CAP, snowflakeAt } from '../discord-backfill.js'
import type { InboundMessage, LateReport } from '../gateway.js'

type Sent = { id: string; channelId: string; bot?: boolean; at?: number; dm?: boolean }
const idAt = (ms: number, n: number): string => String(BigInt(snowflakeAt(ms)) + BigInt(n))
// Ids made after the gateway was built, as a message sent during a gap is: the gap starts when the ledger does.
const T0 = Date.now()
const raw = (m: Sent) => ({
  id: m.id, channelId: m.channelId, author: { id: m.bot ? 'U-BOT' : 'U-PERSON', username: 'x', bot: !!m.bot }, content: 'hi', attachments: new Map(),
  channel: { type: m.dm ? ChannelType.DM : ChannelType.GuildText, isDMBased: () => !!m.dm, isThread: () => false }, reference: null, hasThread: false, thread: null,
  createdTimestamp: m.at ?? Date.now(), createdAt: new Date(m.at ?? Date.now()),
})

let dir: string
let login: ReturnType<typeof spyOn>
const open: Client[] = []
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'hydra-gw-'))
  login = spyOn(Client.prototype, 'login').mockImplementation((async () => 'x') as any)
})
afterEach(() => { login.mockRestore(); for (const c of open.splice(0)) c.destroy(); rmSync(dir, { recursive: true, force: true }) })

/** A gateway whose conversations hold `history`; `fetched` records every fetch. */
async function harness(history: Record<string, Sent[]>, ledgerPath: string | null = join(dir, 'seen.json')) {
  const g = new DiscordGateway({ ledgerPath })
  const got: InboundMessage[] = []
  const fetched: Array<[string, string, number]> = []
  const outages: Array<[number, LateReport | undefined]> = []
  g.onMessage(async m => { got.push(m) })
  g.backfillTargets = () => Object.keys(history)
  g.onReconnectAfterOutage = (gap, late) => { outages.push([gap, late]) }
  ;(g as any).fetchTextChannel = async (id: string) => ({
    messages: { fetch: async ({ after, limit }: { after: string; limit: number }) => {
      fetched.push([id, after, limit])
      return new Map((history[id] ?? []).filter(m => BigInt(m.id) > BigInt(after)).map(m => [m.id, raw(m)]))
    } },
  })
  const { client } = await (g as any).open() as { client: Client }
  void g.start('test-token')
  while (client.listenerCount(Events.ShardReady) === 0) await Bun.sleep(0)
  open.push(client)
  return {
    g, got, fetched, outages, client,
    ready: async () => { client.emit(Events.ShardReady, 0, new Set()); await Bun.sleep(20) },
    resume: async () => { client.emit(Events.ShardResume, 0, 3); await Bun.sleep(20) },
    live: async (m: Sent) => { client.emit('messageCreate', raw(m) as any); await Bun.sleep(5) },
  }
}

describe('a ready that follows a gap', () => {
  test('the first ready of a daemon with no earlier run fetches nothing', async () => {
    const h = await harness({ C1: [{ id: idAt(T0 + 99000, 1), channelId: 'C1' }] })
    await h.ready()
    expect(h.fetched).toEqual([])
    expect(await h.g.bootBackfill.done).toBeNull()
  })

  test('a message fetched again is reported as seen in its conversation, as a live one is', async () => {
    const [a, b] = [idAt(T0 + 97000, 1), idAt(T0 + 98000, 2)]
    const h = await harness({ C1: [{ id: b, channelId: 'C1' }, { id: a, channelId: 'C1' }] })
    const seen: Array<Array<string | undefined>> = []
    h.g.onMessageSeen((t, id, who) => seen.push([t, id, who]))
    await h.ready()
    h.client.emit(Events.ShardReconnecting, 0)
    await h.ready()
    expect(seen).toEqual([['C1', a, 'U-PERSON'], ['C1', b, 'U-PERSON']])
  })

  test('a second ready, a fresh identify, fetches the conversations and hands each missed message on as late, oldest first', async () => {
    const [a, b] = [idAt(T0 + 97000, 1), idAt(T0 + 98000, 2)]
    const h = await harness({ C1: [{ id: b, channelId: 'C1' }, { id: a, channelId: 'C1' }] })
    await h.ready()
    h.client.emit(Events.ShardReconnecting, 0)
    await h.ready()
    expect(h.got.map(m => [m.id, m.late])).toEqual([[a, true], [b, true]])
  })

  test('a message seen live is no different from one that came before: only its own conversation\'s later ones are fetched', async () => {
    const seen = idAt(T0 + 97000, 1), missed = idAt(T0 + 98000, 2)
    const h = await harness({ C1: [{ id: seen, channelId: 'C1' }, { id: missed, channelId: 'C1' }] })
    await h.ready()
    await h.live({ id: seen, channelId: 'C1' })
    await h.ready()
    expect(h.got.map(m => [m.id, m.late])).toEqual([[seen, undefined], [missed, true]])
    expect(h.fetched.at(-1)![1]).toBe(seen)
  })

  test('a message the live stream delivers after its replay is not delivered twice', async () => {
    const m = idAt(T0 + 99000, 1)
    const h = await harness({ C1: [{ id: m, channelId: 'C1' }] })
    await h.ready()
    await h.ready()
    await h.live({ id: m, channelId: 'C1' })
    expect(h.got.map(x => x.id)).toEqual([m])
  })

  test('a resume replays the gap itself, so nothing is fetched', async () => {
    const h = await harness({ C1: [{ id: idAt(T0 + 99000, 1), channelId: 'C1' }] })
    await h.ready()
    h.client.emit(Events.ShardReconnecting, 0)
    await h.resume()
    expect(h.fetched).toEqual([])
    expect(h.got).toEqual([])
  })

  test('a bot\'s message is not replayed', async () => {
    const h = await harness({ C1: [{ id: idAt(T0 + 98000, 1), channelId: 'C1', bot: true }, { id: idAt(T0 + 99000, 2), channelId: 'C1' }] })
    await h.ready()
    await h.ready()
    expect(h.got.map(m => m.isBot)).toEqual([false])
  })

  test('the caps hold through the gateway: fifty per conversation, the rest counted', async () => {
    const many = Array.from({ length: BACKFILL_CAP + 4 }, (_, i) => ({ id: idAt(T0 + 40_000 + i * 100, i), channelId: 'C1' }))
    const h = await harness({ C1: many })
    await h.ready()
    await h.ready()
    expect(h.got).toHaveLength(BACKFILL_CAP)
  })

  test('a conversation that only the ledger knows (a DM) is fetched too', async () => {
    const seen = idAt(T0 + 1, 1), missed = idAt(T0 + 2, 2)
    const h = await harness({})
    await h.live({ id: seen, channelId: 'D1', dm: true })
    ;(h.g as any).fetchTextChannel = async (id: string) => ({ messages: { fetch: async () => new Map(id === 'D1' ? [[missed, raw({ id: missed, channelId: 'D1' })]] : []) } })
    await h.ready()
    await h.ready()
    expect(h.got.map(m => [m.id, m.late])).toEqual([[seen, undefined], [missed, true]])
  })
})

describe('the ledger keeps only the conversations hydra listens in', () => {
  test('a message in a channel hydra does not listen in is not kept, so it is never fetched again; a DM is kept', async () => {
    const h = await harness({ C1: [] })
    await h.live({ id: idAt(T0 + 1, 1), channelId: 'ELSEWHERE' })
    await h.live({ id: idAt(T0 + 2, 2), channelId: 'D1', dm: true })
    expect((h.g as any).gap.ledger.channels().sort()).toEqual(['D1'])
  })
})

describe('the outage report', () => {
  test('a long outage says how many were replayed and how many were left', async () => {
    const many = Array.from({ length: BACKFILL_CAP + 2 }, (_, i) => ({ id: idAt(T0 + 40_000 + i * 100, i), channelId: 'C1' }))
    const h = await harness({ C1: many })
    await h.ready()
    ;(h.g as any).health.markDisconnected(Date.now() - 30 * 60_000)
    h.client.emit(Events.ShardReconnecting, 0)
    await h.ready()
    expect(h.outages).toHaveLength(1)
    expect(h.outages[0]![0]).toBeGreaterThanOrEqual(30 * 60_000)
    expect(h.outages[0]![1]).toEqual({ replayed: BACKFILL_CAP, notRun: 0, lost: 0, overCap: 2, tooLong: false })
  })

  test('a machine that slept hears of the drop on waking: the outage is measured from the last good moment, not from that event', async () => {
    const h = await harness({ C1: [{ id: idAt(T0 + 50, 1), channelId: 'C1' }] })
    await h.ready()
    ;(h.g as any).gap.ledger.aliveAt = Date.now() - 25 * 60_000
    h.client.emit(Events.ShardReconnecting, 0)
    await h.ready()
    expect(h.outages).toHaveLength(1)
    expect(h.outages[0]![0]).toBeGreaterThanOrEqual(25 * 60_000)
  })

  test('a short gap that left messages behind is still reported, with what was left', async () => {
    const many = Array.from({ length: BACKFILL_CAP + 3 }, (_, i) => ({ id: idAt(T0 + 40_000 + i * 100, i), channelId: 'C1' }))
    const h = await harness({ C1: many })
    await h.ready()
    await h.ready()
    expect(h.outages).toHaveLength(1)
    expect(h.outages[0]![1]).toEqual({ replayed: BACKFILL_CAP, notRun: 0, lost: 0, overCap: 3, tooLong: false })
  })

  test('a reconnect with no recorded disconnect is not an outage, but its messages are still replayed', async () => {
    const h = await harness({ C1: [{ id: idAt(T0 + 99000, 1), channelId: 'C1' }] })
    await h.ready()
    await h.ready()
    expect(h.outages).toEqual([])
    expect(h.got).toHaveLength(1)
  })
})

describe('the boot fill waits for the sessions', () => {
  test('a restarted daemon fetches its downtime only once released, after auto-recovery has revived the sessions', async () => {
    const path = join(dir, 'seen.json')
    const before = await harness({ C1: [] }, path)
    await before.live({ id: idAt(T0 + 500, 1), channelId: 'C1' })
    before.client.destroy()
    const missed = idAt(T0 + 99000, 2)
    const after = await harness({ C1: [{ id: missed, channelId: 'C1' }] }, path)
    await after.ready()
    expect(after.fetched).toEqual([])
    expect(after.got).toEqual([])
    after.g.bootBackfill.release()
    await Bun.sleep(20)
    expect(after.got.map(m => m.id)).toEqual([missed])
  })
})

describe('a live message during the boot fill', () => {
  test('is not delivered a second time by the next boot, when the daemon exits before the fill ends', async () => {
    const path = join(dir, 'seen.json')
    const before = await harness({ C1: [] }, path)
    await before.live({ id: idAt(T0 + 500, 1), channelId: 'C1' })
    before.client.destroy()
    const live = idAt(T0 + 50_000, 2)
    const history = { C1: [{ id: live, channelId: 'C1' }] }
    const second = await harness(history, path)
    await second.ready() // the boot hold keeps the fill waiting
    await second.live({ id: live, channelId: 'C1' })
    expect(second.got.map(m => m.id)).toEqual([live])
    second.client.destroy() // the process exits mid-hold
    const third = await harness(history, path)
    third.g.bootBackfill.release()
    await third.ready()
    expect(third.got).toEqual([])
  })
})

describe('a replay that fails', () => {
  test('is told after a short drop too, as lost', async () => {
    const h = await harness({ C1: [{ id: idAt(T0 + 99000, 1), channelId: 'C1' }] })
    h.g.onMessage(async () => { throw new Error('handler down') })
    await h.ready()
    await h.ready()
    expect(h.outages).toHaveLength(1)
    expect(h.outages[0]![1]).toEqual({ replayed: 0, notRun: 0, lost: 1, overCap: 0, tooLong: false })
  })
})

describe('a fill that fails', () => {
  test('is logged, settles the boot report with nothing, and the next ready still fills', async () => {
    const m = idAt(T0 + 5, 1)
    const h = await harness({ C1: [{ id: m, channelId: 'C1' }] })
    let broken = true
    h.g.backfillTargets = () => { if (broken) throw new Error('config unreadable'); return ['C1'] }
    await h.ready()
    await h.ready()
    expect(h.got).toEqual([])
    broken = false
    await h.ready()
    expect(h.got.map(x => x.id)).toEqual([m])
  })

  test('two readys close together fill one after the other, and no message is handed on twice', async () => {
    const m = idAt(T0 + 5, 1)
    const h = await harness({ C1: [{ id: m, channelId: 'C1' }] })
    let inFlight = 0, most = 0
    ;(h.g as any).fetchTextChannel = async () => ({ messages: { fetch: async () => {
      most = Math.max(most, ++inFlight)
      await Bun.sleep(15)
      inFlight--
      return new Map([[m, raw({ id: m, channelId: 'C1' })]])
    } } })
    await h.ready()
    h.client.emit(Events.ShardReady, 0, new Set())
    h.client.emit(Events.ShardReady, 0, new Set())
    await Bun.sleep(80)
    expect(most).toBe(1)
    expect(h.got.map(x => x.id)).toEqual([m])
  })

  test('a failed fill at boot still settles the boot report, so the boot recovery DM is not left waiting', async () => {
    const path = join(dir, 'seen.json')
    const before = await harness({ C1: [] }, path)
    await before.live({ id: idAt(T0 + 1, 1), channelId: 'C1' })
    before.client.destroy()
    const after = await harness({}, path)
    after.g.backfillTargets = () => { throw new Error('config unreadable') }
    after.g.bootBackfill.release()
    await after.ready()
    expect(await Promise.race([after.g.bootBackfill.done, Bun.sleep(200).then(() => 'hung')])).toBeNull()
  })
})

describe('a daemon restart', () => {
  test('the ids it saw before it stopped anchor a backfill of its downtime, reported at boot', async () => {
    const path = join(dir, 'seen.json')
    const before = await harness({ C1: [] }, path)
    await before.live({ id: idAt(T0 + 500, 1), channelId: 'C1' })
    before.client.destroy()
    const missed = idAt(T0 + 99000, 2)
    const after = await harness({ C1: [{ id: missed, channelId: 'C1' }] }, path)
    after.g.bootBackfill.release()
    await after.ready()
    expect(after.got.map(m => [m.id, m.late])).toEqual([[missed, true]])
    expect(await after.g.bootBackfill.done).toEqual({ replayed: 1, notRun: 0, lost: 0, overCap: 0, tooLong: false })
  })
})
