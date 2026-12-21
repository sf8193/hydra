// What Discord's gateway lost while this daemon was not listening, fetched again.
// Discord replays a gap only to a session that RESUMEs. After a sleep, a long network drop or a daemon restart the socket
// identifies afresh, and every message sent meanwhile never arrives. The ledger remembers what was seen; `backfillGap`
// asks Discord for the rest. A leaf: no discord.js, no daemon.

import type { InboundOutcome } from './gateway.js'
import { readFileSync, renameSync, statSync, writeFileSync } from 'fs'
import { nowMs } from '../shared/clock.js'

/** A gap longer than this is not replayed at all: a day-old message is no longer a live instruction. */
export const BACKFILL_MAX_AGE_MS = 24 * 3_600_000
/** Messages replayed per conversation: the newest ones, oldest first among them. The older ones are counted, not replayed. */
export const BACKFILL_CAP = 50
/** Discord's page size for "messages after": the most one fetch can return. */
export const BACKFILL_FETCH_LIMIT = 100
/** One replay may take this long before the fill moves on: a hung handler must not hold every later fill and the boot report. */
export const REPLAY_TIMEOUT_MS = 30_000

const DISCORD_EPOCH_MS = 1_420_070_400_000
/** Delivered ids remembered for dedupe; far more than a gap's worth. */
const REMEMBERED_IDS = 5000
/** Silence longer than this between two proofs of life is a stall (a sleep, a frozen loop), not a quiet channel. */
export const STALL_MS = 90_000
/** A stall followed by this long of steady proofs of life, with no reconnect, was survived by the socket: nothing was lost. */
const STALL_FORGOTTEN_MS = 5 * 60_000
const PERSIST_EVERY_MS = 10_000
/** A conversation with no seen message is fetched from this long before the gap began: the daemon's clock and Discord's differ a little. */
const SKEW_MS = 60_000
/** Pages of a conversation fetched per gap: past this the rest are left (a thousand messages while away). */
const MAX_PAGES = 10
/** A heartbeat this much newer than the ledger file's last write was kept by another build: this one rewrites the file at least every 30 s while it beats. */
const OTHER_BUILD_MS = 2 * 60_000

/** The smallest message id created at `ms`: an id is a snowflake, its upper bits the creation time. A clock before Discord's epoch gives 0. */
export const snowflakeAt = (ms: number): string => String(BigInt(Math.max(0, Math.floor(ms - DISCORD_EPOCH_MS))) << 22n)

const newer = (a: string, b: string): boolean => BigInt(a) > BigInt(b)

/** `holding`: a fill was open when this was written. `live`: ids the live stream delivered while it was open, which the saved ids do not yet cover. */
type Stored = { ids: Record<string, string>; aliveAt: number; holding?: boolean; live?: string[] }

/**
 * Which messages this daemon has taken in, per conversation, and since when it last proved the connection alive.
 * One `claim` per message, live or replayed: whichever comes second finds it taken, so no message is delivered twice.
 * Two records of the last seen id: `ids` in memory, and `saved` on disk. They agree except while a gap is open, when the
 * live stream moves only `ids` (a crash must not hide the gap behind a newer id) and the fill moves `saved`, one message
 * at a time and before the message is delivered, so a crash mid-fill delivers nothing twice. A live message delivered while the gap
 * is open is saved by id too (`live`), so after a crash the fill finds it taken.
 */
export class SeenLedger {
  private ids = new Map<string, string>()
  private saved = new Map<string, string>()
  private taken = new Set<string>()
  private aliveAt: number
  private stallFrom: number | null = null
  private stallSeenAt = 0
  private lastPersist = 0
  /** A gap is open until `settled`. */
  private holding: boolean
  /** Ids the live stream delivered while the gap is open. */
  private live = new Set<string>()
  /** The saved ids are exactly where a fill stopped (a crash mid-fill), not a floor: nothing may move them up. */
  private exact = false
  /** Clock skew allowed before the gap's start; none when the start is a heartbeat, which is the moment itself. */
  private skewMs = SKEW_MS
  /** True when this ledger was read from a file: a daemon restart, whose downtime is a gap to fill. */
  readonly restored: boolean

  /** `beatPath`: the watchdog's heartbeat, which a build that wrote no ledger (before this one landed, or after a revert) still wrote. */
  constructor(private readonly path: string | null, private readonly now: () => number = nowMs, beatPath: string | null = null) {
    const stored = path ? readStored(path) : null
    this.restored = stored !== null
    this.holding = stored !== null
    this.exact = stored?.holding === true
    // A heartbeat well after the file's last write means another build ran since (a revert, then this one again): its messages were delivered,
    // so the gap starts at its last beat and the saved ids, stale, anchor nothing. Otherwise the file is the truth, a stall it recorded included.
    const beat = lastBeat(beatPath)
    const otherBuild = stored !== null && beat - writtenAt(path) > OTHER_BUILD_MS
    if (otherBuild) { this.exact = false; this.skewMs = 0 }
    this.aliveAt = stored ? (otherBuild ? beat : stored.aliveAt) : now()
    for (const id of stored?.live ?? []) { this.taken.add(id); this.live.add(id) }
    if (stored) for (const [channel, id] of Object.entries(stored.ids)) { this.ids.set(channel, id); this.saved.set(channel, id) }
  }

  /** Takes a message in. False: it was taken already (by the live stream or a replay), so it is not delivered again. */
  claim(channelId: string, id: string): boolean {
    if (this.taken.has(id)) return false
    this.taken.add(id)
    if (this.taken.size > REMEMBERED_IDS) this.taken.delete(this.taken.values().next().value!)
    advance(this.ids, channelId, id)
    if (!this.holding) {
      advance(this.saved, channelId, id)
      this.persist(true)
    }
    return true
  }

  /** A live message: taken like any, and while a gap is open its id is saved at once, because the saved anchors do not cover it. */
  claimLive(channelId: string, id: string): boolean {
    const fresh = this.claim(channelId, id)
    if (fresh && this.holding) { this.live.add(id); this.persist(true) }
    return fresh
  }

  /** The fill is about to deliver (or pass over) this message: it is the last seen in its conversation, on disk, before anything else happens to it. */
  passed(channelId: string, id: string): void {
    advance(this.saved, channelId, id)
    this.persist(true)
  }

  /** The connection is proven alive. A long silence before it is a stall: the gap began at the last proof of life. */
  alive(): void {
    const t = this.now()
    if (this.stallFrom === null && t - this.aliveAt > STALL_MS) { this.stallFrom = this.aliveAt; this.stallSeenAt = t }
    else if (this.stallFrom !== null && t - this.stallSeenAt > STALL_FORGOTTEN_MS) this.stallFrom = null
    this.aliveAt = t
    this.persist(false)
  }

  /** When the daemon last knew it was hearing everything. */
  gapFrom(): number { return this.stallFrom ?? this.aliveAt }

  /** A fresh identify: the gap is open until `settled`. */
  open(): void {
    this.holding = true
    // Written now: the heartbeat was written at the reconnect, and a file that lags it reads as another build's after an exit.
    this.persist(true)
  }

  /** The gap is filled (or given up): what the live stream saw meanwhile is saved, and the next gap is measured from here. */
  settled(): void {
    this.stallFrom = null
    this.holding = false
    this.exact = false
    this.live.clear()
    for (const [channel, id] of this.ids) advance(this.saved, channel, id)
    this.persist(true)
  }

  /** Conversations a message has been seen in. */
  channels(): string[] {
    const floor = snowflakeAt(this.now() - BACKFILL_MAX_AGE_MS)
    for (const [channel, id] of this.ids) if (!newer(id, floor)) this.ids.delete(channel)
    return [...this.ids.keys()]
  }

  /** Where to fetch from in one conversation: after its last saved message, else after the gap began; never before the age bound. */
  after(channelId: string, gapFrom: number): string {
    const floor = snowflakeAt(this.now() - BACKFILL_MAX_AGE_MS)
    const gapStart = snowflakeAt(gapFrom - this.skewMs)
    // Before the gap began every message was delivered live, so an older saved id is only a stale anchor (the file may predate a revert).
    const saved = this.saved.get(channelId)
    const start = saved === undefined ? gapStart : this.exact || newer(saved, gapStart) ? saved : gapStart
    return newer(floor, start) ? floor : start
  }

  /** Nothing before now in this conversation is replayed: a gap too long to fill must not be filled by the next one. */
  skipAll(channelIds: Iterable<string>): void {
    const id = snowflakeAt(this.now())
    for (const channel of channelIds) { advance(this.ids, channel, id); advance(this.saved, channel, id) }
    this.persist(true)
  }

  private persist(force: boolean): void {
    if (!this.path) return
    const t = this.now()
    if (!force && t - this.lastPersist < PERSIST_EVERY_MS) return
    this.lastPersist = t
    // Ids older than the age bound can never anchor a fetch.
    const floor = snowflakeAt(t - BACKFILL_MAX_AGE_MS)
    const ids: Record<string, string> = {}
    for (const [channel, id] of this.saved) if (newer(id, floor)) ids[channel] = id
    const body: Stored = { ids, aliveAt: this.gapFrom(), ...(this.holding && { holding: true, live: [...this.live] }) }
    const tmp = `${this.path}.tmp`
    try {
      writeFileSync(tmp, JSON.stringify(body))
      renameSync(tmp, this.path)
    } catch (err) {
      process.stderr.write(`discord gateway: seen-ledger write failed: ${err}\n`)
    }
  }
}

function advance(into: Map<string, string>, channel: string, id: string): void {
  const last = into.get(channel)
  if (!last || newer(id, last)) into.set(channel, id)
}

/** The file may be absent (first run, or an older build wrote none) or hold something else: either way there is nothing to restore. */
function readStored(path: string): Stored | null {
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<Stored>
    if (typeof raw.aliveAt !== 'number' || !Number.isFinite(raw.aliveAt) || !raw.ids || typeof raw.ids !== 'object') return null
    const ids: Record<string, string> = {}
    for (const [channel, id] of Object.entries(raw.ids)) if (typeof id === 'string' && /^\d+$/.test(id)) ids[channel] = id
    const live = Array.isArray(raw.live) ? raw.live.filter((id): id is string => typeof id === 'string' && /^\d+$/.test(id)) : []
    return { ids, aliveAt: raw.aliveAt, holding: raw.holding === true, live }
  } catch {
    return null
  }
}

/** When the ledger file was last written, in ms; 0 if there is none. */
function writtenAt(path: string | null): number {
  try { return path ? statSync(path).mtimeMs : 0 } catch { return 0 }
}

/** When the heartbeat file was last written, in ms; 0 if there is none. */
function lastBeat(path: string | null): number {
  if (!path) return 0
  try {
    const t = Number(readFileSync(path, 'utf8').trim())
    return Number.isFinite(t) ? t : 0
  } catch {
    return 0
  }
}

/** `overCap`: the older messages left behind. `tooLong`: the gap was longer than the age bound, so nothing was fetched. */
export type BackfillResult = { replayed: number; notRun: number; lost: number; overCap: number; failed: number; tooLong: boolean }

export type BackfillDeps<M extends { id: string; author: { bot: boolean } }> = {
  ledger: SeenLedger
  /** When the connection was last known good: where a conversation with no seen message starts. */
  gapFrom: number
  /** Every conversation hydra listens in. */
  channels: string[]
  /** Up to `limit` messages of the conversation after `after`, in any order; a full page means there may be more. */
  fetchAfter: (channelId: string, after: string, limit: number) => Promise<M[]>
  /** Hands one message to the daemon's inbound path, marked late. */
  replay: (msg: M) => Promise<InboundOutcome>
  now?: () => number
  replayTimeoutMs?: number
}

/**
 * Replays what the conversations received after the ledger last saw them: the newest `BACKFILL_CAP` of each, oldest first.
 * A bot's message, hydra's own included, is never replayed. Each message is recorded as passed before it is delivered,
 * so a daemon that dies mid-fill delivers it no second time.
 */
export async function backfillGap<M extends { id: string; author: { bot: boolean } }>(deps: BackfillDeps<M>): Promise<BackfillResult> {
  const out: BackfillResult = { replayed: 0, notRun: 0, lost: 0, overCap: 0, failed: 0, tooLong: false }
  const now = deps.now ?? nowMs
  const conversations = [...new Set(deps.channels)]
  if (now() - deps.gapFrom > BACKFILL_MAX_AGE_MS) {
    deps.ledger.skipAll(conversations)
    return { ...out, tooLong: true }
  }
  // Every start is read before the first await: a live message claimed meanwhile must not move where the gap is fetched from.
  const starts = new Map(conversations.map(c => [c, deps.ledger.after(c, deps.gapFrom)]))
  for (const [channelId, start] of starts) {
    const found: M[] = []
    try {
      let cursor = start
      for (let page = 0; page < MAX_PAGES; page++) {
        const got = await deps.fetchAfter(channelId, cursor, BACKFILL_FETCH_LIMIT)
        found.push(...got)
        if (got.length < BACKFILL_FETCH_LIMIT) break
        cursor = got.reduce((top, m) => (newer(m.id, top) ? m.id : top), cursor)
      }
    } catch (err) {
      out.failed++
      process.stderr.write(`discord gateway: backfill of ${channelId} failed: ${err}\n`)
      continue
    }
    found.sort((a, b) => (newer(a.id, b.id) ? 1 : -1))
    const people = found.filter(m => !m.author.bot)
    const older = new Set(people.slice(0, Math.max(0, people.length - BACKFILL_CAP)).map(m => m.id))
    for (const msg of found) {
      const fresh = deps.ledger.claim(channelId, msg.id)
      deps.ledger.passed(channelId, msg.id)
      if (msg.author.bot || !fresh) continue
      if (older.has(msg.id)) { out.overCap++; continue }
      const outcome = await withTimeout(deps.replay(msg), deps.replayTimeoutMs ?? REPLAY_TIMEOUT_MS).catch(err => {
        process.stderr.write(`discord gateway: replayed message ${msg.id} failed: ${err}\n`)
        return 'lost' as const
      })
      if (outcome === 'not-run') out.notRun++
      else if (outcome === 'lost') out.lost++
      else out.replayed++
    }
  }
  return out
}

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>
  const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`no answer in ${ms} ms`)), ms) })
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer))
}
