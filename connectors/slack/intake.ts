import { appOfEntry, archiveUrl, conversationId, TOP_LEVEL } from '../../shared/slack-conversation.js'
import { HUMAN_SUBTYPES } from '../../shared/slack-author.js'
import { isDmPlace } from '../../config/types.js'
import { HYDRA_ACTOR } from '../../shared/events.js'
import { hearsApp } from '../../config/hears.js'
import { route, owningApp, isSessionThread, withoutFallbacks, routerOf, MAIN, identify, currentId, isLive, refusal } from '../../routing/route.js'
import { spelledBare } from '../../shared/target-kind.js'
import { ROUTED_REACTION, MENTION_WINDOW_MS, type BindingEvent, type ConversationConfig, type ConversationDeps, type ConversationEntry, type HandleOutcome, type ReactionOutcome, type SlackActions, type SlackMessageEvent, type SlackReactionEvent } from './conversation-types.js'
import { placesOf, placeName, routedChannels, unresolvedPlaces, namedPlace, addressOf, placeOptions, listenerOf, isDm, mentionedApps, tagRe } from './places.js'
import type { Item } from './items.js'
import { TS_RE, clearWaitIfDone, dayBefore, openedByBind, cmpTs, hasDeliveredEdit, keyOf, markSeen, oneOff, scoped, watchKey } from './entries.js'
import type { Cursors } from './cursors.js'
import type { Notices } from './notices.js'
import type { Delivery } from './delivery.js'

/** What intake needs of the table: its entries by lookup, the cursor state a heard message moves, the shared state it reads, and the table calls it makes. */
export type IntakeHost = {
  deps: ConversationDeps
  cursors: Pick<Cursors, 'noteTagged' | 'start' | 'noteHeard' | 'taggedChannels'>
  botIds: ReadonlyMap<string, string>
  actions: ReadonlyMap<string, SlackActions>
  get(channel: string, threadTs: string, app?: string): ConversationEntry | undefined
  list(): ConversationEntry[]
  wasHeard(channel: string, ts: string, app?: string): boolean
  owes(channel: string, ts: string, app?: string): boolean
  watch(channel: string, threadTs: string, specialist: string, mentionedBy?: string, app?: string, evict?: false | 'any' | 'ambient', ambientCap?: number, openedTs?: string): ConversationEntry | undefined
  setBinding(entry: ConversationEntry, to: string, hand: ConversationEntry['boundBy'], event?: BindingEvent): void
  isHosted(channel: string, threadTs: string): boolean
  appName(app: string | undefined): string
  persist(): void
  notices: Pick<Notices, 'drop' | 'noRoute' | 'refuse' | 'turnedAway' | 'reactAs' | 'droppedOnce' | 'guessedOnce'>
  delivery: Pick<Delivery, 'enqueue' | 'enqueueEdit' | 'enqueueReaction' | 'settle' | 'pendingHas' | 'pendingHasEdit' | 'inflightHas' | 'inflightHasEdit' | 'updatePending' | 'clearAllOwedEdits'>
}

/** A reaction's name as Slack gives it: an emoji, and for a skin tone `+1::skin-tone-3`. */
const REACTION_NAME = /^[A-Za-z0-9_+'-]{1,100}(::skin-tone-[2-6])?$/
/** How many delivered reactions, and how many of its own messages, a conversation remembers. */
const REACTED_KEEP = 300
const OURS_KEEP = 300

// Event subtypes that are ordinary messages. Edits, deletes, joins and the rest are not.
const PLAIN_SUBTYPES = new Set([undefined, 'thread_broadcast', 'file_share', 'bot_message'])

/**
 * What the table does with a Slack event: which app hears it, what it means (a tag, a DM, a follow-up, a reaction), whether the sender may be heard,
 * and, if so, the conversation it opens or joins and the owed message it hands to delivery. It owns the per-sender tag and reaction windows.
 */
export class Intake {
  private readonly mentionTimes = new Map<string, number[]>()
  private readonly reactionTimes = new Map<string, number[]>()
  constructor(private readonly host: IntakeHost) {}

  /**
   * One Slack `message` event. Returns what it meant; delivery, if any, happens
   * after the coalescing window.
   */
  handle(ev: SlackMessageEvent): HandleOutcome {
    const cfg = this.host.deps.config(ev.app)
    // Said for a DM only (see `classify`'s `skip`): no view means the app has no connection to route with yet.
    const lost = (why: () => string): HandleOutcome => { if (isDm(ev.channel)) this.host.deps.log(`daemon: slack connector: dropped ${ev.channel} ${ev.ts} from ${ev.user ?? ev.botId ?? 'unknown'} (${this.host.appName(ev.app)}): ${why()}\n`); return 'ignored' }
    if (!cfg) return lost(() => 'the app has no live view of hydra.toml (not connected, or no longer declared)')
    if (!TS_RE.test(ev.ts) || (ev.threadTs !== undefined && !TS_RE.test(ev.threadTs))) return lost(() => `its timestamp ${ev.ts} is not one Slack writes`)
    // Live `message_changed` edits never touch channel cursors, taggedIn or what was heard.
    if (ev.subtype === 'message_changed') return this.classifyEdit(ev, cfg)
    // Handled before, live or by a pass, and read again: nothing is said, counted or delivered twice. One still owed is the exception: reading it again is its retry.
    if (ev.reread && this.host.wasHeard(ev.channel, ev.ts, ev.app) && !this.host.owes(ev.channel, ev.ts, ev.app)) return 'ignored'
    const judged = this.classify(ev, cfg)
    const outcome = judged === 'no-conversation' || judged === 'dropped' ? 'ignored' : judged
    // A cursor is kept only where catch-up scans: the channels hydra.toml names, and DM conversations once someone
    // admitted has written in them. A stranger's refused DM must not cost a history read on every pass.
    // A tag of this app in a channel no rule names keeps one too (`taggedChannels`): a tag missed there while the app was down is then caught up.
    const tagHeard = outcome !== 'ignored' && !isDm(ev.channel) && !cfg.directory.isGroupDm?.(ev.channel) && ev.user !== cfg.botUserId && !!ev.text && tagRe(cfg.botUserId).test(ev.text)
    const scanned = isDm(ev.channel) ? outcome === 'dm' && placesOf(cfg, ev.channel).some(isDmPlace) : tagHeard || routedChannels(cfg).includes(ev.channel)
    if (tagHeard) {
      this.host.cursors.noteTagged(ev.channel, ev.ts, ev.app)
    }
    // Hearing a message starts a cursor where there is none, and never moves one: what was lost before it is still unread.
    if (scanned) this.host.cursors.start(ev.channel, isDm(ev.channel) ? this.dmStart(ev) : ev.ts, ev.app)
    // A reply passed over only because no conversation is open had no effect to repeat, and is judged again if it is read again: the tag before it may have been lost, and found since.
    // Nor is one that came to nothing where catch-up does not read now: that may be only because the place is not known yet, or no longer asked for.
    const botDm = isDm(ev.channel) && placesOf(cfg, ev.channel).some(isDmPlace)
    if (judged !== 'no-conversation' && (judged !== 'ignored' || botDm || this.readsNow(ev, cfg))) this.host.cursors.noteHeard(ev.channel, ev.ts, ev.app, { botDm, reread: ev.reread })
    return outcome
  }

  /**
   * Whether catch-up reads where this message is, as far as is known now: its thread is a conversation, or its channel is one hydra.toml names or the app was tagged in.
   * A tagged channel whose name is not known may be one hydra.toml names as `#name`, so while such a name is unresolved it does not count.
   */
  private readsNow(ev: SlackMessageEvent, cfg: ConversationConfig): boolean {
    if (this.host.get(ev.channel, ev.threadTs ?? ev.ts, ev.app) || routedChannels(cfg).includes(ev.channel)) return true
    return this.host.cursors.taggedChannels(ev.app).includes(ev.channel) && (!!cfg.directory.nameOf(ev.channel) || !unresolvedPlaces(cfg).length)
  }

  /** A DM first heard live may not be the first one sent: it is read back a day, as catch-up reads one it finds itself, but never from before a bind. */
  private dmStart(ev: SlackMessageEvent): string {
    const entry = this.host.get(ev.channel, TOP_LEVEL, ev.app)
    return entry && openedByBind(entry) ? entry.openedTs : dayBefore(Number(ev.ts) * 1000)
  }

  /**
   * A person's reaction to a message in a conversation hydra holds, delivered to the session that owns the conversation, as one item
   * in the form a message takes. The place's `reactions` option lets it in, and past that it is a message from that person
   * to that conversation: the same rules decide whether they may be heard (`route`, `reachable_by`, the guard), a stranger is passed over
   * silently (no 🚫, nothing counted), and a reaction never opens a conversation. The bot's own reactions (its `ack`) and its sibling apps' are
   * never heard. Slack's event names the message but not its thread, so a reaction finds its conversation by the message: a thread's first
   * message, or one this conversation delivered.
   */
  handleReaction(ev: SlackReactionEvent): ReactionOutcome {
    const cfg = this.host.deps.config(ev.app)
    if (!cfg || !TS_RE.test(ev.itemTs) || !TS_RE.test(ev.eventTs) || !REACTION_NAME.test(ev.reaction)) return 'ignored'
    const mode = placeOptions(cfg, ev.channel)?.reactions ?? 'off'
    if (mode === 'off' || (mode === 'bot-messages' && ev.itemUser !== cfg.botUserId)) return 'ignored'
    const app = appOfEntry(cfg)
    if (ev.user === cfg.botUserId || Object.entries(cfg.identities ?? {}).some(([a, i]) => a !== app && i.botUserId === ev.user)) return 'ignored'
    const entry = this.host.get(ev.channel, ev.itemTs, app) ?? this.host.list().find(e => appOfEntry(e) === app && e.channel === ev.channel && (e.delivered?.includes(ev.itemTs) || e.ours?.includes(ev.itemTs)))
    // A conversation read with the operator's token is one the bot is not in: Slack sends the app no reactions there, and none is taken from a stand-in.
    if (!entry?.specialist || entry.via === 'user') return 'ignored'
    // Several apps in a thread: the one it is bound through keeps it, as with its untagged follow-ups.
    if (!isDm(ev.channel) && (this.boundThrough(cfg, ev.channel, entry.threadTs)[0] ?? app) !== app) return 'ignored'
    const d = route(cfg.hydra, { from: addressOf(ev.user), at: placesOf(cfg, ev.channel), addressed: true, app, bound: entry.specialist })
    if (d.fate !== 'deliver') return 'ignored'
    const mark = `${ev.itemTs}:${ev.reaction}:${ev.user}`
    if (entry.reacted?.includes(mark)) return 'ignored'
    // Past a person's cap in ten minutes a reaction is counted and logged, not delivered: as with tags, one person cannot flood a session.
    const now = this.host.deps.now()
    const recent = (this.reactionTimes.get(ev.user) ?? []).filter(t => now - t < MENTION_WINDOW_MS)
    this.reactionTimes.set(ev.user, recent)
    if (recent.length >= cfg.maxReactionsPer10Min) {
      this.host.notices.drop('reaction-cap', entry, [ev.eventTs], `${ev.user} reacted ${recent.length} times in 10 minutes (maxReactionsPer10Min)`, false)
      return 'ignored'
    }
    recent.push(now)
    entry.reacted = [...(entry.reacted ?? []), mark].slice(-REACTED_KEEP)
    this.host.persist()
    const link = cfg.workspaceUrl ? archiveUrl(cfg.workspaceUrl, ev.channel, ev.itemTs, entry.threadTs !== TOP_LEVEL && entry.threadTs !== ev.itemTs ? entry.threadTs : undefined) : `message ${ev.itemTs} in ${placeName(cfg, ev.channel)}`
    const [emoji, tone] = ev.reaction.split('::skin-tone-')
    const item: Item = { ts: ev.eventTs, user: ev.user, kind: 'reaction', text: `reacted :${emoji}:${tone ? ` (skin tone ${tone})` : ''} to ${link}` }
    this.host.delivery.enqueueReaction(entry, item, mark, cfg)
    return 'accepted'
  }

  /** The bot's own message in a conversation, noted where its place hears reactions, so a reaction on it finds the conversation. */
  private noteOwn(cfg: ConversationConfig, ev: SlackMessageEvent, threadTs: string, app: string): void {
    if ((placeOptions(cfg, ev.channel)?.reactions ?? 'off') === 'off') return
    const entry = this.host.get(ev.channel, threadTs, app)
    if (!entry || entry.ours?.includes(ev.ts)) return
    entry.ours = [...(entry.ours ?? []), ev.ts].slice(-OURS_KEEP)
    this.host.persist()
  }

  /**
   * The apps this thread is bound through, the one most recently active in it first (hydra.toml order breaks a tie): each opened a
   * conversation in it, so each is in the channel whatever the membership cache says, and the first is `boundApp`, which keeps the
   * thread's untagged follow-ups.
   */
  private boundThrough(cfg: ConversationConfig, channel: string, threadTs: string): string[] {
    const order = Object.keys(cfg.hydra.slackApps)
    return order.filter(a => this.host.get(channel, threadTs, a)).sort((a, b) => this.host.get(channel, threadTs, b)!.lastEventAt - this.host.get(channel, threadTs, a)!.lastEventAt || order.indexOf(a) - order.indexOf(b))
  }

  /** `no-conversation`: an untagged reply passed over because its thread has no conversation in it. `dropped`: turned away and counted, which a second look must not repeat or undo. */
  private classify(ev: SlackMessageEvent, cfg: ConversationConfig): HandleOutcome | 'no-conversation' | 'dropped' {
    // A message dropped before anything is counted or logged is said for a DM, and where `say`, where silence reads as a lost message (channels carry far too many to name).
    const skip = (why: () => string, say = false): HandleOutcome => { if (say || isDm(ev.channel) || cfg.directory.isGroupDm?.(ev.channel)) this.host.deps.log(`daemon: slack connector: dropped ${ev.channel} ${ev.ts} from ${ev.user ?? ev.botId ?? 'unknown'} (${this.host.appName(ev.app)}): ${why()}\n`); return 'ignored' }
    if (!PLAIN_SUBTYPES.has(ev.subtype)) return skip(() => `the message has subtype ${ev.subtype}, which is not heard`)

    const app = appOfEntry(cfg)
    const botId = cfg.botId ?? this.host.botIds.get(app)
    const own = ev.user === cfg.botUserId || (!!ev.botId && ev.botId === botId)
    // A sibling hydra app is never heard, declared or not: two of ours answering each other would loop. Its own events may carry only a user, so its ids are known too.
    const others = Object.entries(cfg.identities ?? {}).filter(([a]) => a !== app).map(([, i]) => i)
    const sibling = !own && others.some(i => i.botUserId === ev.user || (!!ev.botId && i.botId === ev.botId))
    if (sibling) return skip(() => `it is from another hydra app's bot`)
    // A DM is one conversation per channel, whoever is in it; a group DM is treated alike, though its id looks like a channel's.
    const dm = isDm(ev.channel) || !!cfg.directory.isGroupDm?.(ev.channel)
    const isReply = !!ev.threadTs && ev.threadTs !== ev.ts
    // A DM's top-level messages are one conversation. Anywhere else, a top-level message is its thread's first: the
    // conversation is that thread, bound when this message arrives. A thread inside a DM is a thread like any other.
    const threadTs = dm && !isReply ? TOP_LEVEL : ev.threadTs ?? ev.ts
    // Another app's bot is heard when hydra.toml declares it as a person, and then as that person; an undeclared one is not, in a thread bound to a session
    // too. Said when it tags us, so its sender is not left to silence.
    // Under the operator's account any mark of an app is enough, `botId` or not: what an app posts there must never pass for the operator's own words.
    // Under anyone else's it takes a `botId`: that account has no standing to protect, and dropping the post could lose a person's message.
    const asOperator = !own && !!ev.byApp && identify(cfg.hydra, addressOf(ev.user)).operator
    const undeclared = !own && !!ev.botId && !hearsApp(cfg.hydra.people, cfg.hydra.operator, addressOf(ev.user))
    if (asOperator || undeclared) {
      // Accepted before (declared then, or under an earlier rule) and replayed: let go, settled and said, as a refused one is.
      const held = this.host.get(ev.channel, threadTs, app)
      if (held?.owed?.includes(ev.ts)) {
        this.host.notices.drop('refused', held, [ev.ts], asOperator ? `it was accepted before, but an app posted it under the operator's account, so it is not the operator's own message` : `it is from another app, accepted before, that hydra.toml no longer declares`)
        this.host.delivery.settle(keyOf(held), held, [ev.ts])
        return 'refused'
      }
      return skip(() => asOperator ? `an app posted it under the operator's account, so it is not the operator's own message` : `it is from another app that hydra.toml does not declare`, (!!held || (!!ev.text && tagRe(cfg.botUserId).test(ev.text))) && this.host.notices.droppedOnce(`app:${scoped(app, ev.channel)}:${ev.ts}`))
    }
    const tagged = !own && !!ev.text && tagRe(cfg.botUserId).test(ev.text)
    // The apps the text tags, first tag first: what decides which of several apps in a channel answers.
    const mentioned = own ? [] : mentionedApps({ [app]: { botUserId: cfg.botUserId }, ...cfg.identities }, ev.text)
    // A DM is this app's alone. In a channel, the apps whose bot is in it (a cache the connections share).
    // An app this thread is already bound through is in the channel too: it keeps its untagged follow-ups (`boundApp`), even while its connection is down.
    // A tagged app with no connection is taken to hear its tag: it is the owning app and catches it up, so no other app answers in its place.
    const through = dm ? [] : this.boundThrough(cfg, ev.channel, ev.threadTs ?? ev.ts)
    const connected = cfg.connected?.()
    const unreachable = connected ? mentioned.filter(m => m !== app && !connected.includes(m)) : []
    // A tagged app with the operator's token hears every channel the operator is in, its bot a member or not: its tag reaches it.
    const viaOperator = dm ? [] : mentioned.filter(m => m !== app && !!cfg.hydra.slackApps[m]?.operatorTokenEnv)
    const heardBy = dm ? [app] : [...new Set([app, ...(cfg.heardBy?.(ev.channel) ?? []), ...through, ...unreachable, ...viaOperator])]
    // A tagged app whose membership was never read may or may not receive the message. It is the owning app only when no tagged app is known to
    // hear it: a tag then reaches it rather than vanishing (rule 1: a tag goes to the tagged app, in a bound thread too), and a known hearer
    // is never outranked by a guess. Only a tag makes a guess, so an untagged follow-up still goes to the app the thread is bound through.
    const unread = dm || own ? [] : (cfg.unread?.(ev.channel, mentioned.filter(m => m !== app)) ?? [])
    const guessed = mentioned.some(m => heardBy.includes(m)) ? [] : unread
    heardBy.push(...guessed)
    // Tagged apps known unable to hear it: bot read as not in the channel, and no operator token.
    const unheard = dm || own ? [] : mentioned.filter(m => m !== app && !heardBy.includes(m) && !unread.includes(m))
    const at = placesOf(cfg, ev.channel)
    // A DM with a person, or a group DM: the bot is not (or only) a member, and nothing has said it should answer there.
    const inNoBotDm = dm && !at.some(isDmPlace)
    // An ask of the bot: a tag, or a DM with it. One turned away is recorded (`noRoute`) and gets the 🚫; chatter, and anything in a DM the bot is not part of, is neither.
    const asksBot = (tagged || dm) && !inNoBotDm
    if (this.host.delivery.inflightHas(watchKey(app, ev.channel, threadTs), ev.ts)) return skip(() => `it is in flight already`)
    if (own) this.noteOwn(cfg, ev, threadTs, app)
    if (dm && own) return skip(() => `it is the bot's own message in a DM`)
    const existing = this.host.get(ev.channel, threadTs, app)
    // A hydra session's own thread opens no conversation. Before routing: it is no one's to refuse, tag-cap or answer.
    const hosted = this.host.isHosted(ev.channel, threadTs)
    if (hosted && !existing) return skip(() => `it is in a hydra session's own thread`)
    const boundApp = through[0]
    // With the operator's token the app hears every channel, DM and group DM the operator is in. Hearing is not delivering: a place no
    // rule, `[places]` entry or open conversation names is nobody's, passed over before it opens, counts, reacts to or owes
    // anything. The bot's own DM is the one place that needs no name (the operator's goes to `main`). A tag in a channel still gets its
    // answer, as it would without the token; a DM with a person or a group DM never does, since nothing there asked the bot.
    if (!existing && !at.some(isDmPlace) && !namedPlace(cfg, at, app) && (inNoBotDm || (!tagged && cfg.hydra.slackApps[app]?.operatorTokenEnv))) {
      const passed = skip(() => `no rule, [places] entry or open conversation names this place, and it is not a DM with the bot`)
      return isReply && !tagged && !dm ? 'no-conversation' : passed
    }

    if (own) {
      // The bot's own top-level post opens a conversation, bound to whoever hears there. Its replies are not echoed back.
      if (isReply) return skip(() => `it is a reply by the bot itself`)
      // Already recorded: a deep pass rereads the thread and Slack always returns its parent. Seen before, so not missed.
      if (existing?.delivered?.includes(ev.ts)) return skip(() => `it was already delivered`)
      const to = listenerOf(cfg, ev.channel)
      if (!to) return skip(() => `no one listens where the bot posted`)
      const entry = this.host.watch(ev.channel, threadTs, to, undefined, app, 'ambient', undefined, ev.ts)   // a scheduled post never pushes out a person's thread
      if (!entry) {
        this.host.notices.drop('table-full', { app, channel: ev.channel, threadTs, specialist: to }, [ev.ts], `the conversation table is full (${cfg.maxConversations}), so the bot's own post opens no conversation and replies to it will not be delivered`)
        return 'dropped'
      }
      markSeen(entry, ev.ts) // its own words are never owed to the specialist
      this.host.persist()
      return 'subscribed'
    }

    // A DM is addressed to the bot by being one, and so is every message in a conversation whose binding still holds (route decides that).
    const addressed = dm || tagged || (!!existing && !existing.specialist)
    if (existing?.delivered?.includes(ev.ts)) return skip(() => `it was already delivered`)
    // Posted before its conversation opened, and read only now: the conversation does not let it in. It is heard if it would have been then, with no conversation here.
    if (ev.reread && existing && !tagged && !dm && !existing.owed?.includes(ev.ts) && cmpTs(ev.ts, existing.openedTs) < 0
      && route(cfg.hydra, { from: addressOf(ev.user), at, addressed: false, app }).fate !== 'deliver') return skip(() => `it was posted before its conversation opened`)
    // A person's tag in a thread bound to a session is for whoever answers a fresh one here, when someone does: they take the thread, and the session is told.
    // Another app's tag does not: it is delivered to the session like any message in the thread, so two apps cannot trade a thread between sessions by tagging.
    // A catch-all and a router take only what nothing is bound to, so neither takes a thread from a session: the fresh route is read without them.
    // Nor does a tag posted before the session's bind and found only now: the bind came later and stands, and the tag goes to the session.
    // Not in a thread that has since become a session's own: the listener is let go at delivery (`releasedByHost`), and no specialist takes it.
    // (Our clock against Slack's: a few seconds apart, a tag right at the bind may go either way, to one of the two.)
    const beforeBind = !!ev.reread && !!existing && Number(ev.ts) * 1000 < (existing.boundAt ?? existing.createdAt)
    if (tagged && !ev.botId && !hosted && !beforeBind && existing?.specialist && isSessionThread(existing.specialist)) {
      const fresh = route(withoutFallbacks(cfg.hydra), { from: addressOf(ev.user), at, addressed: true, app })
      if (fresh.fate === 'deliver') {
        const from = existing.specialist
        this.host.setBinding(existing, fresh.to, undefined, { by: HYDRA_ACTOR, reason: 'taken' })   // the session's hold goes with its binding: the specialist's own binds count it, and it can be let go
        this.host.persist()
        this.host.deps.log(`daemon: slack connector: ${conversationId(existing)} was tagged; ${fresh.to} answers here, so it takes the thread from the session listening in ${from}\n`)
        this.host.deps.alert?.(`ℹ️ Someone tagged the bot in ${conversationId(existing)}, so ${fresh.to} took it, since it answers there. This session no longer hears it.`, from)
      }
    }
    // Several apps heard it: one is the owning app, fixed by whichever connection decides first, so every copy of the message agrees.
    // Past that the message is this app's alone, and routes as if no other app had heard it.
    const decide = () => owningApp(cfg.hydra, { app, heardBy, mentioned, ...(boundApp && { boundApp }), at })?.app ?? app
    const owning = dm ? app : cfg.decideOwningApp ? cfg.decideOwningApp(ev.channel, ev.ts, decide) : decide()
    // Standing down for a tagged app that was only guessed to hear it: if its bot is not in the channel, nobody answers. Said once per app and channel.
    if (owning !== app && guessed.includes(owning) && this.host.notices.guessedOnce(`${scoped(owning, ev.channel)}`)) this.host.deps.log(`daemon: slack connector: a tag of ${this.host.appName(owning)} in ${ev.channel} is left to it, but whether its bot is in the channel could not be read; if it is not, nobody answers. Add channels:read and groups:read to that app and reinstall it\n`)
    if (owning !== app) return skip(() => `another app is the owning app`)
    const d = route(cfg.hydra, { from: addressOf(ev.user), at, addressed, ...(tagged && !dm && { tagged }), app, ...(existing?.specialist && { bound: existing.specialist }) })
    if (d.fate === 'ignored') {
      // A tag of an app that can't hear it, with nothing here to answer it instead: counted, logged and reacted to, never silent.
      if (unheard.length) this.host.notices.noRoute(ev, app, threadTs)
      if (unheard.length) this.host.notices.refuse({ ...ev, app }, threadTs, `it tags ${unheard.map(a => this.host.appName(a)).join(', ')}, whose bot is not in this channel and which has no operator token, so no app can take it: invite that bot to the channel`, 'unrouted', true)
      const passed = skip(() => `routing ignored it: ${d.trace.filter(t => !t.matched).map(t => t.why).join('; ') || 'no reason given'}`)
      return unheard.length ? 'dropped' : isReply && !existing ? 'no-conversation' : passed
    }
    // Refused or unrouted before anything is counted, watched or owed: a sender `reachable_by` does not admit costs nothing.
    // Only a mention or a DM gets the 🚫: chatter in a bound thread by someone not allowed is passed over quietly.
    if (d.fate === 'unrouted' || d.fate === 'refused') {
      const why = d.fate === 'refused' ? d.why : 'no specialist hears this place'
      // Accepted earlier and still owed (a replay): losing it now is a drop, settled and surfaced, not a fresh refusal.
      if (existing?.owed?.includes(ev.ts)) {
        this.host.notices.drop(d.fate, existing, [ev.ts], `it was accepted, but now ${why}`)
        this.host.delivery.settle(keyOf(existing), existing, [ev.ts])
        return d.fate
      }
      if (asksBot) this.host.notices.noRoute(ev, app, threadTs, 'none', tagged)
      // The 🚫 is for the bot's own DMs and for tags in channels. A DM with a person or a group DM is logged and counted, never reacted to: the bot is not part of it.
      this.host.notices.refuse({ ...ev, app }, threadTs, why, d.fate, !inNoBotDm && (d.fate === 'refused' ? dm || tagged : tagged && !dm))
      return d.fate
    }

    // The cap guards against tagging open conversations in a loop. In one already open, the same words untagged would be delivered anyway.
    if (!existing && tagged && !this.allowMention({ ...ev, app }, threadTs, d.to, cfg, !inNoBotDm)) return 'dropped'
    // A conversation opened by untagged chatter may take only half the table: the rest stays free for mentions and DMs.
    const ambient = !existing && !tagged && !dm
    const half = Math.floor(cfg.maxConversations / 2)
    const entry = existing ?? this.host.watch(ev.channel, threadTs, d.to, ev.user, app, ambient ? 'ambient' : 'any', ambient ? half : undefined, ev.ts)
    if (!entry) {
      const chatterFull = ambient && this.host.list().filter(e => e.ambient && !oneOff(e)).length >= half
      const why = chatterFull ? `conversations opened by untagged chatter already hold half the conversation table (${half} of ${cfg.maxConversations}) and none has been quiet an hour with nothing owed; a tag still opens one`
        : `the conversation table is full (${cfg.maxConversations}) and none in it has been quiet an hour with nothing owed; unbind a conversation`
      // A tag or a DM with the bot gets the 🚫, as a refused one does; untagged chatter, a DM with a person or a group DM never does.
      if (this.host.notices.drop('table-full', { app, channel: ev.channel, threadTs, specialist: d.to }, [ev.ts], why) && asksBot) { this.host.notices.noRoute(ev, app, threadTs, 'table-full', tagged); this.host.notices.turnedAway({ ...ev, app }) }
      return 'dropped'
    }
    // Found late, and it would have opened the conversation sooner: the replies since that are read with it are part of it too.
    if (ev.reread && !openedByBind(entry) && cmpTs(ev.ts, entry.openedTs) < 0) { entry.openedTs = ev.ts; this.host.persist() }
    if (ambient) { entry.ambient = true; this.host.persist() }
    // A new conversation, one whose specialist is gone (routed anew), or a rename through `renamed_from`: the binding takes the current id.
    // A rename keeps whoever holds it by hand; a specialist that is gone took its hold with it.
    if ((d.bind || d.via === 'binding') && entry.specialist !== d.to) { this.host.setBinding(entry, d.to, d.bind ? undefined : entry.boundBy, { by: HYDRA_ACTOR, reason: d.bind ? 'rerouted' : 'renamed' }); this.host.persist() }
    entry.lastEventAt = this.host.deps.now()
    const kind = dm ? 'dm' : tagged ? 'mention' : 'follow-up'
    // A tag the app's router takes is answered at once with a 👀 from the app that heard it, whatever the place's `ack` says: the router (a session
    // that may have to start) takes a while. Also a tag in a thread still bound to a router specialist; `main` is not told apart from main.
    if (d.via === 'router') this.host.deps.log(`daemon: slack connector: → router ${spelledBare(d.to)} for ${keyOf(entry)} (ts ${ev.ts})\n`)
    if (kind === 'mention' && (d.via === 'router' || (d.to !== MAIN && d.to === routerOf(cfg.hydra, app)))) {
      const slack = this.host.actions.get(appOfEntry(entry))
      if (slack) this.host.notices.reactAs(slack, entry.app, entry.channel, ev.ts, ROUTED_REACTION)
    }
    this.host.delivery.enqueue(entry, { ts: ev.ts, user: ev.user, kind, text: ev.text ?? '', ...(ev.files?.length && { files: ev.files }), routed: { via: d.via, tagged } }, cfg)
    return kind
  }

  /**
   * Which bound app in `(channel, threadTs)` owns an edit of `msgTs`: the app that took the original message (`delivered`, `owed`,
   * `pending`, or `inflight`), else the most recently active bound app (`boundThrough`, hydra.toml order breaks ties), so one session
   * is told in normal ordering (in a rare two-app root race, both apps could briefly see themselves as the fallback owner).
   */
  private editOwnerApp(cfg: ConversationConfig, channel: string, threadTs: string, msgTs: string, sender: ReturnType<typeof identify>): string | undefined {
    const liveBound = this.boundThrough(cfg, channel, threadTs).filter(a => {
      const e = this.host.get(channel, threadTs, a)
      if (!e?.specialist) return false
      const to = currentId(cfg.hydra, e.specialist)
      return isLive(cfg.hydra, to) && !refusal(cfg.hydra, to, sender, { app: a })
    })
    const holder = liveBound.find(a => {
      const e = this.host.get(channel, threadTs, a)!
      const k = keyOf(e)
      return !!e.delivered?.includes(msgTs) || !!e.owed?.includes(msgTs)
        || !!e.edits?.[msgTs] || !!e.owedEdits?.[msgTs]
        || this.host.delivery.pendingHas(k, msgTs) || this.host.delivery.pendingHasEdit(k, msgTs)
        || this.host.delivery.inflightHas(k, msgTs)
    })
    return holder ?? liveBound[0]
  }

  /** Validate operator identity, and that no app posted the message, for an edit event. Returns the operator Sender, or undefined. */
  private operatorEditSender(ev: SlackMessageEvent, cfg: ConversationConfig, liveChange: boolean): ReturnType<typeof identify> | undefined {
    if (cfg.hydra.slackDeliverEdits === false) return undefined
    if (!ev.edited || !TS_RE.test(ev.edited.ts) || !ev.user || !ev.edited.user || ev.byApp) return undefined
    if (liveChange ? !HUMAN_SUBTYPES.has(ev.innerSubtype) : !HUMAN_SUBTYPES.has(ev.subtype)) return undefined
    const app = appOfEntry(cfg)
    const botId = cfg.botId ?? this.host.botIds.get(app)
    const own = ev.user === cfg.botUserId || (!!ev.botId && ev.botId === botId)
    const others = Object.entries(cfg.identities ?? {}).filter(([a]) => a !== app).map(([, i]) => i)
    if (own || others.some(i => i.botUserId === ev.user || (!!ev.botId && i.botId === ev.botId))) return undefined
    if (ev.edited.user !== ev.user) return undefined
    const sender = identify(cfg.hydra, addressOf(ev.user))
    return sender.operator ? sender : undefined
  }

  /**
   * Live-only: the operator's own edit (`message_changed`) to their own message in an already-bound conversation.
   * Never opens a conversation, moves a binding, changes which app answers, counts a tag, or adds a 🚫 reaction.
   */
  private classifyEdit(ev: SlackMessageEvent, cfg: ConversationConfig): HandleOutcome {
    const sender = this.operatorEditSender(ev, cfg, true)
    if (!sender) return 'ignored'
    // Live message_changed fires on link unfurls, reply-count updates and attachment-only changes too: require a real text change.
    const text = ev.text ?? ''
    if (ev.previousText === undefined || text === ev.previousText) return 'ignored'
    const app = appOfEntry(cfg)
    const dm = isDm(ev.channel) || !!cfg.directory.isGroupDm?.(ev.channel)
    const isReply = !!ev.threadTs && ev.threadTs !== ev.ts
    const threadTs = dm && !isReply ? TOP_LEVEL : ev.threadTs ?? ev.ts
    const existing = this.host.get(ev.channel, threadTs, app)
    if (!existing?.specialist) return 'ignored'
    const to = currentId(cfg.hydra, existing.specialist)
    if (!isLive(cfg.hydra, to) || refusal(cfg.hydra, to, sender, { app })) return 'ignored'
    if (!dm && this.editOwnerApp(cfg, ev.channel, existing.threadTs, ev.ts, sender) !== app) return 'ignored'
    if (hasDeliveredEdit(existing, ev.ts, ev.edited!.ts)) return 'ignored'
    const key = keyOf(existing)
    // Original still in the coalescing window: the one exception — update its text in place so the session gets the latest text once.
    const updated = this.host.delivery.updatePending(key, ev.ts, text, ev.edited!.ts)
    if (updated === 'updated') return 'edit'
    if (updated === 'stale') return 'ignored'
    if (this.host.delivery.inflightHasEdit(key, ev.ts, ev.edited!.ts)) return 'ignored'
    if (!this.host.delivery.enqueueEdit(existing, { ts: ev.ts, editedTs: ev.edited!.ts, user: ev.user, kind: 'edit', text }, cfg)) return 'ignored'
    return 'edit'
  }

  /**
   * Single-message retry of an already-owed live edit (never goes down the fresh path, never touches cursors or `delivered`).
   * Returns `'edit'` when enqueued, else `'ignored'` (clearing `owedEdits[ts]` when already delivered or no longer eligible).
   */
  retryOwedEdit(channel: string, threadTs: string, ev: SlackMessageEvent): HandleOutcome {
    const cfg = this.host.deps.config(ev.app)
    if (!cfg || !TS_RE.test(ev.ts)) return 'ignored'
    const app = appOfEntry(cfg)
    const entry = this.host.get(channel, threadTs, app)
    if (!entry?.owedEdits?.[ev.ts]) return 'ignored'
    if (cfg.hydra.slackDeliverEdits === false) { this.host.delivery.clearAllOwedEdits(entry); return 'ignored' }
    const clearOwed = () => { delete entry.owedEdits![ev.ts]; if (!Object.keys(entry.owedEdits!).length) delete entry.owedEdits; clearWaitIfDone(entry); this.host.persist() }
    const sender = this.operatorEditSender(ev, cfg, false)
    const to = entry.specialist ? currentId(cfg.hydra, entry.specialist) : undefined
    if (!sender || !to || !isLive(cfg.hydra, to) || refusal(cfg.hydra, to, sender, { app })) { clearOwed(); return 'ignored' }
    const owedTs = entry.owedEdits[ev.ts]
    const editedTs = cmpTs(ev.edited!.ts, owedTs) > 0 ? ev.edited!.ts : owedTs
    if (hasDeliveredEdit(entry, ev.ts, editedTs)) { clearOwed(); return 'ignored' }
    const key = keyOf(entry)
    if (this.host.delivery.inflightHasEdit(key, ev.ts, editedTs)) return 'ignored'
    if (!this.host.delivery.enqueueEdit(entry, { ts: ev.ts, editedTs, user: ev.user, kind: 'edit', text: ev.text ?? '' }, cfg)) return 'ignored'
    return 'edit'
  }

  /** One person tagging in a loop must not be able to keep opening watches and filling the specialist. `react`: false in a DM with a
   *  person or a group DM, where the bot is not part of it and a dropped tag is logged and counted, never reacted to. */
  private allowMention(ev: SlackMessageEvent, threadTs: string, to: string, cfg: ConversationConfig, react: boolean): boolean {
    const user = ev.user
    if (!user) return true
    const now = this.host.deps.now()
    const recent = (this.mentionTimes.get(user) ?? []).filter(t => now - t < MENTION_WINDOW_MS)
    if (recent.length >= cfg.maxMentionsPer10Min) {
      this.mentionTimes.set(user, recent)
      if (this.host.notices.drop('tag-cap', { app: ev.app, channel: ev.channel, threadTs, specialist: to }, [ev.ts], `${user} tagged the bot ${recent.length} times in 10 minutes outside watched threads (maxMentionsPer10Min)`) && react) { this.host.notices.noRoute(ev, appOfEntry(ev), threadTs, 'tag-cap'); this.host.notices.turnedAway(ev) }
      return false
    }
    recent.push(now)
    this.mentionTimes.set(user, recent)
    return true
  }
}
