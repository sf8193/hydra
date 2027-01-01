import { readFileSync, existsSync, statSync, readdirSync, rmSync } from 'fs'
import { join } from 'path'
import { STATE_DIR } from '../../infra/config.js'
import { atomicWriteFileSync } from '../../infra/util.js'
import { recordEvent } from '../../infra/events.js'
import { HYDRA_ACTOR } from '../../shared/events.js'
import { DEFAULT_SLACK_APP } from '../../config/types.js'
import { appKey, appName } from './app.js'
import { conversationId, appOfEntry, TOP_LEVEL } from '../../shared/slack-conversation.js'
import { isLive, isSessionThread } from '../../routing/route.js'
import { spelledBare } from '../../shared/target-kind.js'
import { type BoundBy, type SlackActions, SLACK_LIMITS, type ConversationEntry, type ConversationDeps, type BindingEvent, type Removal, type SlackMessageEvent, type SlackReactionEvent, type HandleOutcome, type ReactionOutcome, type LateOwed, type ConversationStats } from './conversation-types.js'
import { isDm, placeName, routedChannels, hearsDms, cantRead, channelInSlack, listenerOf, operatorReaders } from './places.js'
import { clearWaitIfDone, cmpTs, hasOwed, openedByBind, skewedTs, keyOf, markSeen, owedEditCount, watchKey, oneOff, noteTalk } from './entries.js'
import { Notices } from './notices.js'
import { Delivery } from './delivery.js'
import { Intake } from './intake.js'
import { Cursors, type StoredCursors } from './cursors.js'

/**
 * Slack conversations: the Slack connector's side of routing (routing/route.ts).
 *
 * A conversation is a Slack thread, or a DM's top level. It opens when the bot is tagged (or posts the thread's
 * first message, or someone DMs it), and is bound then to the specialist routing picks; from then on every reply is
 * delivered to that specialist, tagged or not, until it goes idle. A config change re-routes only new conversations;
 * `reachable_by` is checked again at delivery. Where `messages = "all"`, an untagged top-level message opens a conversation too:
 * its own thread, bound to wherever that one message routed.
 *
 * This file is the store and the bindings, and owns the state the verbs share. What an event means is intake.ts,
 * what happens between owed and landed is delivery.ts, and what is refused, dropped or alerted is notices.ts.
 * It never talks to Slack: events come in through `handle`, and deliveries go out through `deps.deliver`.
 *
 * Nothing is lost silently. A message is `owed` from the moment it is accepted until
 * a delivery lands, and owed is persisted before anything is sent, so a crash inside
 * the coalescing window leaves a trail the catch-up pass can follow. What was
 * `delivered` is remembered exactly, so replaying history never delivers twice.
 */


export const slackWatchesPath = () => join(STATE_DIR, 'slack-watches.json')

/** Slack's answers that close a whole channel, not one thread. */
const CHANNEL_GONE = /not_in_channel|channel_not_found|is_archived/

const AMBIENT_IDLE_MS = 86_400_000
/** How long a conversation must be quiet before a full table lets it go for a new one. */
const EVICT_QUIET_MS = 3600_000
/** How long a message delivered and not yet answered keeps its conversation from being let go: a session may work on one for hours. Bounded, so a specialist that never answers does not hold a place for the week. */
const REPLY_WAIT_MS = 24 * 3600_000
/** A conversation a session holds by its own hand: what `TOOL_BIND_MAX` counts. */
export const heldBySession = (e: ConversationEntry): boolean => e.boundBy === 'tool' || e.boundBy === 'home'
/** The longest a conversation waits for a session of its own before its messages are dropped, alerted. */
const WAIT_MAX_MS = 3 * 86_400_000
const OWED_MAX_AGE_S = 24 * 3600
/**
 * How long a session thread keeps its bound conversations with no session in it. Counted from when the thread became vacant, not from the last
 * Slack message: a busy conversation nobody is home to hear would otherwise never be let go, and what it owes already expires after
 * OWED_MAX_AGE_S. Occupied threads are unchanged (idle `idleExpiryMs`, any message resets it). A specialist's own thread is out of scope: its
 * conversations are bound to the specialist, not to a thread, and it is refilled rather than let go.
 */
export const VACANT_RELEASE_MS = 24 * 3600_000
const PERSIST_DEBOUNCE_MS = 200
export const FILE_KEEP_MS = 7 * 86_400_000

/** A store written before `boundBy` was the one record of who holds a conversation: a conversation opened by a bind, or bound to a session's thread, is held by the opener. Once: the marker (`Store.holds`) is written with the next save, so a hold released since is not given back. */
function holdsFromOpener(e: ConversationEntry): void {
  if (e.boundBy !== undefined) return
  if (openedByBind(e)) e.boundBy = e.mentionedBy
  else if (e.specialist && isSessionThread(e.specialist)) e.boundBy = 'tool'
}

/** A store written under an older name of `deferredSince` (`heldSince`, then `notNowSince`) loads under the new name, so a message held by the guard keeps its `owed_max` clock. The next write carries only the new name.
 *  More than one name can be present when a build that predates a rename wrote the store after one that did not: each ts then takes the latest of them. */
function readOldNames(e: ConversationEntry): void {
  const merged = { ...e.deferredSince }
  for (const old of [e.heldSince, e.notNowSince]) for (const [ts, at] of Object.entries(old ?? {})) merged[ts] = Math.max(at, merged[ts] ?? at)
  if (Object.keys(merged).length) e.deferredSince = merged
  delete e.heldSince
  delete e.notNowSince
}

/**
 * Where a conversation begins and has been read up to, for a store an older build wrote last: it kept neither (or kept what this one had written, out of date
 * since). Read from where that build would have: the channel cursor, or the newest message delivered where there is none or a bind is later than it.
 */
function readFromOlder(e: ConversationEntry, channelCursor: string | undefined): void {
  e.openedTs = skewedTs(e.createdAt)
  const last = e.delivered?.[e.delivered.length - 1]
  const own = last && cmpTs(last, e.openedTs) > 0 ? last : e.openedTs
  e.cursor = channelCursor && !(openedByBind(e) && cmpTs(channelCursor, own) < 0) ? channelCursor : own
}
/** A span in the unit a person reads it in: `a day`, `7 days`, `6 hours`. */
const spanText = (ms: number): string => {
  const h = Math.round(ms / 3_600_000)
  if (h < 24) return h === 1 ? 'an hour' : `${h} hours`
  const d = Math.round(h / 24)
  return d === 1 ? 'a day' : `${d} days`
}

/**
 * The cursors' fields are `CursorsSnapshot`'s. `taggedIn`: the scoped keys (as `channelCursors`) of channels where an app was tagged, each with the ts of the last tag. An older store wrote the keys alone, as an array: their time is unknown.
 * `holds`: the store's entries carry `boundBy` as the one record of who holds a conversation. A store without it is read once under the older shape (`holdsFromOpener`).
 */
type Store = { entries: ConversationEntry[]; holds?: true } & StoredCursors

export class ConversationTable {
  private readonly entries = new Map<string, ConversationEntry>()
  private dirty = false
  private persistTimer: ReturnType<typeof setTimeout> | undefined
  private readonly botIds = new Map<string, string>()
  private readonly cursors: Cursors

  // What each app's connection offered: its reactions and downloads. Keyed by app id.
  private readonly actions = new Map<string, SlackActions>()

  private readonly notices: Notices
  private readonly delivery: Delivery
  private readonly intake: Intake

  constructor(private readonly deps: ConversationDeps) {
    this.cursors = new Cursors({ deps, persist: () => this.persist(), list: () => this.list(), heardFull: (channel, upTo, app) => this.notices.heardFull(channel, upTo, app) })
    this.notices = new Notices({ deps, actions: this.actions, appName: app => this.appName(app) })
    this.delivery = new Delivery({
      deps, entries: this.entries, actions: this.actions,
      persist: () => this.persist(), unwatch: (channel, threadTs, app, quiet, who) => this.unwatch(channel, threadTs, app, quiet, who), notices: this.notices,
    })
    this.intake = new Intake({
      deps, cursors: this.cursors, botIds: this.botIds, actions: this.actions,
      get: (channel, threadTs, app) => this.get(channel, threadTs, app), list: () => this.list(),
      wasHeard: (channel, ts, app) => this.wasHeard(channel, ts, app), owes: (channel, ts, app) => this.owes(channel, ts, app),
      watch: (channel, threadTs, specialist, mentionedBy, app, evict, ambientCap, openedTs) => this.watch(channel, threadTs, specialist, mentionedBy, app, evict, ambientCap, openedTs),
      setBinding: (entry, to, hand, event) => this.setBinding(entry, to, hand, event), isHosted: (channel, threadTs) => this.isHosted(channel, threadTs),
      appName: app => this.appName(app), persist: () => this.persist(),
      notices: this.notices, delivery: this.delivery,
    })
    this.load()
  }

  // -- store ---------------------------------------------------------------

  private load(): void {
    try {
      if (!existsSync(this.deps.file)) return
      const raw = JSON.parse(readFileSync(this.deps.file, 'utf8')) as Store
      // An entry with no `app` is the app named `default`'s: every store written before apps existed loads as it is, and is not rewritten.
      for (const e of raw.entries ?? []) { readOldNames(e); if (!raw.holds) holdsFromOpener(e); this.entries.set(keyOf(e), e) }
      if (!raw.holds && this.entries.size) this.dirty = true
      // A store from before the times were kept holds keys alone; a damaged one holds neither shape: what cannot be read is left out, the rest loads.
      if (!this.cursors.load(raw)) for (const e of this.list()) readFromOlder(e, this.channelCursor(e.channel, e.app))
    } catch (err) {
      this.deps.log(`daemon: slack connector: load failed: ${err}\n`)
    }
  }

  /** Writes are batched: a burst of events is one write. `persistNow` runs at flush and shutdown. */
  private persist(): void {
    this.dirty = true
    if (this.persistTimer) return
    this.persistTimer = setTimeout(() => this.persistNow(), PERSIST_DEBOUNCE_MS)
    ;(this.persistTimer as { unref?: () => void }).unref?.()
  }

  private persistNow(): void {
    if (this.persistTimer) { clearTimeout(this.persistTimer); this.persistTimer = undefined }
    if (!this.dirty) return
    this.dirty = false
    try {
      const store: Store = { entries: [...this.entries.values()], ...this.cursors.snapshot(), holds: true }
      atomicWriteFileSync(this.deps.file, JSON.stringify(store, null, 2) + '\n')
    } catch (err) {
      this.dirty = true
      this.deps.log(`daemon: slack connector: persist failed: ${err}\n`)
    }
  }

  list(): ConversationEntry[] { return [...this.entries.values()] }
  /** Refusals and drops since the daemon started: what `hydra conversations` and `hydra health` count. */
  stats(): ConversationStats { return this.notices.stats() }
  /**
   * For `hydra health`: each conversation whose oldest owed message is older than `olderThanMs`, with the cause and what to do.
   * Never throws: health must work when the watcher does not.
   */
  lateOwed(olderThanMs: number, now = this.deps.now()): LateOwed[] {
    const out: LateOwed[] = []
    try {
      for (const [key, e] of this.entries) {
        // Count unique message ts so one message owed both as original and as edit counts once.
        const byTs = new Map<string, string>()
        for (const ts of e.owed ?? []) byTs.set(ts, ts)
        for (const [ts, editedTs] of Object.entries(e.owedEdits ?? {})) if (!byTs.has(ts)) byTs.set(ts, editedTs)
        const oldest = byTs.size ? [...byTs.values()].sort(cmpTs)[0] : undefined
        if (!oldest) continue
        const ageMs = now - parseFloat(oldest) * 1000
        if (ageMs < olderThanMs) continue
        const h = this.deps.config(e.app)?.hydra
        const cause = !h ? `its app (${this.appName(e.app)}) has no live connection, so nothing goes through it: see its line`
          : e.waitingSince !== undefined ? `waiting for a session: its specialist is at max_sessions; end one, or raise max_sessions`
          : e.deferredSince && Object.keys(e.deferredSince).length ? 'the guard keeps saying deferred (exit 75): check the guard'
          : e.specialist && !isLive(h, e.specialist) ? `its specialist ${e.specialist} is not declared in hydra.toml: declare it, or bind the conversation elsewhere`
          : this.delivery.failureOf(key) !== undefined ? `delivery failing: ${this.delivery.failureOf(key)}`
          : 'not delivered yet and no failure recorded: the next catch-up pass replays it';
        out.push({ conversation: conversationId(e), ...(e.specialist && { to: spelledBare(e.specialist) }), count: byTs.size, oldestAgeMin: Math.round(ageMs / 60_000), cause })
      }
    } catch (err) { this.deps.log(`daemon: slack connector: listing late owed messages failed: ${err}\n`) }
    return out.sort((a, b) => b.oldestAgeMin - a.oldestAgeMin)
  }
  get(channel: string, threadTs: string, app?: string): ConversationEntry | undefined { return this.entries.get(watchKey(app, channel, threadTs)) }
  /** How many of this conversation's owed messages are actively inside a send RPC right now (not merely queued). */
  sendingCount(channel: string, threadTs: string, app?: string): number {
    const key = watchKey(app, channel, threadTs)
    const entry = this.entries.get(key)
    const sending = this.delivery.sendingOf(key)
    if (!entry?.owed?.length || !sending?.size) return 0
    return entry.owed.filter(ts => sending.has(ts)).length
  }

  /**
   * Whether this Slack thread is a hydra session's own (on the Slack gateway, a thread hydra itself talks in). No new conversation may be bound to it,
   * whatever the target: a specialist bound there would post where the operator reads hydra. `watch` refuses it, and every way a conversation opens
   * passes through `watch`; an inbound tag also asks first, so it is not routed there. Callers ask this only to say why instead of "the table is full".
   * A binding made before the session arrived is not undone here: a session's is let go at its next message (`releasedByHost`), a specialist's is kept.
   */
  isHosted(channel: string, threadTs: string): boolean { return !!this.deps.hosted?.(`${channel}:${threadTs}`) }

  /** What a message calls an app. */
  private appName(app: string | undefined): string { return appName(this.deps.apps?.() ?? {}, appOfEntry({ app })) }

  setBotId(id: string | undefined, app?: string): void { if (id) this.botIds.set(appOfEntry({ app }), id); else this.botIds.delete(appOfEntry({ app })) }
  /** Supplied once an app's listener has a Slack client: display names for the senders in its deliveries. */
  setNameResolver(fn: ConversationDeps['resolveName'], app?: string): void { this.delivery.setResolver(app, fn) }
  /** Supplied once an app's listener is connected: file downloads and the ack reaction, through that app. */
  setSlackActions(actions: SlackActions | undefined, app?: string): void { if (actions) this.actions.set(appOfEntry({ app }), actions); else this.actions.delete(appOfEntry({ app })) }
  /** One app's connection's actions, while it is connected (a specialist's `react` goes through them). */
  slackActions(app?: string): SlackActions | undefined { return this.actions.get(appOfEntry({ app })) }
  /** One app's side of the watcher: the same calls with the app filled in, which is what its listener and its catch-up pass use. */
  forApp(app: string): AppConversations { return new AppConversations(this, app) }

  /**
   * Open a conversation bound to `specialist`, or touch the one that exists. Its binding is never changed here: only
   * `bind` moves a conversation. Undefined when the table is full, or the thread is a session's own (`isHosted`). `evict`: a full table first lets go of the routed conversation
   * quiet the longest (`evict`), which only an inbound message asks for; `bind` never does, so a deliberate bind into a full table is refused.
   * `'ambient'`: untagged chatter opening one may let go only of another opened by chatter, so the half kept for tags and DMs stays theirs.
   * `ambientCap`: the most conversations chatter may hold at once (the half of the table kept for tags and DMs); a second capacity beside the table's, let go of the same way.
   * `openedTs`: the message that opens it; a bind's starts just before now.
   */
  watch(channel: string, threadTs: string, specialist: string, mentionedBy?: string, app?: string, evict: false | 'any' | 'ambient' = false, ambientCap?: number, openedTs = skewedTs(this.deps.now())): ConversationEntry | undefined {
    if (this.isHosted(channel, threadTs)) return undefined
    const now = this.deps.now()
    const existing = this.get(channel, threadTs, app)
    if (existing) {
      existing.lastEventAt = now
      if (!existing.specialist) this.setBinding(existing, specialist, undefined, { by: HYDRA_ACTOR, reason: 'rerouted' }) // a store written before bindings: its first message since binds it
      this.persist()
      return existing
    }
    const cap = this.deps.config(app)?.maxConversations ?? SLACK_LIMITS.maxConversations
    const held = this.list().filter(e => !oneOff(e))
    const overTable = held.length - cap + 1
    const overChatter = ambientCap === undefined ? 0 : held.filter(e => e.ambient).length - ambientCap + 1
    if (overTable > 0 || overChatter > 0) {
      const limit = overChatter >= overTable ? `conversations opened by untagged chatter already hold half the conversation table (${ambientCap} of ${cap})` : `the conversation table is full (${cap})`
      if (!(evict && this.evict(held, Math.max(overTable, overChatter), limit, now, conversationId({ app, channel, threadTs }), evict === 'ambient'))) return undefined
    }
    const entry: ConversationEntry = { ...(appOfEntry({ app }) !== DEFAULT_SLACK_APP && { app }), channel, threadTs, specialist, ...(mentionedBy && { mentionedBy }), createdAt: now, openedTs, cursor: openedTs, lastEventAt: now }
    this.entries.set(keyOf(entry), entry)
    this.deps.onChange?.()
    this.persist()
    this.tellSessionsTaken(entry)
    return entry
  }

  /**
   * A full table makes room for a new conversation by letting go of the `n` quiet the longest, as idle expiry would. Only one routing opened:
   * never one held by hand (`boundBy`: a session, the operator, a reply or a router bound it, whoever opened it); for an opener of untagged chatter or the bot's own post (`onlyAmbient`), only one chatter opened.
   * Quiet counts from the last message in or the specialist's last reply (`touch`), and a message delivered but not yet answered keeps the
   * conversation busy for `REPLY_WAIT_MS`: a session still working on it is not let go, so its reply is not refused. Once let go, only a tag or a DM there
   * (or any message, where the place hears every message) opens it again: an untagged reply is not heard. And only with nothing owed, nothing
   * waiting in the window or in flight, no wait for a session, and quiet `EVICT_QUIET_MS`: a session handed its last message may still be
   * answering, and its reply needs the binding. Each is logged; its specialist is alerted once per episode. False, and nothing let go, when
   * fewer than `n` qualify.
   */
  private evict(held: ConversationEntry[], n: number, limit: string, now: number, opening: string, onlyAmbient: boolean): boolean {
    const victims = held.filter(e => {
      const key = keyOf(e)
      return !e.boundBy && (!onlyAmbient || !!e.ambient)
        && !e.owed?.length && !owedEditCount(e) && e.waitingSince === undefined && !this.delivery.isBusy(key) && now - e.lastEventAt >= EVICT_QUIET_MS
        && !(e.unansweredAt !== undefined && now - e.unansweredAt < REPLY_WAIT_MS)
    }).sort((a, b) => a.lastEventAt - b.lastEventAt).slice(0, n)
    if (victims.length < n) return false
    for (const e of victims) {
      this.remove(e, { by: HYDRA_ACTOR, reason: 'evicted' })
      const quiet = spanText(now - e.lastEventAt)
      this.deps.log(`daemon: slack connector: ${limit}, so ${conversationId(e)}${e.specialist ? ` (bound to ${spelledBare(e.specialist)})` : ''}, quiet the longest (${quiet}), was let go to open ${opening}\n`)
      const to = e.specialist ?? listenerOf(this.deps.config(e.app), e.channel)
      this.notices.alertOnce(`evicted:${to ?? '-'}`, to, `ℹ️ ${limit[0].toUpperCase()}${limit.slice(1)}, so hydra let go of ${conversationId(e)}, quiet the longest (${quiet}), to open ${opening}. Only a tag or a DM there opens it again (any message, where the place hears every message); an untagged reply in it is not heard until then. Further ones within the hour are logged, not alerted.`, appOfEntry(e))
    }
    this.persist()
    return true
  }

  /**
   * The one place a conversation's binding changes to a specialist (it opens bound, is first bound, or is moved): a session listening to
   * the same thread through another app is told then. `hand` is who holds it by hand after the change: the binder, or nothing when routing moved it.
   */
  private setBinding(entry: ConversationEntry, to: string, hand: BoundBy | undefined, event?: BindingEvent): void {
    const from = entry.specialist
    if (from !== to) delete entry.unansweredAt   // what the old specialist was sent is not the new one's to answer
    entry.specialist = to
    if (from !== to) entry.boundAt = this.deps.now()
    if (hand) entry.boundBy = hand; else delete entry.boundBy
    delete entry.vacantSince   // a vacancy belongs to the thread the conversation was bound to; the next reconcile starts the new one's
    if (event && from !== to) this.recordBinding(entry, from, event)
    if (from !== to) this.deps.onChange?.()
    this.tellSessionsTaken(entry)
  }

  /** The event for a binding that changed: by whoever bound it, or by hydra itself with a reason. The one place a `bind` event is written. */
  private recordBinding(entry: ConversationEntry, from: string | undefined, event: BindingEvent): void {
    recordEvent({ kind: 'bind', conversation: conversationId(entry), ...(from && { from }), to: entry.specialist!, ...(event.why && { why: event.why }), by: event.by, ...(event.reason && { reason: event.reason }) })
  }

  /** A conversation leaves the table: the one place an `unbind` event is written, by whoever let it go or by hydra with a reason. */
  private remove(entry: ConversationEntry, who: Removal): void {
    this.entries.delete(keyOf(entry))
    this.deps.onChange?.()
    recordEvent({ kind: 'unbind', conversation: conversationId(entry), ...(entry.specialist && { from: entry.specialist }), by: who.by, ...(who.reason && { reason: who.reason }) })
  }

  /**
   * The conversation id names the app, so a session listening to the same thread through another app holds a different conversation,
   * now quiet. Told when a specialist takes the thread, once per takeover.
   */
  private tellSessionsTaken(taken: ConversationEntry): void {
    if (!taken.specialist || isSessionThread(taken.specialist)) return
    for (const held of this.list()) {
      if (held.channel !== taken.channel || held.threadTs !== taken.threadTs) continue
      if (!held.specialist || !isSessionThread(held.specialist)) continue
      this.deps.log(`daemon: slack connector: ${taken.specialist} took the thread that ${conversationId(held)} listens to, through ${this.appName(taken.app)}; the session listening there was told\n`)
      this.deps.alert?.(`ℹ️ ${taken.specialist} now answers this thread through ${this.appName(taken.app)} (${conversationId(taken)}), so this session no longer hears ${conversationId(held)}. Bind it again with \`bind_conversation\` to listen (then untagged messages in the thread come to this session, not the specialist), or \`unbind_conversation\` to let it go.`, held.specialist, appOfEntry(held))
    }
  }

  /**
   * `bind_conversation`: bind a conversation to `specialist`, opening it if need be. What is still owed follows the new binding.
   * A conversation opened by a binder that has seen its parent (a session reading the thread, a specialist posting it) counts
   * the parent as seen: Slack returns it with every thread read, and it would be delivered as a follow-up. The operator's CLI
   * has not necessarily seen it, so it stays undelivered: a request the live stream missed is still delivered.
   */
  bind(channel: string, threadTs: string, specialist: string, by: BoundBy = 'cli', app?: string, who: { by: string; why?: string } = { by }): ConversationEntry | undefined {
    const opened = !this.get(channel, threadTs, app)
    const seenParent = opened && (by === 'tool' || by === 'home')
    const entry = this.watch(channel, threadTs, specialist, by, app)
    if (!entry) return undefined
    if (seenParent && threadTs !== TOP_LEVEL) { markSeen(entry, threadTs); this.persist() }
    if (entry.specialist !== specialist) {
      this.deps.log(`daemon: slack connector: ${conversationId(entry)} moved from ${entry.specialist} to ${specialist}\n`)
      this.setBinding(entry, specialist, by, who)
    } else { entry.boundBy = by; entry.boundAt = this.deps.now() }   // the latest binder holds it, from now: a move by the operator is the operator's, not the session's it came from
    if (opened) this.recordBinding(entry, undefined, who)
    this.persist()
    return entry
  }

  /** The specialist answered in it: its quiet clock restarts, so a conversation it is still speaking in is not the one let go first. */
  touch(channel: string, threadTs: string, app?: string): void {
    const e = this.get(channel, threadTs, app)
    if (!e) return
    e.lastEventAt = this.deps.now()
    delete e.unansweredAt
    this.persist()
  }

  /** A session's own words were posted in it. No clock moves: `touch` says it answered. */
  said(channel: string, threadTs: string, app: string, { who, text }: { who: string; text: string }): void {
    const e = this.get(channel, threadTs, app)
    if (!e) return
    noteTalk(e, who, text, this.deps.now())
    this.persist()
  }

  /** Unbind a conversation. What it still owed will never be delivered now: a drop, surfaced (`quiet`: counted and logged only, for a caller that says it itself). */
  unwatch(channel: string, threadTs: string, app?: string, quiet = false, who: Removal = { by: 'operator' }): boolean {
    const key = watchKey(app, channel, threadTs)
    this.delivery.cancel(key)
    const entry = this.entries.get(key)
    if (!entry) return false
    const sending = this.delivery.sendingOf(key)
    const dropped = [...new Set([...(entry.owed?.filter(ts => !sending?.has(ts)) ?? []), ...Object.keys(entry.owedEdits ?? {})])]
    if (dropped.length) this.notices.drop('unbound', entry, dropped, 'its conversation was unbound before they were delivered', !quiet)
    this.remove(entry, who)
    this.persist()
    return true
  }

  /**
 * Drop entries idle past the expiry and owed ts too old to be worth chasing. Returns how many entries went.
 * `vacancy` false: no vacant session thread is let go (the boot sweep, which runs before recovery has revived the sessions that are about to register).
 */
  sweep(vacancy = true): number {
    // Runs whether or not Slack is connected: what is idle or too old expires either way.
    const now = this.deps.now()
    const idleExpiryMs = this.deps.config()?.idleExpiryMs ?? SLACK_LIMITS.idleExpiryMs
    const owedFloor = `${Math.floor(now / 1000) - OWED_MAX_AGE_S}.000000`
    let n = 0
    // A session thread that let conversations go says so once (per app, per reason), after the loop.
    const letGo = new Map<string, { thread: string; app: string; why: 'vacant' | 'idle'; idleMs: number; names: string[]; owed: number }>()
    const note = (e: ConversationEntry, why: 'vacant' | 'idle', idleMs: number, owed: number): void => {
      if (!e.specialist || !isSessionThread(e.specialist)) return
      const k = `${e.specialist}|${appOfEntry(e)}|${why}`
      const g = letGo.get(k) ?? { thread: e.specialist, app: appOfEntry(e), why, idleMs, names: [], owed: 0 }
      g.names.push(conversationId(e)); g.owed += owed
      letGo.set(k, g)
    }
    for (const [key, e] of this.entries) {
      const cfg = this.deps.config(e.app)   // the app that heard it: null while that app is not connected
      const idle = cfg?.idleExpiryMs ?? idleExpiryMs
      const cutoff = now - idle
      // Chatter's conversations are cheap to open again: they go after a day, so a busy place frees its half of the table.
      const ambientCutoff = now - Math.min(idle, AMBIENT_IDLE_MS)
      // A session thread nobody has been in for VACANT_RELEASE_MS lets go of its conversations, and what they owed.
      if (vacancy && e.vacantSince !== undefined && e.specialist && isSessionThread(e.specialist) && now - e.vacantSince >= VACANT_RELEASE_MS && !this.delivery.hasPending(key)) {
        note(e, 'vacant', idle, new Set([...(e.owed ?? []), ...Object.keys(e.owedEdits ?? {})]).size)
        this.unwatch(e.channel, e.threadTs, e.app, true, { by: HYDRA_ACTOR, reason: 'vacant' })
        n++
        continue
      }
      // Owed edits are bounded strictly by 24h (`OWED_MAX_AGE_S`) or `deliver_edits = false`, independent of `waitingSince`.
      if (e.owedEdits && cfg?.hydra.slackDeliverEdits === false) this.delivery.clearAllOwedEdits(e)
      if (e.owedEdits) {
        const expired = Object.entries(e.owedEdits).filter(([ts, editedTs]) => cmpTs(editedTs, owedFloor) < 0 && !this.delivery.pendingHasEdit(key, ts)).map(([ts]) => ts)
        if (expired.length) {
          this.deps.log(`daemon: slack connector: dropped ${expired.length} expired Slack edit${expired.length === 1 ? '' : 's'} in ${key} (ts ${expired.join(', ')}): still undelivered after ${OWED_MAX_AGE_S / 3600}h\n`)
          for (const ts of expired) delete e.owedEdits[ts]
          if (!Object.keys(e.owedEdits).length) delete e.owedEdits
          this.persist()
        }
      }
      // An entry still owed messages or edits is not idle: its owed items expire first (and are alerted), then it goes.
      if (e.lastEventAt < (e.ambient ? ambientCutoff : cutoff) && !this.delivery.hasPending(key) && !e.owed?.length && !owedEditCount(e)) { note(e, 'idle', idle, 0); this.remove(e, { by: HYDRA_ACTOR, reason: 'idle' }); n++; continue }
      // Owed to a specialist hydra.toml no longer declares, at a place catch-up no longer reads: no replay will come to
      // route it anew, so it is lost now, not a day from now. (Where catch-up still reads, the replay routes it as its
      // sender: delivered anew, or dropped then.) Not while a batch for it waits in the window: that delivery decides.
      if (hasOwed(e) && cfg && e.specialist && !isLive(cfg.hydra, e.specialist) && !this.delivery.hasPending(key)
        && (isDm(e.channel) ? !hearsDms(cfg) : !routedChannels(cfg).includes(e.channel))) {
        const lost = [...new Set([...(e.owed ?? []), ...Object.keys(e.owedEdits ?? {})])]
        this.notices.drop('unrouted', e, lost, 'it was accepted, but its specialist is gone and no specialist hears this place now')
        delete e.owed
        delete e.owedEdits
        clearWaitIfDone(e)
        this.persist()
        continue
      }
      // A wait has an end too: past WAIT_MAX_MS nothing has freed a place, and something is wrong that a person must see.
      if (e.owed?.length && e.waitingSince !== undefined && now - e.waitingSince > WAIT_MAX_MS) {
        this.notices.drop('expired', e, e.owed, `waited ${Math.round(WAIT_MAX_MS / 86_400_000)} days for a session of its own (its specialist stayed at max)`)
        delete e.owed
        delete e.waitingSince
        this.persist()
        continue
      }
      if (e.owed?.length && e.waitingSince === undefined) {
        const kept = e.owed.filter(ts => cmpTs(ts, owedFloor) >= 0 || this.delivery.pendingHas(key, ts))
        if (kept.length !== e.owed.length) {
          this.notices.drop('expired', e, e.owed.filter(ts => !kept.includes(ts)), `still undelivered after ${OWED_MAX_AGE_S / 3600}h`)
          if (kept.length) e.owed = kept; else delete e.owed
          clearWaitIfDone(e)
          this.persist()
        }
      }
    }
    this.delivery.pruneFailures(k => { const e = this.entries.get(k); return !!(e && hasOwed(e)) })
    if (n) this.persist()
    for (const g of letGo.values()) {
      const list = g.names.join(', ')
      const lost = g.owed ? ` (${g.owed} owed message${g.owed === 1 ? '' : 's'} dropped)` : ''
      const text = g.why === 'vacant'
        ? `ℹ️ No session has been in this thread for ${spanText(VACANT_RELEASE_MS)}, so hydra let go of ${list}${lost}. Bind again with \`bind_conversation\` to listen.`
        : `ℹ️ ${list} had no message for ${spanText(g.idleMs)}, so hydra let go of it. Bind again with \`bind_conversation\` to listen.`
      this.deps.alert?.(text, g.thread, g.app)
    }
    this.cursors.pruneDmCursors(now, idleExpiryMs)
    this.cursors.pruneTagged()
    this.cursors.pruneHeard(now)
    this.sweepFiles(now)
    return n
  }

  /** No session is in `threadId`: the conversations bound to it start their vacancy clock now. A clock already running is kept. */
  vacate(threadId: string): void {
    if (!isSessionThread(threadId)) return
    const now = this.deps.now()
    let changed = false
    for (const e of this.entries.values()) if (e.specialist === threadId && e.vacantSince === undefined) { e.vacantSince = now; changed = true }
    if (changed) this.persist()
  }

  /** A session is in `threadId` again: the vacancy clock of its conversations stops. */
  occupy(threadId: string): void {
    let changed = false
    for (const e of this.entries.values()) if (e.specialist === threadId && e.vacantSince !== undefined) { delete e.vacantSince; changed = true }
    if (changed) this.persist()
  }

  // -- catch-up support (the listener drives this) ---------------------------

  /** Whether this message was handled before, live or by a pass: reading it again is no news. One still owed was. */
  wasHeard(channel: string, ts: string, app?: string): boolean { return this.cursors.wasHeard(channel, ts, app) || this.owes(channel, ts, app) }
  /** The newest message heard in a channel (`Cursors.newestHeard`). */
  newestHeard(channel: string, app?: string): string | undefined { return this.cursors.newestHeard(channel, app) }
  private owes(channel: string, ts: string, app?: string): boolean { return this.list().some(e => e.channel === channel && appOfEntry(e) === appOfEntry({ app }) && !!e.owed?.includes(ts)) }

  /** The channel's history has been read up to here; where a catch-up scan starts. */
  channelCursor(channel: string, app?: string): string | undefined { return this.cursors.channelCursor(channel, app) }

  /** Where each thread with owed messages needs refetching from. Waiters first, the oldest first: it takes the next freed place. Of one app's, when given. */
  owedHints(app?: string): { channel: string; threadTs: string; fromTs: string }[] {
    const order = (e: ConversationEntry) => e.waitingSince ?? Infinity
    return this.list().filter(e => e.owed?.length && (app === undefined || appOfEntry(e) === app)).sort((a, b) => order(a) - order(b)).map(e => ({ channel: e.channel, threadTs: e.threadTs, fromTs: e.owed![0] }))
  }

  /**
   * Live edits whose delivery failed or was interrupted before settling: each retries by reading that single message `ts` only.
   * When `deliver_edits = false`, clears any owed edits and returns none.
   */
  owedEditHints(app?: string): { channel: string; threadTs: string; ts: string; editedTs: string }[] {
    const out: { channel: string; threadTs: string; ts: string; editedTs: string }[] = []
    for (const e of this.list()) {
      if (!e.owedEdits || (app !== undefined && appOfEntry(e) !== app)) continue
      if (this.deps.config(e.app)?.hydra.slackDeliverEdits === false) { this.delivery.clearAllOwedEdits(e); continue }
      const key = keyOf(e)
      for (const [ts, editedTs] of Object.entries(e.owedEdits)) {
        if (this.delivery.pendingHasEdit(key, ts) || this.delivery.inflightHasEdit(key, ts, editedTs)) continue
        out.push({ channel: e.channel, threadTs: e.threadTs, ts, editedTs })
      }
    }
    return out
  }

  /** Deliver a single refetched owed edit (never the fresh path, never touches cursors or `delivered`). */
  retryOwedEdit(channel: string, threadTs: string, ev: SlackMessageEvent): HandleOutcome { return this.intake.retryOwedEdit(channel, threadTs, ev) }

  /** Drop an owed edit whose source message is gone or unreadable (clears `waitingSince` if nothing remains owed). */
  dropOwedEdit(channel: string, threadTs: string, ts: string, editedTs: string, why: string, app?: string): void {
    const e = this.get(channel, threadTs, app)
    if (!e?.owedEdits?.[ts] || cmpTs(e.owedEdits[ts], editedTs) > 0) return
    this.deps.log(`daemon: slack connector: dropped owed Slack edit in ${keyOf(e)} (ts ${ts}, edited ${editedTs}): ${why}\n`)
    delete e.owedEdits[ts]
    if (!Object.keys(e.owedEdits).length) delete e.owedEdits
    clearWaitIfDone(e)
    this.persist()
  }

  /** The conversations waiting for a session of `to` (current id, after renames), the oldest first. */
  waiters(isTo: (specialist: string) => boolean): ConversationEntry[] {
    return this.list().filter(e => e.waitingSince !== undefined && e.owed?.length && e.specialist && isTo(e.specialist)).sort((a, b) => a.waitingSince! - b.waitingSince!)
  }

  /** Which token last read a thread: the bot's, or the operator's. Updated each time catch-up reads it, so an invite moves it to the bot. */
  setVia(channel: string, threadTs: string, via: 'bot' | 'user', app?: string): void {
    const e = this.get(channel, threadTs, app)
    if (!e || (e.via ?? 'bot') === via) return
    if (via === 'user') e.via = 'user'; else delete e.via
    this.deps.log(`daemon: slack connector: ${conversationId(e)} is now read ${via === 'user' ? 'as the operator' : 'by the bot'}\n`)
    this.persist()
  }

  /**
   * Catch-up can't read the thread: gone, or its channel closed to every token hydra has. No pass will ever read it, so
   * it is let go, whoever holds it: what it owed is dropped, and the holder is told what was lost and what to do.
   * A session hears every one. A specialist hears once an hour per channel and kind (the channel, or one thread), and
   * a deleted thread it only followed, with nothing lost, is no news.
   */
  threadGone(channel: string, threadTs: string, why: string, app?: string): void {
    const e = this.get(channel, threadTs, app)
    if (!e) return
    const owedAll = [...new Set([...(e.owed ?? []), ...Object.keys(e.owedEdits ?? {})])]
    const lost = owedAll.length
    // Said once, in the alert below; an entry with no holder has its drop alerted where its channel is heard.
    if (lost) this.notices.drop('expired', e, owedAll, `its thread can't be read any more (${why})`, !e.specialist)
    delete e.owed
    delete e.owedEdits
    this.unwatch(channel, threadTs, app, false, { by: HYDRA_ACTOR, reason: 'thread-gone' })
    if (!e.specialist) return
    const session = isSessionThread(e.specialist)
    const channelWide = CHANNEL_GONE.test(why)
    if (!session && !channelWide && !lost) return
    const cfg = this.deps.config(app)
    const place = channelInSlack(cfg, channel)
    const others = !session && channelWide ? ' and any other conversations of yours in that channel' : ''
    const lostText = lost ? `; ${lost} undelivered message${lost === 1 ? ' is' : 's are'} lost` : ''
    const text = `⚠️ Let go of ${conversationId(e)}${others}${lostText}: ${cantRead(cfg?.hydra.slackApps ?? {}, appOfEntry({ app }), place, why, { handle: cfg?.botHandle, then: session ? 'bind' : 'tag', thread: { channel, threadTs }, readers: operatorReaders(cfg?.hydra.slackApps ?? {}, appOfEntry({ app })) })}.`
    if (session) this.deps.alert?.(text, e.specialist, appOfEntry({ app }))
    else this.notices.alertOnce(`thread-gone:${e.specialist}:${channel}:${channelWide ? 'channel' : 'thread'}`, e.specialist, text, appOfEntry({ app }))
  }

  /** The operator's token was refused: the threads read with it are kept, unread until it is replaced. Said once an hour. */
  operatorTokenRefused(why: string, app?: string): void {
    const id = appOfEntry({ app })
    this.notices.alertOnce('operator-token', undefined, `⚠️ ${why[0].toUpperCase()}${why.slice(1)}: threads read as the operator are not being read. Put a valid operator token in the variable the ${appKey(this.deps.apps?.() ?? {}, id, 'operator_token_env')} names (in \`.env\`), and restart the daemon.`, id)
  }

  /** Catch-up reads a channel from `ts` on, where it has no cursor yet. */
  startChannel(channel: string, ts: string, app?: string): void { this.cursors.start(channel, ts, app) }
  /** Catch-up has read a channel's history up to `ts`, and every thread it had to read because of it. */
  channelRead(channel: string, ts: string, app?: string): void { this.cursors.moveTo(channel, ts, app) }
  /** Catch-up has read a thread up to `ts`. */
  threadRead(channel: string, threadTs: string, ts: string, app?: string): void {
    const e = this.get(channel, threadTs, app)
    if (!e || cmpTs(ts, e.cursor) <= 0) return
    e.cursor = ts
    this.persist()
  }
  /** Slack refused to let catch-up read a channel. */
  channelUnreadable(channel: string, app?: string): void { this.cursors.noteUnreadable(channel, app) }
  /** An app's pass is over: what it heard and no read will bring back is forgotten, and a list still too long is cut. Its own alone: another app's pass may be half way. */
  passDone(app?: string): void {
    this.cursors.pruneUnread(app)
    this.cursors.pruneHeard(this.deps.now(), appOfEntry({ app }))
    this.cursors.trimHeard(app)
  }

  /** Catch-up read only the newest `read` messages since `cursor` and moved on: counted and alerted like a drop (notices.ts). */
  catchUpGap(channel: string, cursor: string, oldestRead: string | undefined, read: number, app?: string): void { this.notices.catchUpGap(channel, cursor, oldestRead, read, app) }

  // -- events --------------------------------------------------------------

  /** One Slack `message` event. Returns what it meant; delivery, if any, happens after the coalescing window. */
  handle(ev: SlackMessageEvent): HandleOutcome { return this.intake.handle(ev) }

  /** A person's reaction to a message in a conversation hydra holds, delivered to the session that owns the conversation (intake.ts). */
  handleReaction(ev: SlackReactionEvent): ReactionOutcome { return this.intake.handleReaction(ev) }

  /** A bot joined (or left) a channel: its reactions there are tried again at the next message, whoever it was. */
  reactionsMayWork(channel: string): void { this.notices.reactionsMayWork(channel) }

  /** The DM conversations an app knows of: catch-up scans their history, since no config lists them. A DM channel belongs to one app's bot. A DM with a person is not one: its history is not the bot's to read. */
  dmChannels(app?: string): string[] { return this.cursors.dmChannels(app) }

  /** The channels no rule names where this app was tagged, for catch-up to read too (`Cursors.taggedChannels`). */
  taggedChannels(app?: string): string[] { return this.cursors.taggedChannels(app) }

  /** Downloaded attachments are kept a week: long enough for the session to read them, not forever. Walks `<dir>/<channel>` and each other app's `<dir>/<app>/<channel>`. */
  private sweepFiles(now: number): void {
    const dir = this.deps.filesDir
    if (!dir || !existsSync(dir)) return
    const walk = (d: string): void => {
      for (const name of readdirSync(d)) {
        const p = join(d, name)
        if (statSync(p).isDirectory()) { walk(p); if (!readdirSync(p).length) rmSync(p, { recursive: true, force: true }) }
        else if (now - statSync(p).mtimeMs > FILE_KEEP_MS) rmSync(p, { force: true })
      }
    }
    try { walk(dir) } catch (err) {
      this.deps.log(`daemon: slack connector: sweeping ${dir} failed: ${err}\n`)
    }
  }

  /** Deliver everything waiting now and write the store, then resolve once deliveries settle. For shutdown and tests. */
  async flush(): Promise<void> {
    await this.delivery.drain()
    this.persistNow()
  }

  /** Stop timers without delivering: what is waiting stays owed in the store. */
  close(): void {
    this.delivery.cancelAll()
    this.persistNow()
  }
}

/**
 * One app's side of the watcher: the calls its listener and its catch-up pass make, with the app filled in. What it lists,
 * holds, reads from and hands events to is that app's alone; the table, the guard and the alerts stay the watcher's.
 */
export class AppConversations {
  constructor(private readonly w: ConversationTable, readonly app: string) {}
  handle(ev: SlackMessageEvent): HandleOutcome { return this.w.handle({ ...ev, app: this.app }) }
  handleReaction(ev: SlackReactionEvent): ReactionOutcome { return this.w.handleReaction({ ...ev, app: this.app }) }
  list(): ConversationEntry[] { return this.w.list().filter(e => appOfEntry(e) === this.app) }
  channelCursor(channel: string): string | undefined { return this.w.channelCursor(channel, this.app) }
  owedHints(): { channel: string; threadTs: string; fromTs: string }[] { return this.w.owedHints(this.app) }
  owedEditHints(): { channel: string; threadTs: string; ts: string; editedTs: string }[] { return this.w.owedEditHints(this.app) }
  retryOwedEdit(channel: string, threadTs: string, ev: SlackMessageEvent): HandleOutcome { return this.w.retryOwedEdit(channel, threadTs, { ...ev, app: this.app }) }
  dropOwedEdit(channel: string, threadTs: string, ts: string, editedTs: string, why: string): void { this.w.dropOwedEdit(channel, threadTs, ts, editedTs, why, this.app) }
  dmChannels(): string[] { return this.w.dmChannels(this.app) }
  taggedChannels(): string[] { return this.w.taggedChannels(this.app) }
  wasHeard(channel: string, ts: string): boolean { return this.w.wasHeard(channel, ts, this.app) }
  newestHeard(channel: string): string | undefined { return this.w.newestHeard(channel, this.app) }
  startChannel(channel: string, ts: string): void { this.w.startChannel(channel, ts, this.app) }
  channelRead(channel: string, ts: string): void { this.w.channelRead(channel, ts, this.app) }
  threadRead(channel: string, threadTs: string, ts: string): void { this.w.threadRead(channel, threadTs, ts, this.app) }
  channelUnreadable(channel: string): void { this.w.channelUnreadable(channel, this.app) }
  passDone(): void { this.w.passDone(this.app) }
  catchUpGap(channel: string, cursor: string, oldestRead: string | undefined, read: number): void { this.w.catchUpGap(channel, cursor, oldestRead, read, this.app) }
  setVia(channel: string, threadTs: string, via: 'bot' | 'user'): void { this.w.setVia(channel, threadTs, via, this.app) }
  threadGone(channel: string, threadTs: string, why: string): void { this.w.threadGone(channel, threadTs, why, this.app) }
  operatorTokenRefused(why: string): void { this.w.operatorTokenRefused(why, this.app) }
  setBotId(id: string | undefined): void { this.w.setBotId(id, this.app) }
  setNameResolver(fn: ConversationDeps['resolveName']): void { this.w.setNameResolver(fn, this.app) }
  setSlackActions(actions: SlackActions | undefined): void { this.w.setSlackActions(actions, this.app) }
  reactionsMayWork(channel: string): void { this.w.reactionsMayWork(channel) }
}

/** What a catch-up pass needs of the watcher: the whole watcher (the app `default`), or one app's side of it. */
export type CatchUpConversations = Pick<ConversationTable, 'handle' | 'list' | 'channelCursor' | 'owedHints' | 'owedEditHints' | 'retryOwedEdit' | 'dropOwedEdit' | 'dmChannels' | 'taggedChannels' | 'wasHeard' | 'newestHeard' | 'startChannel' | 'channelRead' | 'channelUnreadable' | 'threadRead' | 'passDone' | 'catchUpGap' | 'setVia' | 'threadGone' | 'operatorTokenRefused'>
