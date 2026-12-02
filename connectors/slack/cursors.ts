import { appOfEntry, unscopeKey } from '../../shared/slack-conversation.js'
import type { ConversationDeps, ConversationEntry } from './conversation-types.js'
import { isDm, routedChannels } from './places.js'
import { TS_RE, cmpTs, scoped } from './entries.js'

/** The time of a tag in a store that kept none: older than any. */
const UNKNOWN_TS = '0.000000'
/** How many channels no rule names catch-up reads for an app, the ones it was tagged in most recently: the bound on the extra history reads. */
export const TAGGED_CHANNELS_MAX = 20

/** What cursors need of the table: where a write is persisted, each app's live config, and the conversations held. */
export type CursorsHost = {
  deps: Pick<ConversationDeps, 'config'>
  persist(): void
  list(): ConversationEntry[]
}

/** The two persisted fields of the store this owns, in the order the store writes them. */
export type CursorsSnapshot = { channelCursors: Record<string, string>; taggedIn: Record<string, string> }

/**
 * Where Slack has been read, per channel: the one owner of the cursor of each scoped channel key, the channels where an app was tagged
 * (a tagged channel and its cursor are forgotten together), and the channels a catch-up pass has yet to read.
 */
export class Cursors {
  private readonly channelCursors: Record<string, string> = {}
  /** Scoped channel key to the ts of the last tag of the app there. Not the channel cursor, which means "last read": a quiet channel read in full moves it to now. */
  private readonly taggedIn = new Map<string, string>()
  // Channels a catch-up pass has yet to read. Live events never move these cursors: a cursor moved past a gap the pass
  // has not read would leave that gap unread for good. A pass releases each channel as it finishes reading it.
  private readonly held = new Set<string>()

  constructor(private readonly host: CursorsHost) {}

  /** Reads the store's two fields. `taggedIn` is keys alone (an older store, their time unknown) or key to ts. A damaged one is left out where it cannot be read, the rest loads. */
  load(rawCursors: Record<string, string> | undefined, rawTagged: unknown): void {
    Object.assign(this.channelCursors, rawCursors ?? {})
    if (Array.isArray(rawTagged)) for (const k of rawTagged) { if (typeof k === "string") this.taggedIn.set(k, UNKNOWN_TS) }
    else if (rawTagged && typeof rawTagged === "object") for (const [k, v] of Object.entries(rawTagged)) if (typeof v === "string" && TS_RE.test(v)) this.taggedIn.set(k, v)
  }

  /** What the store keeps of both. */
  snapshot(): CursorsSnapshot { return { channelCursors: { ...this.channelCursors }, taggedIn: Object.fromEntries(this.taggedIn) } }

  /** Newest ts seen in a channel before the current gap; where a catch-up scan starts. */
  channelCursor(channel: string, app?: string): string | undefined { return this.channelCursors[scoped(app, channel)] }

  /** Cursors are kept per app: the app `default`'s under the bare channel id, as they always were, any other's under `<app>:<channel>`. */
  advance(channel: string, ts: string, app?: string): void {
    const key = scoped(app, channel)
    const cur = this.channelCursors[key]
    if (!cur || cmpTs(ts, cur) > 0) { this.channelCursors[key] = ts; this.host.persist() }
  }

  /** While catching up, live events must not move the cursor past the gap being filled. */
  beginCatchUp(channels: string[], app?: string): void { for (const c of channels) this.held.add(scoped(app, c)) }
  endCatchUp(channel: string, newestTs?: string, app?: string): void {
    this.held.delete(scoped(app, channel))
    if (newestTs) this.advance(channel, newestTs, app)
  }
  /** A conversation catch-up has read in full and found empty: its cursor can move at once, whatever the rest of the pass does. */
  markRead(channel: string, ts: string, app?: string): void { this.held.delete(scoped(app, channel)); this.advance(channel, ts, app) }
  isHeld(channel: string, app?: string): boolean { return this.held.has(scoped(app, channel)) }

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
      delete this.channelCursors[key]
      this.host.persist()
    }
  }

  /** The DM conversations an app knows of: catch-up scans their history, since no config lists them. A DM channel belongs to one app's bot. A DM with a person is not one: its history is not the bot's to read. */
  dmChannels(app?: string): string[] {
    const id = appOfEntry({ app })
    const cursors = Object.keys(this.channelCursors).flatMap(k => { const u = unscopeKey(k); return appOfEntry(u) === id ? [u.rest] : [] })
    const cfg = this.host.deps.config(app)
    const bots = (c: string) => !cfg?.directory.otherPartyOf || cfg.directory.otherPartyOf(c) === 'bot'
    return [...new Set([...this.host.list().filter(e => appOfEntry(e) === id).map(e => e.channel), ...cursors].filter(c => isDm(c) && bots(c)))]
  }

  /** Forget DM conversations quiet for longer than the idle expiry: catch-up stops scanning them. The next DM brings one back. */
  pruneDmCursors(now: number, idleMs: number): void {
    const floor = `${Math.floor((now - idleMs) / 1000)}.000000`
    for (const [key, ts] of Object.entries(this.channelCursors)) {
      const { app, rest: ch } = unscopeKey(key)
      if (isDm(ch) && cmpTs(ts, floor) < 0 && !this.host.list().some(e => e.channel === ch && appOfEntry(e) === appOfEntry({ app }))) { delete this.channelCursors[key]; this.host.persist() }
    }
  }
}
