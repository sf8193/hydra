/**
 * Chat gateway interface — platform-agnostic abstraction over Discord/Slack.
 *
 * The daemon imports a concrete gateway and calls these methods.
 * Each gateway handles its own connection lifecycle, message normalization,
 * and platform-specific API calls.
 */
import type { HomeBoard, OnYouFits } from '../shared/home-board.js'
import type { HomeLayout, ItemField } from '../shared/home-layout.js'
import type { FeedChange, Handoff, HandoffStyle } from '../shared/feed.js'
import type { PermissionGap } from '../shared/permission-gaps.js'
import type { ClassicBoard } from '../shared/home-board-classic.js'
import type { ChatPlatform } from '../config/types.js'
import type { GatewayProfile } from '../shared/gateways/profile.js'
import type { ChatAuthor } from '../shared/chat-entry.js'
import type { ChatResponse, PageEvent, SentFrom } from '../shared/web-api.js'

/** How a platform draws the Home board (ChatGateway.homeDrawing). */
export type HomeDrawing = { fits: OnYouFits; surface: string; /** The layout it draws when `[home.<surface>]` sets none; absent when the surface draws a board only when one is set (the Slack gateway's Home tab). */ layout?: HomeLayout; nests: boolean; /** The platform draws every item a group holds, however many (as many messages as it takes), not the first few and a count. */ uncut?: true; /** Every crashed session is its own need, a host's crash too, since each is restarted from its line; else a host's are one. */ eachCrash?: true; /** Keep live sessions idle past LONG_IDLE_MS as normal rows in `board.sessions` instead of collapsing them into `board.longIdle`. */ keepLongIdle?: true; /** One line of a feed (`[feeds.<id>]`) as text `send` takes: the item's fields in the order `line` gives, what changed as old → new, the session's own words inert. */ change: (c: FeedChange, line: readonly ItemField[]) => string; /** One case of a hand-off feed (`style = "handoffs"`) as text `send` takes: the tree shared/feed.ts handoffTree lays out, at the feed's `size` (`small` in the platform's small text where it has one), in the gateway's own markup; the session's own words inert. */ handoff: (h: Handoff, emoji: string, style: HandoffStyle) => string }

export type AttachmentInfo = {
  id: string
  name: string
  contentType: string | null
  size: number
  url: string
}

export type InboundMessage = {
  id: string
  channelId: string
  authorId: string
  authorUsername: string
  content: string
  isDM: boolean
  isThread: boolean
  isBot: boolean
  /** As `FetchedMessage.byHand`. False on one that is heard but is nobody's own words, such as a notice: it is delivered with no operator standing. */
  byHand: boolean
  parentChannelId: string | null
  hasExistingThread: boolean
  existingThreadId: string | null
  referenceMessageId: string | null
  effectiveThreadId: string | null  // normalized thread ID: in Discord = channelId when isThread; in Slack = channel:thread_ts
  attachments: AttachmentInfo[]
  createdAt: Date
  /** True when the gateway fetched this message after a gap in its connection: it was sent at `createdAt`, and arrives now. */
  late?: true
  sentFrom?: SentFrom
  /** The operator tapped a button that says it (Merge), and wrote nothing: it answers no question. */
  tapped?: true
}

/** What a gateway fetched again after an outage: messages handed on late, the older ones left past its per-conversation cap, and whether the gap was too long to fill. */
/** What the inbound path did with a message: nothing to say, it was a typed command that arrived late and was not run, or it went to the session of its thread, which `took` it or did not. */
export type InboundOutcome = void | 'not-run' | { took: Promise<boolean> }

/** `replayed`: delivered. `notRun`: typed commands that arrived late and were refused. `lost`: a replay that threw or timed out, its id already saved, so it is not retried. `overCap`: older messages left behind. `tooLong`: the gap was over the age bound. */
export type LateReport = { replayed: number; notRun: number; lost: number; overCap: number; tooLong: boolean }

/** The gateway's fill of its own downtime at boot: what it fetched (null: nothing), and the daemon's word that sessions are back to take it. */
export type BootBackfill = { done: Promise<LateReport | null>; release(): void }

export type SentMessage = {
  /** Digits (a Slack ts has one dot), larger for a later message: shared/rolling-notes.ts orders and reloads by them. */
  id: string
  channelId: string
}

export type ChannelInfo = {
  id: string
  name?: string
  isDM: boolean
  isThread: boolean
  parentId: string | null
  /** Slack: recipientId only available on DMs */
  recipientId: string
  sendable: boolean
}

export type FetchedMessage = {
  id: string
  authorId: string
  /** Whether the author wrote it by hand: false for an app's post, one made under a person's account too, and for the platform's own notices. */
  byHand: boolean
  /** An app posted it, under a person's account too. Set where an app can post as a person (Slack); absent elsewhere. */
  byApp?: true
  authorUsername: string
  content: string
  attachmentCount: number
  createdAt: Date
  /** When its text was last changed, as the platform marks it; absent when the platform marks no edit. */
  editedAt?: Date
  /** The id of the message it replies to, where the platform has a reply to one message (Discord; Slack has none). */
  repliesTo?: string
}

/** One page of a channel's or thread's messages. `next` reads the following page; absent once the history is read to its end. */
export type MessagePage = { messages: FetchedMessage[]; next?: string }

export type ThreadInfo = {
  id: string
  url: string
}

/** The earlier message a reply answers. `author` and `content` are null when the platform no longer has them; `byUs`: the bot sent it. */
export type ReplyContext = {
  id: string
  author: string | null
  content: string | null
  byUs: boolean
}

/** Saves one message's files, all or none, and returns their paths in order; rejects with the reason when a file is refused. */
export type InboxStore = (files: readonly { name: string; data: Uint8Array }[]) => Promise<string[]>

export type DownloadedFile = {
  path: string
  name: string
  contentType: string
  sizeKB: string
  /** The platform's own whole transcript of an audio file, when it gave one (`platformTranscriptText`): used before the sidecar. */
  platformTranscript?: string
}

export type ButtonDef = {
  id: string
  label: string
  style: 'success' | 'danger' | 'secondary'
  emoji?: string
}

export type ButtonClick = {
  userId: string
  customId: string
  messageContent: string
  /**
   * Whether the message the button is on was edited after it was posted: true, false, or undefined when the platform can't say.
   * Absent: this gateway can't tell. A feature whose message is never edited until it is decided reads any edit as tampering.
   */
  edited?: () => Promise<boolean | undefined>
  respond: (text: string, buttons?: ButtonDef[], opts?: Pick<SendOptions, 'card'>) => Promise<void>
  clearButtons: (text: string, opts?: Pick<SendOptions, 'card'>) => Promise<void>
}

export type ReactionEvent = {
  channelId: string
  messageId: string
  userId: string
  /** The person's name as the platform shows it, for the session that hears the reaction. */
  userName: string
  emoji: string
  // Where it happened, as on InboundMessage, so the daemon can tell whether it is allowed there.
  isDM: boolean
  parentChannelId: string | null
}

export type ThreadStarterInfo = {
  threadName: string
  starterUser: string
  starterContent: string
  starterId: string
}

/**
 * Sanitize an attachment filename for safe local storage.
 * - Strips leading dots (prevents hidden files)
 * - Replaces non-alphanumeric/dot/dash/underscore chars
 * - Truncates to maxLen chars (preserving extension when possible)
 * - Falls back to fallbackId if the result is empty
 */
export const COUNT_EMOJI = ['2️⃣', '3️⃣', '4️⃣', '5️⃣', '6️⃣', '7️⃣', '8️⃣', '9️⃣', '👨‍👩‍👦‍👦']
export const SUPERSCRIPT = ['⁰','¹','²','³','⁴','⁵','⁶','⁷','⁸','⁹']
export const SUBSCRIPT = ['₀','₁','₂','₃','₄','₅','₆','₇','₈','₉']

/** What a session's thread shows about its life. `respawned_session`: the session runs and has been respawned at least once (the Discord anchor shows the count as a digit). `done`: it ended on purpose (a kill that keeps nothing) and the thread is finished with; `killed`: it ended but the thread goes on or is going (a handoff, a replacement, a resumable idle end, a destroy). In memory only, recomputed from `respawnCount`: nothing stores it. */
export const ANCHOR_STATES = ['live', 'crashed', 'killed', 'done', 'respawned_session'] as const
export type AnchorState = typeof ANCHOR_STATES[number]

export type SessionVisualOpts = {
  state: AnchorState
  emoji: string
  sessionName: string
  model?: string
  description?: string
  topic?: string
  badge?: string
  respawnCount?: number
  paused?: boolean
  anchorChannelId?: string
  anchorMessageId?: string
}

/** Text on its way out, as a gateway's shapeOutbound left it, with the files that made (attached to the first chunk). */
export type Outbound = { text: string; files: string[] }

/** One use of the Home command: who typed it, where, and the two ways to answer them, each seen by them alone. */
export type HomeRequest = {
  userId: string
  /** The channel or thread it was typed in. */
  channelId: string
  /** Asked for every session, even from a session's thread. */
  all: boolean
  /** Optional holder filter (`who` option on `/action_items`): `you`, `me`, or an external holder name. */
  who?: string
  /** The most sessions the answer can show: past them, sessions are counted and their status is not read. */
  rows: number
  /** The fixed layout of the command typed (`/sessions`); absent, the gateway's default layout, which hydra.toml may set. */
  layout?: HomeLayout
  /** Shows them the board, as much of it as the platform's message limits hold. */
  answer(board: HomeBoard): Promise<void>
  refuse(text: string): Promise<void>
}

/** One autocomplete request for `/action_items`'s `who` option: who is typing, where, and what they typed so far. */
export type HomeAutocompleteRequest = {
  userId: string
  channelId: string
  all: boolean
  query: string
}

/** How one message is sent. */
export type MessageLoss = 'gone' | 'closed'

export type SendOptions = {
  replyTo?: string
  files?: string[]
  buttons?: ButtonDef[]
  unfurl?: boolean
  /** Small grey secondary text: Discord's `-#`, a Slack context block. */
  subtext?: boolean
  /** A line about the session's traffic that must still be there after a reload: passed to web only, which stores no message itself. */
  keep?: boolean
  /** Post without a notification (Discord's SUPPRESS_NOTIFICATIONS). A Slack thread reply is already no broadcast and pings no one extra, so it adds nothing there. */
  silent?: boolean
  /** Makes the post safe to try again: the same key sent twice yields one message (Discord's nonce; the Slack gateway has no such key, so a retried post there can duplicate). */
  nonce?: string
  /** One line naming who wrote the message, shown above it as subtext in the same message, so the two cannot come apart. */
  byline?: string
  /** The text is a decision card, hydra's own markdown: Slack draws its `**bold**` and clock time. Any other text, a tool's input among it, is shown exactly as written. */
  card?: boolean
  /**
   * Whose words the post holds, for a platform that shows them apart: a session's, saying which, or ones the session's log already
   * holds (`in-log`), so a platform that reads chats from the logs need not show them. Absent: hydra's notice.
   */
  author?: ChatAuthor | 'in-log'
}

/** What an edit may ask beyond the new text: a byline, the card drawing, and what becomes of the message's buttons (`edit`). */
export type EditOptions = Pick<SendOptions, 'byline' | 'card' | 'subtext'> & {
  /** As SendOptions.keep, of a message that is such a line. */
  keep?: boolean; clearButtons?: boolean; buttons?: ButtonDef[] }

/** A file made in memory to send, not one on disk. */
export type OutboundFile = { name: string; data: Buffer }

/** What a gateway with a page of its own offers the server behind it (app/web-server.ts). */
export type PageLink = {
  /** Hands every later event to `fn`; returns how to stop. */
  listen(fn: (event: PageEvent) => void): () => void
  /** The operator's user id. */
  operator(): string
  /** The operator writes `text` in `thread`: it goes the way any inbound message does. Returns its id. `key` goes out on the event; `tapped`: a button says it for them (InboundMessage.tapped), and is told whether the thread's session took it; `files` are waiting ones, by id (infra/web-files.ts). */
  post(thread: string, text: string, key: string, sentFrom: SentFrom, files?: readonly string[], opts?: { command?: true; tapped?: (took: boolean) => void }): string
  /** The server hands over how it puts a chat together, so the gateway's history reads answer with the chat the page shows. */
  setChatReader(chat: (thread: string) => ChatResponse): void
  /** The board changed in a way only the page reads: it asks for it again. */
  redraw(): void
}

export interface ChatGateway {
  /** Optional: told when a message in a thread went to main because no session is running there. */
  noSessionFor?(threadId: string): void
  /** Present where hydra serves the chat's page itself. */
  readonly page?: PageLink
  readonly platform: ChatPlatform
  readonly botId: string | null
  /** Optional: the name the bot is known by on this platform; the board's On me says whose move it is with it ("On me (hydra)"), so "me" is never read as the operator. */
  readonly botName?: string | null

  readonly canThreadInDM: boolean
  readonly dmThreadsAreExclusive: boolean
  /** `react` posts the emoji on the message. False: the call succeeds as a no-op and nothing shows, so it acknowledges nothing. */
  readonly postsReactions: boolean
  readonly maxMessageLength: number
  /** Files one message may carry. */
  readonly maxAttachments: number
  /** How `[threads] latest_status` shows here (its profile says, shared/gateways/profile.ts). */
  readonly closingStatus: GatewayProfile['closingStatus']
  /** Breaks this platform's own mention syntax, beyond `@`, in text nobody wrote for a chat. */
  defuseMentions?(text: string): string

  // Lifecycle
  start(token: string): Promise<void>
  stop(): Promise<void>
  /** The transport is connected now. */
  isConnected(): boolean

  // Resilience (optional — gateways implement if their transport needs it)
  forceReconnect?(): Promise<{ ok: boolean; message: string }>
  onReconnectAfterOutage?: (gapMs: number, late?: LateReport) => void
  /** Optional: the conversations this daemon listens in, which the gateway fetches again after a gap it could not resume. */
  backfillTargets?: () => string[]
  /** Optional: the fill of the daemon's own downtime at boot. It runs only after `release()`, once boot recovery has revived the sessions, and `done` settles with what it fetched (null: nothing). */
  readonly bootBackfill?: BootBackfill

  // Event registration
  onMessage(handler: (msg: InboundMessage) => Promise<InboundOutcome>): void
  /** Told when a thread is deleted: via `delete()` when a message-rooted platform (Slack) knows it deleted a thread root, or via a platform delete/tombstone event. Handlers are idempotent (`delete()` and platform echoes may both fire) and ignore unknown thread IDs. */
  onThreadDelete(handler: (threadId: string) => void): void
  /** Optional: told of every new message that appears in a thread, one the gateway sends, one it hears (live, or fetched again after a gap), by anyone (`authorId` when a person wrote it): the daemon keeps which is the newest, and whether the operator wrote after the note. Never an edit or a delete. */
  onMessageSeen?(handler: (threadId: string, messageId: string, authorId?: string) => void): void
  /** Told when a message in a thread (or an anchor message on platforms whose threads survive anchor deletion, like Discord) is deleted: via `delete()` when the thread id is known, or via a platform delete event. Always passes that thread's id (never a bare non-thread channel id); handlers are idempotent (a `delete()` call and its platform echo may both fire). Message-rooted platforms (Slack) emit `onThreadDelete` for thread-root deletes instead. On Discord, deletes in uncached threads (e.g. after restart) are dropped by discord.js. */
  onMessageDelete(handler: (messageId: string, threadId: string) => void): void
  onButtonClick(handler: (click: ButtonClick) => void): void
  onReaction?(handler: (event: ReactionEvent) => Promise<void>): void

  // Sending
  /**
   * Optional: how this platform shows outbound markdown it does not render itself (Discord: tables as pictures, box art
   * fenced). Calls `post` once with the text to send and any files it made, at most `maxFiles` of them (0 for an edit,
   * which cannot add files), and removes those files once `post` settles. A gateway without it posts text as written.
   * The daemon calls it through withOutbound (infra/util.ts) before it chunks the text.
   */
  shapeOutbound?<R>(text: string, maxFiles: number, post: (out: Outbound) => Promise<R>): Promise<R>
  send(channelId: string, text: string, opts?: SendOptions): Promise<SentMessage>
  /** Rewrites a message's text. An edit replaces the whole message, so a byline it carries is given again. `clearButtons`: the
   *  message's buttons go too. `buttons`: the message shows these buttons after the edit, given again (an edit that gives none
   *  leaves the buttons to the platform, and a Slack text edit rewrites the blocks they are in). */
  edit(channelId: string, messageId: string, text: string, opts?: EditOptions): Promise<string>
  delete(channelId: string, messageId: string): Promise<void>
  pin?(channelId: string, messageId: string): Promise<void>
  unpin?(channelId: string, messageId: string): Promise<void>
  /**
   * Optional: where the bot's account lacks a permission hydra uses, one entry per server with a gap (none for a server with none).
   * Read from what the gateway already holds, so it is cheap to ask and never throws. A platform with no per-server permissions leaves it out.
   */
  permissionGaps?(): PermissionGap[]
  /** Optional: who wrote a message (compare with `botId`). The daemon asks before it pins or unpins, so a session pins only the bot's own. */
  messageAuthorId?(channelId: string, messageId: string): Promise<string>
  react(channelId: string, messageId: string, emoji: string): Promise<void>
  unreact(channelId: string, messageId: string, emoji: string): Promise<void>
  typing(channelId: string): Promise<void>

  // Channels & threads
  /** Whether `id` has the shape of a channel or thread this platform can address. Shape only: a session id, a name or a stub is not. */
  isThreadId(id: string): boolean
  fetchChannel(id: string): Promise<ChannelInfo>
  /** False when the platform says the thread is gone, or `id` cannot be one (`isThreadId`); any other failure counts as present. Never throws. */
  threadExists(threadId: string): Promise<boolean>
  fetchMessages(channelId: string, limit: number): Promise<FetchedMessage[]>
  /** The message `url` links to, when it is a message link into `within` (a thread or channel id of this platform). Undefined for any other link, any other conversation, or a message that cannot be read; never throws. */
  readLinkedMessage(url: string, within: string): Promise<FetchedMessage | undefined>
  /** Reads a whole history a page at a time, in the platform's own paging order (newest first on Discord, oldest first in a Slack thread). Pass a page's `next` back as `cursor`. With `since`, no page reaches further back than that time. */
  fetchMessagePage(channelId: string, cursor?: string, since?: Date): Promise<MessagePage>
  /** The newest `limit` messages people and bots posted before the message `messageId`, oldest first; `older`: the history goes further back. Throws when it cannot be read. */
  fetchMessagesBefore(channelId: string, messageId: string, limit: number): Promise<{ messages: FetchedMessage[]; older: boolean }>
  /** One message by id, as it is now: null when the platform says it does not exist there; throws when it cannot tell. */
  fetchMessageById(channelId: string, messageId: string): Promise<FetchedMessage | null>
  /** A message by id for reading a typed reply, where `fetchMessageById` cannot read (web). The caller checks whose it is. */
  readTyped?(channelId: string, messageId: string): Promise<FetchedMessage | null>
  createThread(channelId: string, name: string, opts?: {
    messageId?: string
    archiveDuration?: number
    text?: string
    files?: string[]
  }): Promise<ThreadInfo>
  startThreadOnMessage(msg: InboundMessage, preview: string, archiveDuration: number): Promise<string | null>
  renameThread?(threadId: string, name: string): Promise<void>
  deleteThread?(threadId: string): Promise<void>
  getThreadStarterInfo(channelId: string): Promise<ThreadStarterInfo | null>

  // Attachments
  /** Downloads a message's attachments, then saves them all with `store` (one call, so a refused file leaves none of the message's files behind): nothing is saved when a download fails. */
  downloadAttachments(channelId: string, messageId: string, store: InboxStore): Promise<DownloadedFile[]>

  // Users
  /** Returns the message sent, so hydra can edit it later (a proposal's card loses its buttons when its proposer voids it). */
  sendDM(userId: string, text: string, buttons?: ButtonDef[]): Promise<SentMessage>
  /**
   * Optional: `sendDM` with a file on the same message as its text and buttons, all or nothing, so a button can approve what the file holds: they
   * cannot come apart. A platform that posts a file as a message of its own leaves it out.
   */
  sendDMWithFile?(userId: string, text: string, file: OutboundFile, buttons?: ButtonDef[]): Promise<SentMessage>

  /**
   * Whether a message this gateway sends shows `emoji` as a picture: a unicode emoji always; a custom one (`<:name:id>`) only where this platform
   * has it, which is one server (Discord: the bot sees it in a guild's cache). False shows as raw text, so the caller picks another.
   */
  canRenderEmoji(emoji: string): boolean

  // Mention detection
  isMentioned(msg: InboundMessage, extraPatterns?: string[]): Promise<boolean>

  /**
   * Optional: the message `msg` replies to, when the platform has a reply that points at one message
   * (Discord's Reply). A gateway whose `referenceMessageId` is not such a pointer (Slack: the thread
   * root) leaves it out. May reject; the caller then keeps the id alone.
   */
  getReplyContext?(msg: InboundMessage): Promise<ReplyContext | null>

  /**
   * Optional: `at` as text the platform draws itself, live and in the reader's own timezone (Discord: `<t:…:R>`). A gateway without it leaves the
   * caller to write the time out.
   */
  relativeTime?(at: Date): string

  /**
   * Whether an `edit` or `delete` failed because the message can no longer be touched where it is, and which way: `gone` (deleted) or `closed`
   * (its thread is archived: the message still exists, and a post reopens the thread). The two failures a caller answers by posting again; any
   * other is the platform being unwell, and the message is still there.
   */
  messageLost?(err: unknown): MessageLoss | undefined

  // Sent message tracking (for mention-by-reply detection)
  noteSent(id: string): void
  wasSentByUs(id: string): boolean
  /**
   * Whether `msg` is a reply to one of our messages: the platform's reply pointer names a message we sent. A gateway whose
   * `referenceMessageId` is only the thread root (Slack) has no such pointer, so a message in a thread we opened is not a reply to us.
   */
  isReplyToUs(msg: InboundMessage): boolean

  // Session lifecycle visual — platform-specific rendering of lifecycle state
  updateSessionVisual?(threadId: string, opts: SessionVisualOpts): Promise<void>
  /**
   * Optional: take a finished thread out of the platform's list of live threads (Discord: archive it). Called after the `done` repaint; the archive
   * carries the repainted name. A later post in the thread, or a later repaint of it, brings it back. Absent: nothing to do.
   */
  archiveThread?(threadId: string): Promise<void>

  // Home tab dashboard & operator DM (optional — Slack App Home)
  operators?: () => string[]
  homeTabHandler?: ((userId: string) => Promise<void>) | null
  homeSpawnHandler?: ((topic: string, userId: string) => Promise<unknown>) | null
  homeStatusHandler?: ((sessionId: string, shown: string) => Promise<unknown>) | null
  /** The Home tab: the classic board, or the new one when its `[home.<surface>]` table is set. */
  publishHomeTab?(userId: string, board: ClassicBoard | HomeBoard): Promise<void>
  /**
   * Optional: how this platform draws the Home board (shared/home-board.ts), for the board to be built to it: `fits`, whether it has room for a board-wide block with some lines
   * listed and the rest counted (so a row never says a line is above that the platform did not draw); `surface`, the key of its `[home.<surface>]` table; `layout`, the modules it draws
   * when that table is absent (Slack's Home tab is the classic board until the table is set); `nests`, whether it draws a session's children nested under it.
   */
  homeDrawing?: HomeDrawing
  /**
   * Optional: the Home board on demand, where the platform has a command for it (Discord's `/action_items`). The gateway offers the command
   * where `operators()` can reach it and hands every use of it to `handler`, whoever typed it; the handler decides.
   * `autocomplete`, when given, answers option autocomplete requests (such as `who`).
   */
  onHomeRequest?(operators: () => string[], handler: (req: HomeRequest) => Promise<void>, autocomplete?: (req: HomeAutocompleteRequest) => Promise<string[]>): void
  /** Optional: post a Home board into a conversation as messages (replying to `replyTo`), for the typed `sessions` command: the same board the slash command shows, left in the channel. */
  postHome?(channelId: string, board: HomeBoard, replyTo?: string): Promise<void>
  openDMChannel?(userId: string): Promise<string | null>

  // Thread structure
  getThreadAnchor(threadId: string): { channelId: string; messageId: string } | null

  // URL building
  getThreadUrl(threadId: string): Promise<string>
  getMessageUrl(threadId: string, messageTs: string): string
  /**
   * Optional: resolve a platform link a session sent before hydra stores it (for example, rewrite a placeholder link for a known thread to its server link).
   * Returns `{ url }` to store (unchanged for any URL this platform does not rewrite), or `{ why }` when the link cannot be placed and should be dropped.
   * `knownThreadUrl`: a persisted thread URL hydra already holds for a channel/thread id, when the gateway's cache has none.
   */
  resolveLink?(url: string, knownThreadUrl?: (channelId: string) => string | undefined): { url: string } | { why: string }
  /** How a message in this chat points at a thread so the chat renders it as a live link to that thread, where the platform has such a form (Discord: `<#id>`). Absent: the thread's URL is the pointer. */
  threadMention?(threadId: string): string
  getLastReplyId?(threadId: string): Promise<string | null>
}
