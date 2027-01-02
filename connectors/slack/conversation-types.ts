// What a Slack conversation is made of: its entry, the config and deps the table runs on, the limits, and the outcome and drop names. Types plus the constants that go with them; the table is watch.ts, and its verbs are intake.ts, delivery.ts and notices.ts.
import type { Talk } from '../../shared/web-api.js'
import type { Guard, HydraConfig } from '../../config/types.js'
import type { Apps } from './app.js'
import type { GuardInput, GuardVerdict } from '../../infra/guard.js'
import type { DeliverOutcome } from '../../app/targets.js'
import type { LinePoster } from './lines.js'
import type { BindReason, UnbindReason } from '../../shared/events.js'

/** Where a delivery goes: a specialist (or `main`), and the conversation it is for, so a per-conversation specialist can give it its own session. */
export type RouteTarget = { to: string; conversation?: string }

/** Who binds by hand, not by routing: a session's tool, a reply's thread (`home`: a post to its `home_place`), the operator's CLI, a router's hand-off. */
export const BOUND_BY = ['tool', 'home', 'cli', 'router'] as const
export type BoundBy = typeof BOUND_BY[number]

/** An attachment as an event carries it. */
export type SlackFile = { id: string; name: string; size?: number; url?: string; mimetype?: string
  /** Slack's own whole transcript of an audio clip, when it had one by the time the event was read (`platformTranscriptText`). */
  transcript?: string }
/** An attachment as the session reads it: where it was saved, or why it was not. */
export type FileRef = { name: string; size?: number; path?: string; note?: string }

/** What the watcher may do in Slack, through one app: react (the ack, and 🚫 on a refused or unrouted mention or DM) and download the files it reads. */
export type SlackActions = {
  download: (url: string, dest: string, maxBytes: number) => Promise<void>
  /** A reaction as the bot; with `remove`, the bot's own taken off. */
  react: (channel: string, ts: string, name: string, remove?: boolean) => Promise<void>
}

/** Who is on the other end of a DM channel: the bot, or a Slack user. */
export type DmOtherParty = 'bot' | { user: string }

/**
 * Slack channel names, from conversations.list: id → name (without `#`) and back. Empty without channels:read or groups:read.
 * The DM questions are asked only of an app with the operator's user token, which hears DMs between the operator and others:
 * `otherPartyOf` is who a DM channel is with (undefined: not known, so the DM names no place), and `isGroupDm` whether a channel
 * is a group DM (its id looks like a channel's; the event said so). Without `otherPartyOf`, every DM is the bot's.
 */
export type SlackDirectory = {
  nameOf(id: string): string | undefined
  idOf(name: string): string | undefined
  otherPartyOf?(dm: string): DmOtherParty | undefined
  isGroupDm?(channel: string): boolean
}
export const NO_DIRECTORY: SlackDirectory = { nameOf: () => undefined, idOf: () => undefined }

/**
 * What the watcher reads for one app: `hydra.toml`, plus what that app's Slack connection learned (its own ids, the
 * workspace, channel names). Read per event, so an edit applies without a restart.
 */
export type ConversationConfig = {
  hydra: HydraConfig
  /** The app this connection is. Absent: the app named `default`. */
  app?: string
  /** Every connected app's bot ids, by app id (each connection's auth.test): `<@id>` of any of them in a text is a tag of that app. Absent: only this app. */
  identities?: Record<string, { botUserId: string; botId?: string }>
  /** The apps whose bot is in this channel (this one included), read from a cache the connections share; Absent: only this app. */
  heardBy?: (channel: string) => string[]
  /** Of these apps, the ones whose membership in this channel was never read. Absent: none. */
  unread?: (channel: string, apps: string[]) => string[]
  /** The apps with a live connection. A tagged app with none will catch the message up itself, so no other answers it. Absent: all. */
  connected?: () => string[]
  /** The owning app of a message, fixed by whichever connection asks first, so the other connections' copies agree. Absent (one app): decided on the spot. */
  decideOwningApp?: (channel: string, ts: string, decide: () => string) => string
  /** The bot's Slack user id: `<@id>` in a message text is a tag. From auth.test. */
  botUserId: string
  /** Its bot id (`B…`), for message events that carry no `user`. From auth.test. */
  botId?: string
  /** Its bot's Slack handle, what `/invite @…` takes (a display name may have spaces). From auth.test. */
  botHandle?: string
  /** `https://<workspace>.slack.com`, for permalinks in deliveries. From auth.test. */
  workspaceUrl?: string
  directory: SlackDirectory
  idleExpiryMs: number
  /** Replies arriving within this window of each other are delivered as one message. */
  coalesceMs: number
  /** Upper bound on conversations: a tag from anyone creates one. */
  maxConversations: number
  /** Tags one person may land in ten minutes before the rest are dropped. */
  maxMentionsPer10Min: number
  /** Reactions one person may land in ten minutes before the rest are dropped. */
  maxReactionsPer10Min: number
}

/** The limits hydra.toml has no key for. */
export const SLACK_LIMITS = { idleExpiryMs: 7 * 86_400_000, coalesceMs: 4000, maxConversations: 50, maxMentionsPer10Min: 10, maxReactionsPer10Min: 30 } as const
/** The window the per-10-minute limits count in. */
export const MENTION_WINDOW_MS = 10 * 60_000

/**
 * A conversation: a Slack thread (or a DM's top level) and the specialist it is bound to. The binding is fixed when
 * its first message arrives; a config change re-routes only new conversations, and `bind_conversation` moves one.
 */
export type ConversationEntry = {
  /** The app that heard it, so every reply, reaction and reread goes through that app. Absent: the app named `default` (every entry stored before apps existed). */
  app?: string
  channel: string
  threadTs: string
  /** Where this conversation is bound: a specialist, main, or a session's own thread id. Absent only in a store written before bindings: its next message binds it. */
  specialist?: string
  /** Who opened it: the tagger's user id, `tool`, `home`, `cli` or `router` when a bind opened it, nothing for the bot's own post. Never changes. */
  mentionedBy?: string
  createdAt: number
  /** Where the conversation begins: the ts of the message that opened it, or just before its bind. A lost message found later that would have opened it sooner moves it back to itself; a bind's never moves. An older message is not part of it: it is heard only if it would be with no conversation here. */
  openedTs: string
  /** Where catch-up has read this thread up to, and so where the next read starts: `openedTs` until a read gets further. Each thread has its own, so one that could not be read, or not to its end, holds back no other. Only a read moves it: a message heard live says nothing of one lost before it. Unused for a DM's top level, which the channel cursor covers. */
  cursor: string
  /** Last matching event, delivered or not: the idle clock. */
  lastEventAt: number
  /** The last thing said here, by a person heard or the session answering, and the people heard: shown beside the session's web chat. */
  talk?: Talk
  /** ts of messages already delivered (recent ones, oldest dropped): the exact dedupe. */
  delivered?: string[]
  /** ts of messages accepted but not yet delivered. Persisted before sending; tells catch-up where to look. */
  owed?: string[]
  /** Opened by untagged chatter where `messages = "all"`: while owed or answered, such conversations take at most half the table; they idle out in a day. */
  ambient?: true
  /** Who holds it by hand (`BOUND_BY`): a session's tool, a reply's thread, the operator's CLI, a router's hand-off. Every bind by hand
   *  overwrites it; a binding moved by routing (a tag taking a thread from a session) clears it. Absent: routing's alone. Held: never evicted,
   *  and a session's (`tool`, `home`) counts toward its `TOOL_BIND_MAX` (`heldBySession`). */
  boundBy?: BoundBy
  /** Since when it has been bound as it is (our clock, as `createdAt`): a tag posted before that, and found only now, does not take it from a session. Every bind by hand sets it, and every change of specialist. Absent: bound since `createdAt`, or moved by a build that did not keep this, and then a tag lost between the two still takes it, as it did there. */
  boundAt?: number
  /** When the last message delivered to its specialist went, while no reply has followed (`touch` clears it): within `REPLY_WAIT_MS` the conversation is busy, not quiet, and is not let go. Not kept for chatter, which a specialist may rightly leave unanswered. */
  unansweredAt?: number
  /** When the guard first said deferred (exit 75) to an owed ts: `owed_max` counts from here. */
  deferredSince?: Record<string, number>
  /** `deferredSince`'s two older names, in a store written before the rename: read by `readOldNames`, never written. */
  heldSince?: Record<string, number>
  notNowSince?: Record<string, number>
  /** Since when it has waited for a session of its own (its specialist at `max_sessions`): its owed messages don't expire meanwhile, and the oldest waiter takes the next freed place. */
  waitingSince?: number
  /** Since when no session has been in the session thread this is bound to (see `VACANT_RELEASE_MS`). Set once, kept across restarts, cleared when a session is there again; a conversation bound to an empty thread starts its clock at the next reconcile (a session's death, or the hourly sweep). */
  vacantSince?: number
  /** Read with the operator's user token, because the bot is not in the channel: heard live through the app's events as the operator, and reread by every deep catch-up. Absent: the bot reads it. */
  via?: 'user'
  /** `<message ts>:<reaction>:<user>` of the reactions already delivered (recent ones, oldest dropped): the exact dedupe, so Slack sending an event again, or a person adding it twice, delivers once. Never in `delivered`: that is built from messages, and a catch-up cursor follows it. */
  reacted?: string[]
  /** ts of the bot's own messages in this conversation (recent ones, oldest dropped), kept only where the place hears reactions: Slack's reaction event names the message, not its thread, so this is how a reaction on the bot's reply is found. */
  ours?: string[]
  /** `<message ts>` to the latest delivered `<edited.ts>` for operator edits (recent ones, oldest dropped): exact dedupe shared by the live path and catch-up. Never in `delivered`, which holds message ts only. */
  edits?: Record<string, string>
  /** `<message ts>` to the latest owed `<edited.ts>` for accepted operator edits not yet delivered: persisted before sending so catch-up refetches them. Never in `owed`, which holds message ts only. */
  owedEdits?: Record<string, string>
}

/** The fields of a Slack `reaction_added` event this module reads. */
export type SlackReactionEvent = {
  /** The app whose connection delivered it. Absent: `default`. */
  app?: string
  channel: string
  /** The message reacted to. */
  itemTs: string
  /** Who wrote that message, when Slack says. */
  itemUser?: string
  /** The emoji's name, as Slack gives it (`white_check_mark`). */
  reaction: string
  /** Who reacted. */
  user: string
  /** When they reacted: unique per reaction, and ordered with messages. */
  eventTs: string
}

/** `accepted`: it will be delivered to the conversation's session. `ignored`: it is nobody's, silently. */
export type ReactionOutcome = 'accepted' | 'ignored'

/** Slack's `edited` metadata on an edited message (live `message_changed` inner message, or `conversations.replies` / `conversations.history`). */
export type SlackMessageEdit = { user: string; ts: string }

/** The fields of a Slack `message` event this module reads. */
export type SlackMessageEvent = {
  /** Read back by a catch-up pass, not heard live: it may be older than what has happened here since. */
  reread?: true
  /** The app whose connection delivered it. Absent: `default`. */
  app?: string
  channel: string
  ts: string
  threadTs?: string
  user?: string
  botId?: string
  /** An app posted it, as itself or under a person's account (`postedByApp`). Under a person's account there may be no `botId`. */
  byApp?: true
  subtype?: string
  /** On a live `message_changed` event, the inner `message.subtype`. */
  innerSubtype?: string
  text?: string
  files?: SlackFile[]
  /** Present on a live `message_changed` event (`message.edited`). */
  edited?: SlackMessageEdit
  /** On a live `message_changed` event, `previous_message.text` (empty string when `previous_message` had no text). Absent when `previous_message` was not supplied. */
  previousText?: string
}

export type ConversationDeps = {
  now: () => number
  /**
   * The delivery's outcome as targets.ts gives it. A `permanent` failure (it can never be delivered: too large) is dropped,
   * never retried. `no-specialist` / `malformed` (exit 8: the binding names no such specialist, or a target hydra cannot read)
   * is kept owed, since a fixed config delivers it, and alerted. `wait` (its specialist runs `max_sessions` conversation sessions
   * already) is kept owed, and never expires while it waits. `fromOperator`: the operator wrote one of the messages in it (a reaction of theirs does not count).
   * `toldAt`: when they sent the last of those that is to the app (a tag, or a DM with it), ms; absent, the session only overhears them.
   */
  deliver: (target: RouteTarget, message: string, idempotencyKey: string, fromOperator?: boolean, toldAt?: number) => Promise<DeliverOutcome>
  /** One app's view, read per event so edits apply without a restart. Null: that app isn't connected, nothing is heard through it. Absent `app`: `default`. */
  config: (app?: string) => ConversationConfig | null
  /** Every app hydra.toml declares now, to name one in a message. Absent: each is named by its id. */
  apps?: () => Apps
  file: string
  log: (line: string) => void
  /** Slack user id to display name (users.info). Optional; deliveries carry the id either way. */
  resolveName?: (userId: string) => Promise<string | undefined>
  /** Where downloaded attachments go: `<dir>/<channel>/<file id>-<name>` for the app `default`, `<dir>/<app>/<channel>/<file id>-<name>` for any other. */
  filesDir?: string
  /**
   * For a file downloaded for the specialist `to`: when `to` reads only its own folder (a write-confined specialist: the state folder, where `filesDir` is, is denied to it),
   * copies the downloaded `src` into its inbox and returns the new path, which the delivery then carries instead. Returns undefined for any other specialist (the download's path stands);
   * rejects (or throws) when the inbox refuses the file (a link in its place, full), and the file is listed with why.
   */
  placeFile?: (to: string, src: string, name: string, conversation?: string) => string | undefined | Promise<string | undefined>
  /** Runs the guard. Defaults to the real subprocess; tests pass a fake. */
  guard?: (g: Guard, input: GuardInput) => Promise<GuardVerdict>
  /** A plain message to a person (not a session turn): how a drop is surfaced. `to`: the specialist it concerns, whose `home_place` should hear it. */
  alert?: (text: string, to?: string, app?: string) => void
  hosted?: (threadId: string) => boolean
  /** Whether the session in this thread may speak in a conversation bound to it (a plain session). Absent, or no session there: it only listens. */
  speaksIn?: (threadId: string) => boolean
  /** Shows a line in a session's own thread (connectors/slack/lines.ts). Absent: no lines. Given the thread of a session that hosts the conversation. */
  line?: LinePoster
  /** Called when a delivery settles with messages still owed under a changed binding so catch-up replays them right away. */
  onOwedMoved?: (entry: ConversationEntry) => void
  /** A conversation opened, changed hands or was let go. */
  onChange?: () => void
}

/** `refused`: `reachable_by` does not admit the sender. `unrouted`: a mention or DM no specialist hears. */
export type HandleOutcome = 'mention' | 'follow-up' | 'dm' | 'edit' | 'subscribed' | 'refused' | 'unrouted' | 'ignored'

/** Why an accepted (or would-be accepted) message will never be delivered. */
/** `refused` / `unrouted`: accepted and owed, then `reachable_by` or the config changed so it can no longer go anywhere. `unbound`: owed when its conversation was let go. */
export type DropKind = 'reaction-cap' | 'expired' | 'owed-full' | 'too-large' | 'tag-cap' | 'table-full' | 'guard' | 'catch-up-gap' | 'refused' | 'unrouted' | 'unbound'

/** An owed message that has waited past the health threshold: the conversation, who it is for, how many, how long, and why (with what to do). */
export type LateOwed = { conversation: string; to?: string; count: number; oldestAgeMin: number; cause: string }
export type ConversationStats = { refused: number; refusedBy: Record<string, number>; unrouted: number; dropped: Partial<Record<DropKind, number>> }

/** The reaction on a refused or unrouted mention or DM. Hydra's notices are reactions, never prose. */
export const REFUSED_REACTION = 'no_entry_sign'
/** The reaction on a tag that reaches the router: seen at once, before the router (a session that may have to start) has read it. */
export const ROUTED_REACTION = 'eyes'

/** Who changed a binding, for the event: a person or session (`by`, and the `why` they gave), or hydra itself (`by` is `hydra`, with a `reason`). */
export type BindingEvent = { by: string; why?: string; reason?: BindReason }
/** Who let a conversation go, for the event. */
export type Removal = { by: string; reason?: UnbindReason }
