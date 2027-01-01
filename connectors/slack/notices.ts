import { recordEvent } from '../../infra/events.js'
import { appOfEntry, conversationId, unscopeKey } from '../../shared/slack-conversation.js'
import { isSessionThread } from '../../routing/route.js'
import { REFUSED_REACTION, SLACK_LIMITS, MENTION_WINDOW_MS, type SlackActions, type ConversationDeps, type ConversationEntry, type ConversationStats, type DropKind, type SlackMessageEvent } from './conversation-types.js'
import { isDm, addressOf, listenerOf } from './places.js'
import { keyOf, scoped, watchKey } from './entries.js'

/** What the notices need of the table: its deps, the apps' Slack actions, and what an app is called. */
export type NoticesHost = {
  deps: ConversationDeps
  actions: ReadonlyMap<string, SlackActions>
  appName(app: string | undefined): string
}

const NO_REACTION_RETRY_MS = 10 * 60_000
const NO_REACTION_KEEP = 500
/** Alerts of one kind closer together than this are one episode: alerted once. */
const ALERT_EPISODE_GAP_MS = 60 * 60_000
const NOTED_KEEP = 10_000

/**
 * What the table says when it will not or cannot deliver: refusals, drops, the 🚫 and the alerts, each said once per message or per episode.
 * It owns what it has already said (`noted`, `episodeStart`), the counts `hydra health` reads, and where a bot is known not to be.
 */
export class Notices {
  // Refusals and drops already logged, so a catch-up replay neither logs nor counts them twice. Insertion-ordered; oldest go first.
  // Two sets, so a flood of refusals cannot evict the drops (and re-count them on replay).
  private readonly noted = { refused: new Set<string>(), dropped: new Set<string>(), guessed: new Set<string>() }
  // Channels where an app's bot answered a reaction with "not in channel", by app and channel: no reaction is tried there again until the time here has passed.
  private readonly cannotReact = new Map<string, number>()
  private readonly stats_: ConversationStats = { refused: 0, refusedBy: {}, unrouted: 0, dropped: {} }
  private readonly episodeStart = new Map<string, number>()
  private readonly refusalTimes = new Map<string, number[]>()

  constructor(private readonly host: NoticesHost) {}

  /** Refusals and drops since the daemon started: what `hydra conversations` and `hydra health` count. */
  stats(): ConversationStats { return structuredClone(this.stats_) }

  /** True the first time a drop is told of for this fact: a replay of the same message is neither logged nor counted again. */
  droppedOnce(fact: string): boolean { return this.firstTime(this.noted.dropped, fact) }

  /** True the first time a guessed app is told of for this fact. */
  guessedOnce(fact: string): boolean { return this.firstTime(this.noted.guessed, fact) }

  private firstTime(set: Set<string>, fact: string): boolean {
    if (set.has(fact)) return false
    set.add(fact)
    if (set.size > NOTED_KEEP) set.delete(set.values().next().value!)
    return true
  }

  /** An ask of the bot no one took (a tag, or a DM with the bot) is a route event with no `to`, once per message: `via` says which step stopped it (`none`: no step took it, because its sender was refused, no place hears it, or it tags an app that cannot hear it; `tag-cap`; `table-full`), and `tagged` whether it was a tag. Chatter nobody takes, and anything in a DM the bot is not part of, are not recorded. */
  noRoute(ev: Pick<SlackMessageEvent, 'channel' | 'ts' | 'user'>, app: string, threadTs: string, via: 'none' | 'tag-cap' | 'table-full' = 'none', tagged = true): void {
    if (!this.firstTime(this.noted.refused, `route:${scoped(app, ev.channel)}:${ev.ts}`)) return
    recordEvent({ kind: 'route', app, conversation: conversationId({ app, channel: ev.channel, threadTs }), by: addressOf(ev.user), tagged, via })
  }

  /** `react`: a mention (refused or unrouted) or a refused DM, whose sender sees a 🚫; an unrouted DM is logged and counted, and gets no reply. A replay is neither logged, counted nor reacted to twice. */
  refuse(ev: Pick<SlackMessageEvent, 'app' | 'channel' | 'ts' | 'user' | 'botId'>, threadTs: string, why: string, fate: 'refused' | 'unrouted', react: boolean): void {
    if (!this.firstTime(this.noted.refused, `${scoped(ev.app, ev.channel)}:${ev.ts}`)) {
      if (isDm(ev.channel)) this.host.deps.log(`daemon: slack connector: dropped ${ev.channel} ${ev.ts} from ${ev.user ?? ev.botId ?? 'unknown'} (${this.host.appName(ev.app)}): ${fate} again, already said\n`)
      return
    }
    const who = ev.user ?? 'unknown sender'
    if (fate === 'unrouted') this.stats_.unrouted++
    else { this.stats_.refused++; this.stats_.refusedBy[who] = (this.stats_.refusedBy[who] ?? 0) + 1 }
    this.host.deps.log(`daemon: slack connector: ${fate} ${who} in ${watchKey(ev.app, ev.channel, threadTs)} (ts ${ev.ts}): ${why}\n`)
    if (react) this.turnedAway(ev)
  }

  /**
   * The 🚫 on a message hydra will not take (refused, unrouted, or dropped by the tag cap or a full table), so its sender sees it went nowhere.
   * Capped per sender like tags are: past the window, it is logged and counted only. Callers react once per message (a replay is not new).
   */
  turnedAway(ev: Pick<SlackMessageEvent, 'app' | 'channel' | 'ts' | 'user' | 'botId'>): void {
    const sender = ev.user ?? ev.botId
    if (sender) {
      const now = this.host.deps.now()
      const recent = (this.refusalTimes.get(sender) ?? []).filter(t => now - t < MENTION_WINDOW_MS)
      const over = recent.length >= (this.host.deps.config(ev.app)?.maxMentionsPer10Min ?? SLACK_LIMITS.maxMentionsPer10Min)
      if (!over) recent.push(now)
      this.refusalTimes.set(sender, recent)
      if (over) return
    }
    const slack = this.host.actions.get(appOfEntry(ev))
    if (slack) this.reactAs(slack, ev.app, ev.channel, ev.ts, REFUSED_REACTION)
  }

  /** A bot joined (or left) a channel: its reactions there are tried again at the next message, whoever it was. */
  reactionsMayWork(channel: string): void {
    for (const k of [...this.cannotReact.keys()]) if (unscopeKey(k).rest === channel) this.cannotReact.delete(k)
  }

  /**
   * A reaction through the app that heard the message, best effort. An app can hear a channel its bot is not in (with the operator's token), and there Slack
   * answers "not in channel": that is said once, and no reaction is tried there again for a while (the bot may be invited).
   */
  reactAs(slack: SlackActions, app: string | undefined, channel: string, ts: string, name: string): void {
    const where = scoped(app, channel)
    if ((this.cannotReact.get(where) ?? 0) > this.host.deps.now()) return
    void slack.react(channel, ts, name).catch(err => {
      const why = err instanceof Error ? err.message : String(err)
      if (/already_reacted/.test(why)) return
      if (/channel_not_found|not_in_channel/.test(why)) {
        this.cannotReact.delete(where)   // re-added last: the map is kept in the order of telling, so the oldest go first
        this.cannotReact.set(where, this.host.deps.now() + NO_REACTION_RETRY_MS)
        if (this.cannotReact.size > NO_REACTION_KEEP) this.cannotReact.delete(this.cannotReact.keys().next().value!)
        this.host.deps.log(`daemon: slack connector: the bot of ${this.host.appName(app)} is not in ${channel}, so it adds no reactions there (invite it to the channel to have them)\n`)
        return
      }
      this.host.deps.log(`daemon: slack connector: ${name} on ${channel} ts ${ts} failed: ${why}\n`)
    })
  }

  /** A message that will never be delivered: logged every time, counted, and alerted once per episode of its kind. False for a replay already dropped. */
  drop(kind: DropKind, where: Pick<ConversationEntry, 'app' | 'channel' | 'threadTs' | 'specialist'>, ts: string[], why: string, alert = true): boolean {
    const fresh = ts.filter(t => this.firstTime(this.noted.dropped, `${scoped(where.app, where.channel)}:${t}`))
    if (!fresh.length) return false
    this.stats_.dropped[kind] = (this.stats_.dropped[kind] ?? 0) + fresh.length
    // A session thread's owed messages go undelivered when no session is in it: say what to do.
    const vacantAdvice = where.specialist && isSessionThread(where.specialist) && (kind === 'expired' || kind === 'owed-full') ? '. These never reached a session: if none is running in this thread, resume one; or `unbind_conversation` to let the conversation go' : ''
    const line = `dropped ${fresh.length} Slack message${fresh.length === 1 ? '' : 's'} in ${keyOf(where)} (${kind}, ts ${fresh.join(', ')}): ${why}${vacantAdvice}`
    this.host.deps.log(`daemon: slack connector: ${line}\n`)
    // Keyed by kind and by who hears it: one specialist's trouble does not silence another's.
    const to = where.specialist ?? listenerOf(this.host.deps.config(where.app), where.channel)
    if (alert) this.alertOnce(`${kind}:${to ?? '-'}`, to, `⚠️ ${line[0].toUpperCase()}${line.slice(1)}. Further ${kind} drops within the hour are logged, not alerted; \`hydra conversations\` counts them.`, appOfEntry(where))
    return true
  }

  /**
   * One alert per episode. An episode is named by when it began: alerts with the same key within the hour after
   * that are its own, and are not sent; the first one after the hour starts a new episode. So a steady trickle is
   * still said once an hour, rather than never again.
   */
  alertOnce(key: string, to: string | undefined, text: string, app?: string): void {
    // One episode per app: an app's trouble neither silences nor repeats another's.
    key = `${appOfEntry({ app })}|${key}`
    const now = this.host.deps.now()
    const began = this.episodeStart.get(key)
    if (began !== undefined && now - began < ALERT_EPISODE_GAP_MS) return
    this.episodeStart.set(key, now)
    this.host.deps.alert?.(text, to, app)
  }

  /** More was heard in a channel between two finished reads than hydra remembers (`HEARD_KEEP`): what lies up to `upTo` is not read again, so that nothing is delivered twice. Counted and alerted like any drop. */
  heardFull(channel: string, upTo: string, app?: string): void {
    this.stats_.dropped['catch-up-gap'] = (this.stats_.dropped['catch-up-gap'] ?? 0) + 1
    const line = `so much was heard in ${channel} since catch-up last read it that it no longer looks for messages posted there up to ${upTo}; one the live stream lost before then was not delivered`
    this.host.deps.log(`daemon: slack connector: ${line}\n`)
    const to = listenerOf(this.host.deps.config(app), channel)
    this.alertOnce(`catch-up-gap:${to ?? '-'}`, to, `⚠️ Slack: ${line}.`, appOfEntry({ app }))
  }

  /**
   * Catch-up could not read everything since a channel's cursor in one pass: it read `read` messages, the oldest at
   * `oldestRead`, and moved on. What lies between the old cursor and that is not replayed. Counted and alerted like any drop.
   */
  catchUpGap(channel: string, cursor: string, oldestRead: string | undefined, read: number, app?: string): void {
    const fact = `gap:${cursor}`
    if (!this.firstTime(this.noted.dropped, `${scoped(app, channel)}:${fact}`)) return
    this.stats_.dropped['catch-up-gap'] = (this.stats_.dropped['catch-up-gap'] ?? 0) + 1
    const line = `catch-up read the newest ${read} messages in ${channel} since ${cursor} and moved on; anything between ${cursor} and ${oldestRead ?? 'them'} was not replayed, so a tag there was not delivered`
    this.host.deps.log(`daemon: slack connector: ${line}\n`)
    const to = listenerOf(this.host.deps.config(app), channel)
    this.alertOnce(`catch-up-gap:${to ?? '-'}`, to, `⚠️ Slack ${line}.`, appOfEntry({ app }))
  }
}
