import { appOfEntry, TOP_LEVEL, unscopeKey } from '../../shared/slack-conversation.js'
import type { ConversationDeps, ConversationEntry } from './conversation-types.js'
import { isDm, routedChannels, unresolvedPlaces } from './places.js'
import { TS_RE, cmpTs, dayBefore, scoped } from './entries.js'

/** The time of a tag in a store that kept none: older than any. */
const UNKNOWN_TS = '0.000000'
/** How many channels no rule names catch-up reads for an app, the ones it was tagged in most recently: the bound on the extra history reads. */
export const TAGGED_CHANNELS_MAX = 20

/**
 * How many heard messages one channel remembers once a pass is over. They go back to the oldest place a read there starts: the last pass as a rule,
 * but a day or more where a message has been owed that long, or a thread can't be read because the operator's token is refused.
 */
export const HEARD_KEEP = 5000

/** The messages heard in a channel. `upTo`: all up to here count as heard, because the list was full and the ones it held there were let go. */
type Heard = { upTo?: string; ts: Set<string> }
type StoredHeard = { upTo?: string; ts: string[] }

/** What cursors need of the table: where a write is persisted, each app's live config, and the conversations held. */
export type CursorsHost = {
  deps: Pick<ConversationDeps, 'config'>
  persist(): void
  list(): ConversationEntry[]
  /** A channel's list of heard messages was full: one lost up to `upTo` is not looked for any more. */
  heardFull(channel: string, upTo: string, app?: string): void
}

/**
 * The persisted fields of the store this owns, in the order the store writes them. `channelCursors` is for an older build alone, in the meaning
 * it had there (the newest message heard); `readCursors` is the cursor. A store without `readCursors` was last written by such a build.
 */
export type CursorsSnapshot = { channelCursors: Record<string, string>; taggedIn: Record<string, string>; readCursors: Record<string, string>; heard: Record<string, StoredHeard> }
/** A store's fields as read: any may be missing (an older build's) or damaged. */
export type StoredCursors = { channelCursors?: Record<string, string>; taggedIn?: unknown; readCursors?: unknown; heard?: unknown }

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const isTs = (v: unknown): v is string => typeof v === 'string' && TS_RE.test(v)
const newer = (a: string, b: string | undefined): string => !b || cmpTs(a, b) > 0 ? a : b
const older = (a: string, b: string): string => cmpTs(a, b) < 0 ? a : b

/**
 * Where Slack has been read, per channel: the one owner of the cursor of each scoped channel key, the channels where an app was tagged
 * (a tagged channel and its cursor are forgotten together), and the messages heard that a read may bring back.
 * Reading and hearing are kept apart. Only a finished read moves a cursor: the live stream loses messages out of order, so one heard says
 * nothing of those before it. What was heard is remembered by its ts instead, so reading it again does nothing twice.
 */
export class Cursors {
  private readonly readCursors: Record<string, string> = {}
  /** Scoped channel key to the ts of the last tag of the app there. Not the channel cursor, which means "last read": a quiet channel read in full moves it to now. */
  private readonly taggedIn = new Map<string, string>()
  /** Scoped keys of channels catch-up was last refused: nothing can be found there, so a full list is said only once one can be read. */
  private readonly unreadable = new Set<string>()
  /** Scoped channel key to the ts of every message handled there, live or by a pass, that a later read may bring back (not every one passed over: `Intake.handle` says which). */
  private readonly heard = new Map<string, Heard>()
  /** Scoped channel key to how many of those the pass now going on read itself. */
  private readonly readByPass = new Map<string, number>()

  constructor(private readonly host: CursorsHost) {}

  /**
   * Reads the store's fields. `taggedIn` is keys alone (an older store, their time unknown) or key to ts. A damaged one is left out where it cannot be read, the rest loads.
   * False when an older build wrote the store last: its cursors are then where this one starts, and what the store says of each conversation's reading is out of date.
   */
  load({ channelCursors, taggedIn, readCursors, heard }: StoredCursors): boolean {
    const current = isRecord(readCursors)
    if (current) { for (const [k, v] of Object.entries(readCursors)) if (isTs(v)) this.readCursors[k] = v }
    else Object.assign(this.readCursors, channelCursors ?? {})
    if (current && isRecord(heard)) for (const [k, v] of Object.entries(heard)) if (isRecord(v) && Array.isArray(v.ts)) this.heard.set(k, { ...(isTs(v.upTo) && { upTo: v.upTo }), ts: new Set(v.ts.filter(isTs)) })
    if (Array.isArray(taggedIn)) for (const k of taggedIn) { if (typeof k === "string") this.taggedIn.set(k, UNKNOWN_TS) }
    else if (isRecord(taggedIn)) for (const [k, v] of Object.entries(taggedIn)) if (isTs(v)) this.taggedIn.set(k, v)
    return current
  }

  /** What the store keeps of them. */
  snapshot(): CursorsSnapshot {
    const newestHeard = Object.fromEntries(Object.entries(this.readCursors).map(([k, c]) => [k, [...this.heard.get(k)?.ts ?? []].reduce((a, ts) => newer(ts, a), c)]))
    return { channelCursors: newestHeard, taggedIn: Object.fromEntries(this.taggedIn), readCursors: { ...this.readCursors }, heard: Object.fromEntries([...this.heard].map(([k, h]) => [k, { ...(h.upTo && { upTo: h.upTo }), ts: [...h.ts] }])) }
  }

  /** The channel's history has been read up to here; where a catch-up scan starts. */
  channelCursor(channel: string, app?: string): string | undefined { return this.readCursors[scoped(app, channel)] }

  /** The channel is first heard of: catch-up reads it from `ts` on. Kept as it is where there is a cursor. */
  start(channel: string, ts: string, app?: string): void { if (!this.channelCursor(channel, app)) this.moveTo(channel, ts, app) }

  /** A read got to `ts` with nothing left unread before it. Cursors are kept per app: the app `default`'s under the bare channel id, as they always were, any other's under `<app>:<channel>`. */
  moveTo(channel: string, ts: string, app?: string): void {
    const key = scoped(app, channel)
    // Readable again: what a list that filled up meanwhile will not find is said now.
    const upTo = this.heard.get(key)?.upTo
    if (this.unreadable.delete(key) && upTo) this.host.heardFull(channel, upTo, app)
    const cur = this.readCursors[key]
    if (!cur || cmpTs(ts, cur) > 0) { this.readCursors[key] = ts; this.host.persist() }
  }

  /** Slack refused to let a channel be read. */
  noteUnreadable(channel: string, app?: string): void { this.unreadable.add(scoped(app, channel)) }

  /** A message was handled (which ones count: `Intake.handle`). Kept only where a read may bring it back: a channel with a cursor or a conversation in it, or a DM with the bot (`botDm`), which is read back a day once it has one. `reread`: a pass read it. */
  noteHeard(channel: string, ts: string, app?: string, { botDm = false, reread = false } = {}): void {
    const key = scoped(app, channel)
    if (!botDm && !this.readCursors[key] && !this.conversationsIn(key).length) return
    const h: Heard = this.heard.get(key) ?? { ts: new Set() }
    if (h.ts.has(ts)) return
    h.ts.add(ts)
    this.heard.set(key, h)
    if (reread) this.readByPass.set(key, (this.readByPass.get(key) ?? 0) + 1)
    this.host.persist()
  }
  /**
   * An app's pass is over: a list still too long loses its oldest. One let go could be handled twice if it were read again, so nothing up to it is.
   * A lost one among them stays lost, and that is said. What this pass read itself does not count until the next is over: a channel's cursor passes the replies one pass read only in the next, and then they are forgotten (`pruneHeard`).
   */
  trimHeard(app?: string): void {
    for (const [key, h] of this.heard) {
      const { app: of, rest: channel } = unscopeKey(key)
      if (appOfEntry({ app: of }) !== appOfEntry({ app })) continue
      const read = this.readByPass.get(key) ?? 0
      this.readByPass.delete(key)
      if (h.ts.size - read <= HEARD_KEEP) continue
      const gone = [...h.ts].sort(cmpTs).slice(0, h.ts.size - HEARD_KEEP)
      for (const ts of gone) h.ts.delete(ts)
      h.upTo = newer(gone[gone.length - 1], h.upTo)
      if (!this.unreadable.has(key)) this.host.heardFull(channel, h.upTo, app)
      this.host.persist()
    }
  }
  /** The newest message heard in a channel. A read asked for after it was heard covers it, so one that finds nothing new has read at least that far. */
  newestHeard(channel: string, app?: string): string | undefined { return [...this.heard.get(scoped(app, channel))?.ts ?? []].reduce<string | undefined>((a, ts) => newer(ts, a), undefined) }
  wasHeard(channel: string, ts: string, app?: string): boolean {
    const h = this.heard.get(scoped(app, channel))
    return !!h && (h.ts.has(ts) || (h.upTo !== undefined && cmpTs(ts, h.upTo) <= 0))
  }

  private conversationsIn(key: string): ConversationEntry[] { return this.host.list().filter(e => scoped(e.app, e.channel) === key) }

  /** Forgets the heard messages of an app (all apps when none is given) that no read will bring back: those before every place a read of their channel starts (its cursor, each conversation's, the oldest message owed). A thread's first message comes back with every read of it, so it is kept. */
  pruneHeard(now: number, only?: string): void {
    for (const [key, h] of this.heard) {
      const { app, rest: channel } = unscopeKey(key)
      if (only !== undefined && appOfEntry({ app }) !== only) continue
      const here = this.conversationsIn(key)
      const cursor = this.readCursors[key]
      const starts = [...(cursor ? [cursor] : isDm(channel) ? [dayBefore(now)] : []), ...here.flatMap(e => [...(e.threadTs === TOP_LEVEL ? [] : [e.cursor]), ...(e.owed?.slice(0, 1) ?? [])])]
      const roots = new Set(here.map(e => e.threadTs))
      const from = starts.length ? starts.reduce(older) : undefined
      const gone = [...h.ts].filter(ts => !roots.has(ts) && (!from || cmpTs(ts, from) < 0))
      const passed = h.upTo !== undefined && (!from || cmpTs(h.upTo, from) < 0)
      if (!gone.length && !passed) continue
      for (const ts of gone) h.ts.delete(ts)
      if (passed) delete h.upTo
      if (!h.ts.size && !h.upTo) this.heard.delete(key)
      this.host.persist()
    }
  }

  /** A tag of this app was heard in `channel`: its time is kept if it is the newest. */
  noteTagged(channel: string, ts: string, app?: string): void {
    const key = scoped(app, channel)
    const last = this.taggedIn.get(key)
    if (!last || cmpTs(ts, last) > 0) { this.taggedIn.set(key, ts); this.host.persist() }
  }

  /**
   * The channels no rule names where this app was tagged, the most recent `TAGGED_CHANNELS_MAX`: catch-up reads them too, so a tag of
   * the app missed while it was down gets the fate a live one would. A channel is known only by a tag heard in it: one never heard live is not read.
   */
  taggedChannels(app?: string): string[] {
    const id = appOfEntry({ app })
    const routed = new Set(routedChannels(this.host.deps.config(app)))
    return [...this.taggedIn]
      .flatMap(([k, ts]) => { const u = unscopeKey(k); return appOfEntry(u) === id && !routed.has(u.rest) ? [{ channel: u.rest, ts }] : [] })
      .sort((a, b) => cmpTs(b.ts, a.ts)).slice(0, TAGGED_CHANNELS_MAX).map(x => x.channel)
  }

  /** Forgets the tagged channels no rule names beyond the newest `TAGGED_CHANNELS_MAX` per app, and their cursors, so the store stays bounded. An app not connected is left alone: its routed channels cannot be told apart now. */
  pruneTagged(): void {
    for (const key of [...this.taggedIn.keys()]) {
      const { app, rest: ch } = unscopeKey(key)
      const cfg = this.host.deps.config(app)
      if (!cfg || routedChannels(cfg).includes(ch) || this.taggedChannels(app).includes(ch)) continue
      this.taggedIn.delete(key)
      delete this.readCursors[key]
      this.host.persist()
    }
  }

  /**
   * Forgets the cursor of a channel catch-up no longer reads (taken out of hydra.toml, or renamed in Slack before hydra.toml was; no tag of the app there): put back, it is read from then on, not from
   * where it was left. Not while the channel's name is unknown and a `#name` in hydra.toml is unresolved: it may be that one.
   */
  pruneUnread(app?: string): void {
    const cfg = this.host.deps.config(app)
    if (!cfg) return
    const read = new Set([...routedChannels(cfg), ...this.taggedChannels(app)]), unresolved = unresolvedPlaces(cfg).length > 0
    for (const key of Object.keys(this.readCursors)) {
      const { app: of, rest: ch } = unscopeKey(key)
      if (appOfEntry({ app: of }) !== appOfEntry({ app }) || isDm(ch) || read.has(ch) || (unresolved && !cfg.directory.nameOf(ch))) continue
      delete this.readCursors[key]
      this.host.persist()
    }
  }

  /** The DM conversations an app knows of: catch-up scans their history, since no config lists them. A DM channel belongs to one app's bot. A DM with a person is not one: its history is not the bot's to read. */
  dmChannels(app?: string): string[] {
    const id = appOfEntry({ app })
    const cursors = Object.keys(this.readCursors).flatMap(k => { const u = unscopeKey(k); return appOfEntry(u) === id ? [u.rest] : [] })
    const cfg = this.host.deps.config(app)
    const bots = (c: string) => !cfg?.directory.otherPartyOf || cfg.directory.otherPartyOf(c) === 'bot'
    return [...new Set([...this.host.list().filter(e => appOfEntry(e) === id).map(e => e.channel), ...cursors].filter(c => isDm(c) && bots(c)))]
  }

  /** Forget DM conversations quiet for longer than the idle expiry: catch-up stops scanning them. The next DM brings one back. */
  pruneDmCursors(now: number, idleMs: number): void {
    const floor = `${Math.floor((now - idleMs) / 1000)}.000000`
    for (const [key, ts] of Object.entries(this.readCursors)) {
      const { app, rest: ch } = unscopeKey(key)
      if (isDm(ch) && cmpTs(ts, floor) < 0 && !this.host.list().some(e => e.channel === ch && appOfEntry(e) === appOfEntry({ app }))) { delete this.readCursors[key]; this.host.persist() }
    }
  }
}
