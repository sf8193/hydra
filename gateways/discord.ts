/**
 * Discord gateway implementation.
 *
 * Wraps discord.js and implements the ChatGateway interface.
 */

import { MAX_ATTACHMENT_BYTES } from '../shared/constants.js'
import type { AnyThreadChannel, Client, Message, MessageMentionOptions } from 'discord.js'
import { statSync } from 'fs'
import { COUNT_EMOJI } from './gateway.js'
import { GatewayHealth } from '../infra/gateway-health.js'
import { GapFill } from './discord-gap.js'
import { deletedMessageThreadId, normalizeDiscordMessage, placesOf } from './discord-inbound.js'
import { planReactionReconciliation } from '../shared/reaction-reconcile.js'
import { linkPreviewsOff } from '../shared/link-previews.js'
import { DISCORD_DM_ID } from '../shared/gateways/discord.js'
import { gatewayProfile } from '../shared/gateways/index.js'
import { customEmojiId } from '../shared/slack-lines.js'
import type {
  ChatGateway, EditOptions,
  InboundMessage,
  SentMessage,
  LateReport,
  BootBackfill,
  ChannelInfo,
  FetchedMessage,
  MessagePage,
  ThreadInfo,
  DownloadedFile,
  InboxStore,
  ButtonDef, OutboundFile,
  ButtonClick,
  AttachmentInfo,
  ReactionEvent,
  SessionVisualOpts,
  Outbound,
  ReplyContext,
  SendOptions, MessageLoss,
  HomeAutocompleteRequest,
  HomeRequest,
  InboundOutcome,
} from './gateway.js'
import { shapeDiscordOutbound } from './discord-format.js'
import { buttonRow, dmPayload, type Discord } from './discord-buttons.js'
import { discordSubtext } from './discord-subtext.js'
import { dispatchHomeInteraction, HOME_DRAWING, postHomePages, registerHomeCommand, registerHomeIn } from './discord-home.js'
import { readDiscordLink, resolveDiscordLink } from './discord-link.js'
import { readDiscordBefore, readDiscordMessage, readDiscordPage, readDiscordRecent } from './discord-history.js'
import { ThrottledQueue } from '../throttled-queue.js'
import type { PermissionGap } from '../shared/permission-gaps.js'
import { discordPermissionGaps, logPermissionGaps, pinRefusal } from './discord-permissions.js'
import { formatThreadName, deadMark } from './discord-thread-name.js'

const RECENT_SENT_CAP = 200
const HEARTBEAT_TICK_MS = 30_000

/**
 * Every message the bot sends may ping users and the author it replies to, never @everyone,
 * @here or a role. Session text is model output and can quote anything: a stray `@everyone`
 * must not notify a server. User pings stay, because CLI spawns and auth alerts rely on them.
 */
/** Where a reaction's message lives, or null when its channel is unknown (a partial). */
export function reactionPlace(
  ch: { isDMBased(): boolean; isThread(): boolean; parentId?: string | null } | null | undefined,
): { isDM: boolean; parentChannelId: string | null } | null {
  if (!ch) return null
  return {
    isDM: ch.isDMBased(),
    parentChannelId: ch.isThread() ? (ch.parentId ?? null) : null,
  }
}

export const DISCORD_ALLOWED_MENTIONS = { parse: ['users'], repliedUser: true } satisfies MessageMentionOptions

/** A message with its byline as a subtext first line; a message that is only files is the byline alone. */
const withByline = (content: string, byline?: string): string => byline ? [discordSubtext(byline), content].filter(Boolean).join('\n') : content

/** A Discord channel or thread id is a snowflake. */
export function isDiscordThreadId(id: string): boolean {
  return /^\d{17,20}$/.test(id)
}

export class DiscordGateway implements ChatGateway {
  readonly platform = 'discord' as const
  readonly canThreadInDM = false
  readonly dmThreadsAreExclusive = false
  readonly postsReactions = gatewayProfile('discord').postsReactions
  readonly maxMessageLength = 2000 // Discord API hard limit
  readonly maxAttachments = 10
  readonly closingStatus = gatewayProfile('discord').closingStatus

  shapeOutbound<R>(text: string, maxFiles: number, post: (out: Outbound) => Promise<R>): Promise<R> {
    return shapeDiscordOutbound(text, maxFiles, post)
  }
  private conn: { discord: Discord; client: Client } | null = null
  private get opened(): { discord: Discord; client: Client } {
    if (!this.conn) throw new Error('discord gateway not started')
    return this.conn
  }
  private get client(): Client { return this.opened.client }

  private async open(): Promise<{ discord: Discord; client: Client }> {
    if (this.conn) return this.conn
    const discord = await import('discord.js')
    const client = new discord.Client({
      intents: [
        discord.GatewayIntentBits.DirectMessages,
        discord.GatewayIntentBits.Guilds,
        discord.GatewayIntentBits.GuildMessages,
        discord.GatewayIntentBits.MessageContent,
        discord.GatewayIntentBits.GuildMessageReactions,
        discord.GatewayIntentBits.DirectMessageReactions,
      ],
      partials: [discord.Partials.Channel, discord.Partials.Reaction, discord.Partials.Message],
      // The client-wide default, so it covers every send, reply, edit and interaction response.
      allowedMentions: DISCORD_ALLOWED_MENTIONS,
    })
    return (this.conn = { discord, client })
  }
  private messageHandler: ((msg: InboundMessage) => Promise<InboundOutcome>) | null = null
  private threadDeleteHandler: ((threadId: string) => void) | null = null
  private messageDeleteHandler: ((messageId: string, threadId: string) => void) | null = null
  private buttonClickHandler: ((click: ButtonClick) => void) | null = null
  private reactionHandler: ((event: ReactionEvent) => Promise<void>) | null = null
  private home: { operators: () => string[]; handler: (req: HomeRequest) => Promise<void>; autocomplete?: (req: HomeAutocompleteRequest) => Promise<string[]> } | null = null
  private recentSentIds = new Set<string>()
  private readonly health: GatewayHealth
  private token: string | null = null
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null

  /** Fired after connectivity returns following an outage longer than the threshold. */
  onReconnectAfterOutage?: (gapMs: number, late?: LateReport) => void
  /** The conversations to fetch again after a gap the socket could not resume. */
  backfillTargets?: () => string[]
  private readonly gap: GapFill<Message>
  get bootBackfill(): BootBackfill { return this.gap }

  constructor(opts?: { heartbeatPath?: string | null; ledgerPath?: string | null }) {
    this.gap = new GapFill(opts?.ledgerPath ?? null, opts?.heartbeatPath ?? null, () => ({
      targets: () => this.backfillTargets?.() ?? [],
      fetchAfter: async (id, after, limit) => [...(await (await this.fetchTextChannel(id)).messages.fetch({ after, limit })).values()],
      replay: this.messageHandler ? msg => { this.saw(msg.channelId, msg.id, msg.author.id); return this.messageHandler!(normalizeDiscordMessage(msg, true)) } : null,
      report: (gapMs, late) => this.onReconnectAfterOutage?.(gapMs, late),
    }))
    this.health = new GatewayHealth({
      heartbeatPath: opts?.heartbeatPath ?? null,
      onOutageRecovered: gapMs => this.gap.noteOutage(gapMs),
    })
  }

  get botName(): string | null { return this.conn?.client.user?.displayName ?? this.conn?.client.user?.username ?? null }

  get botId(): string | null { return this.conn?.client.user?.id ?? null }

  /** Proof the connection is alive: the watchdog's heartbeat, and the ledger's record of when it was last good. */
  private alive(): void {
    this.health.markAlive()
    this.gap.ledger.alive()
  }

  async start(token: string): Promise<void> {
    this.token = token
    const { discord: { Events } } = await this.open()

    this.client.on('messageCreate', msg => {
      this.alive()
      this.saw(msg.channelId, msg.id, msg.author.id)
      // One claim per message: a replay that fetched it first, or a repeat, finds it taken.
      if (!this.gap.claimLive(msg.channelId, msg.id, placesOf(msg))) return
      if (!this.messageHandler) return
      this.messageHandler(normalizeDiscordMessage(msg)).catch(e =>
        process.stderr.write(`discord gateway: messageCreate handler error: ${e}\n`),
      )
    })

    this.client.on('threadDelete', thread => {
      this.threadDeleteHandler?.(thread.id)
    })

    this.client.on('messageDelete', msg => {
      const threadId = deletedMessageThreadId(msg)
      if (threadId) this.messageDeleteHandler?.(msg.id, threadId)
    })

    this.client.on('interactionCreate', interaction => this.handleInteraction(interaction))
    // A guild the bot joins after boot gets /action_items then. (An operator joining later is not heard: that event needs the privileged members intent.)
    this.client.on(Events.GuildCreate, guild => {
      if (this.home) registerHomeIn(guild, this.home.operators(), this.opened.discord).catch(e => process.stderr.write(`discord gateway: /action_items registration failed in guild ${guild.id}: ${e}\n`))
    })

    this.client.on('messageReactionAdd', async (reaction, user) => {
      if (!this.reactionHandler) return
      if (user.bot) return
      const msg = reaction.message
      // A reaction we cannot place is not one the daemon may act on.
      const place = reactionPlace(msg.channel)
      if (!place) return
      this.reactionHandler({
        channelId: msg.channelId,
        messageId: msg.id,
        userId: user.id,
        userName: user.username ?? user.id,
        emoji: reaction.emoji.name ?? '',
        ...place,
      }).catch(e => process.stderr.write(`discord gateway: reaction handler error: ${e}\n`))
    })

    this.client.on('error', err => {
      process.stderr.write(`discord gateway: client error: ${err}\n`)
    })

    // Connection lifecycle. discord.js owns reconnect/RESUME internally; we translate the shard events it emits onto the gateway health contract.
    this.client.on(Events.ShardDisconnect, (event, shardId) => {
      this.health.markDisconnected(this.gap.ledger.gapFrom())
      process.stderr.write(`discord gateway: shard ${shardId} disconnected (code ${event?.code ?? '?'})\n`)
    })

    this.client.on(Events.ShardReconnecting, shardId => {
      // The gap began when the connection was last known good: after a sleep, that is long before this event.
      this.health.markDisconnected(this.gap.ledger.gapFrom())
      process.stderr.write(`discord gateway: shard ${shardId} reconnecting\n`)
    })

    // Resume replays the events missed during the gap — nothing was lost, so no recovery report.
    this.client.on(Events.ShardResume, (shardId, replayedEvents) => {
      this.health.markReconnected({ resumed: true })
      this.gap.resumed()
      process.stderr.write(`discord gateway: shard ${shardId} resumed (${replayedEvents} events replayed)\n`)
    })

    // A fresh identify means the session could not be resumed; events in the gap were lost, so they are fetched again.
    // The first ready of a daemon that has no record of an earlier run has no gap; a restored ledger means a restart, whose downtime is one.
    this.client.on(Events.ShardReady, shardId => {
      this.health.markReconnected({ resumed: false })
      process.stderr.write(`discord gateway: shard ${shardId} ready\n`)
      this.gap.identified()
    })

    // The session is dead and discord.js has stopped trying — the real give-up
    // boundary. Exit for the watchdog to cold-restart (mirrors Slack's exhaustion exit).
    this.client.on(Events.Invalidated, () => {
      process.stderr.write('discord gateway: session invalidated, exiting for supervisor restart\n')
      if (this.heartbeatTimer) clearInterval(this.heartbeatTimer)
      process.exit(1)
    })

    await new Promise<void>((resolve) => {
      this.client.once(Events.ClientReady, c => {
        process.stderr.write(`discord gateway: connected as ${c.user.tag}\n`)
        resolve()
      })
      this.client.login(token).catch(err => {
        process.stderr.write(`discord gateway: login failed: ${err}\n`)
        process.exit(1)
      })
    })

    this.alive()
    this.startHeartbeatTicker()
    void logPermissionGaps(this.client.guilds.cache.values(), line => process.stderr.write(`discord gateway: ${line}\n`))
    if (this.home) void registerHomeCommand(this.client, this.home.operators(), this.opened.discord).then(g => process.stderr.write(`discord gateway: /action_items offered in ${g.join(', ') || 'no guild'}\n`))
  }

  permissionGaps(): PermissionGap[] {
    return this.conn ? discordPermissionGaps(this.conn.client.guilds.cache.values()) : []
  }

  homeDrawing = HOME_DRAWING
  postHome: NonNullable<ChatGateway['postHome']> = async (channelId, board, replyTo) => { await postHomePages(await this.fetchTextChannel(channelId), board, replyTo) }

  onHomeRequest(operators: () => string[], handler: (req: HomeRequest) => Promise<void>, autocomplete?: (req: HomeAutocompleteRequest) => Promise<string[]>): void {
    this.home = { operators, handler, autocomplete }
  }

  // Connectivity-aware heartbeat: only refresh while the socket is actually Ready,
  // so a wedged transport goes stale and the watchdog restarts the daemon. This
  // replaces the blind interval that previously wrote the heartbeat unconditionally.
  private startHeartbeatTicker(): void {
    if (this.heartbeatTimer) return
    this.heartbeatTimer = setInterval(() => {
      if (this.opened.client.ws.status === this.opened.discord.Status.Ready) this.alive()
    }, HEARTBEAT_TICK_MS)
  }

  isConnected(): boolean {
    return !!this.conn && !this.health.isDisconnected && this.conn.client.ws.status === this.conn.discord.Status.Ready
  }

  async forceReconnect(): Promise<{ ok: boolean; message: string }> {
    if (!this.token) return { ok: false, message: 'gateway not started' }
    try {
      this.health.markDisconnected(this.gap.ledger.gapFrom())
      await Promise.resolve(this.client.destroy())
      await this.client.login(this.token)
      return { ok: true, message: 'discord gateway reconnecting' }
    } catch (err) {
      return { ok: false, message: `reconnect failed: ${err}` }
    }
  }

  async stop(): Promise<void> {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
    if (this.conn) await Promise.resolve(this.conn.client.destroy())
  }

  onMessage(handler: (msg: InboundMessage) => Promise<InboundOutcome>): void {
    this.messageHandler = handler
  }

  private seenHandlers?: Array<(threadId: string, messageId: string, authorId?: string) => void>   // unset until something listens: tests build gateways without a constructor
  onMessageSeen(handler: (threadId: string, messageId: string, authorId?: string) => void): void { (this.seenHandlers ??= []).push(handler) }
  private saw(threadId: string, messageId: string, authorId?: string): void { this.seenHandlers?.forEach(h => h(threadId, messageId, authorId)) }
  onThreadDelete(handler: (threadId: string) => void): void {
    this.threadDeleteHandler = handler
  }

  onMessageDelete(handler: (messageId: string, threadId: string) => void): void {
    this.messageDeleteHandler = handler
  }

  onButtonClick(handler: (click: ButtonClick) => void): void {
    this.buttonClickHandler = handler
  }

  onReaction(handler: (event: ReactionEvent) => Promise<void>): void {
    this.reactionHandler = handler
  }

  // The client draws `<t:…:R>` live, in the reader's own timezone.
  relativeTime(at: Date): string {
    return `<t:${Math.floor(at.getTime() / 1000)}:R>`
  }

  canRenderEmoji(emoji: string): boolean {
    const id = customEmojiId(emoji)
    return id === undefined || !!this.conn?.client.emojis.cache.has(id)
  }

  async send(channelId: string, text: string, opts?: SendOptions): Promise<SentMessage> {
    const ch = await this.fetchTextChannel(channelId)
    if (!('send' in ch)) throw new Error('channel is not sendable')
    if (ch.isThread() && ch.archived) // a post into an archived thread (a revive) brings it back first
      await ch.setArchived(false).catch(err => process.stderr.write(`discord gateway: unarchive ${channelId} before a post failed: ${err}\n`))

    // A message that is only attachments (a reply that was only a table) carries no content: Discord takes files alone.
    const content = withByline(opts?.subtext ? discordSubtext(text) : text, opts?.byline)
    const payload: Record<string, unknown> = content || !opts?.files?.length ? { content } : {}
    if (opts?.files?.length) {
      for (const f of opts.files) {
        const st = statSync(f)
        if (st.size > MAX_ATTACHMENT_BYTES) {
          throw new Error(`file too large: ${f} (${(st.size / 1024 / 1024).toFixed(1)}MB, max 25MB)`)
        }
      }
      if (opts.files.length > this.maxAttachments) throw new Error(`Discord allows max ${this.maxAttachments} attachments per message`)
      payload.files = opts.files
    }
    if (opts?.replyTo) {
      payload.reply = { messageReference: opts.replyTo, failIfNotExists: false }
    }
    if (opts?.buttons?.length) payload.components = [buttonRow(opts.buttons, this.opened.discord)]
    const body = this.previewPolicy(payload, this.previewIds(ch), content, opts?.unfurl === false)
    const sent = await ch.send({ ...body, ...(opts?.silent && { flags: Number(body.flags ?? 0) | this.opened.discord.MessageFlags.SuppressNotifications }), ...(opts?.nonce && { nonce: opts.nonce, enforceNonce: true }) })
    this.noteSent(sent.id); this.saw(channelId, sent.id)
    return { id: sent.id, channelId: sent.channelId }
  }

  /** Discord's "Unknown Message" (10008) is gone; "Thread is archived" (50083) is closed: the message is there, and a post reopens the thread. */
  messageLost(err: unknown): MessageLoss | undefined {
    const code = (err as { code?: unknown } | null)?.code
    return code === 10008 ? 'gone' : code === 50083 ? 'closed' : undefined
  }

  async edit(channelId: string, messageId: string, text: string, opts?: EditOptions): Promise<string> {
    const ch = await this.fetchTextChannel(channelId)
    const msg = await ch.messages.fetch(messageId)
    // An edit replaces the whole content, so a byline is written again; and it re-embeds links unless it says again that the place wants none.
    const content = withByline(opts?.subtext ? discordSubtext(text) : text, opts?.byline)
    const components = opts?.clearButtons ? [] : opts?.buttons?.length ? [buttonRow(opts.buttons, this.opened.discord)] : undefined, noEmbeds = linkPreviewsOff('discord', this.previewIds(ch), {}, content)
    return (await (noEmbeds || components ? msg.edit({ content, ...(noEmbeds && { flags: this.opened.discord.MessageFlags.SuppressEmbeds }), ...(components && { components }) }) : msg.edit(content))).id
  }

  async deleteThread(threadId: string): Promise<void> {
    const channel = await this.client.channels.fetch(threadId)
    if (!channel) throw new Error('channel not found')
    if (!channel.isThread()) throw new Error('channel is not a thread')
    await channel.delete()
  }

  async delete(channelId: string, messageId: string): Promise<void> {
    const msg = await this.fetchMessage(channelId, messageId)
    await msg.delete()
    const threadId = deletedMessageThreadId(msg)
    if (threadId) this.messageDeleteHandler?.(messageId, threadId)
  }

  async pin(channelId: string, messageId: string): Promise<void> {
    const msg = await this.fetchMessage(channelId, messageId)
    await msg.pin().catch(err => { throw pinRefusal(err, msg) })
  }

  async unpin(channelId: string, messageId: string): Promise<void> {
    const msg = await this.fetchMessage(channelId, messageId)
    await msg.unpin().catch(err => { throw pinRefusal(err, msg) })
  }

  async messageAuthorId(channelId: string, messageId: string): Promise<string> {
    const msg = await this.fetchMessage(channelId, messageId)
    return msg.author.id
  }

  async react(channelId: string, messageId: string, emoji: string): Promise<void> {
    const msg = await this.fetchMessage(channelId, messageId)
    await msg.react(emoji)
  }

  async unreact(channelId: string, messageId: string, emoji: string): Promise<void> {
    const msg = await this.fetchMessage(channelId, messageId)
    const botReaction = msg.reactions.cache.find(r => r.emoji.name === emoji)
    if (botReaction) await botReaction.users.remove(this.client.user!.id)
  }

  async typing(channelId: string): Promise<void> {
    const ch = await this.fetchTextChannel(channelId)
    if ('sendTyping' in ch) {
      await ch.sendTyping()
    }
  }

  isThreadId(id: string): boolean {
    return isDiscordThreadId(id)
  }

  async fetchChannel(id: string): Promise<ChannelInfo> {
    const { ChannelType } = this.opened.discord
    let ch = await this.client.channels.fetch(id)
    // A cached DM can lack its recipient; the reply allowlist keys on it, so refetch rather than reject.
    if (ch?.type === ChannelType.DM && !ch.recipientId) ch = await this.client.channels.fetch(id, { force: true })
    if (!ch || !ch.isTextBased()) {
      throw new Error(`channel ${id} not found or not text-based`)
    }
    return {
      id: ch.id,
      isDM: ch.type === ChannelType.DM,
      isThread: ch.isThread(),
      parentId: ch.isThread() ? ch.parentId : null,
      recipientId: ch.type === ChannelType.DM ? ch.recipientId ?? '' : '',
      sendable: 'send' in ch,
    }
  }

  async threadExists(threadId: string): Promise<boolean> {
    if (!this.isThreadId(threadId)) return false
    try {
      // `force` asks Discord, not discord.js's cache: a thread deleted moments ago is still cached and would read as there.
      await this.client.channels.fetch(threadId, { force: true })
      return true
    } catch (err) {
      // Gone only on Discord's definitive answer. Any other failure is not proof: a revive treats it as a failed
      // attempt, never opens a new thread.
      return (err as { code?: unknown })?.code !== 10003
    }
  }

  fetchMessages(channelId: string, limit: number): Promise<FetchedMessage[]> { return readDiscordRecent(this.fetchTextChannel(channelId), limit) }
  fetchMessagePage(channelId: string, cursor?: string, since?: Date): Promise<MessagePage> { return readDiscordPage(this.fetchTextChannel(channelId), cursor, since) }
  fetchMessageById(channelId: string, messageId: string): Promise<FetchedMessage | null> { return readDiscordMessage(this.fetchTextChannel(channelId), messageId) }
  fetchMessagesBefore(channelId: string, messageId: string, limit: number) { return readDiscordBefore(this.fetchTextChannel(channelId), messageId, limit) }
  readLinkedMessage(url: string, within: string) { return readDiscordLink(url, within, id => this.fetchTextChannel(id)) }
  resolveLink(url: string, knownThreadUrl?: (id: string) => string | undefined) { return resolveDiscordLink(url, id => this.conn?.client.channels.cache.get(id), knownThreadUrl) }
  async createThread(channelId: string, name: string, opts?: {
    messageId?: string
    archiveDuration?: number
    text?: string
    files?: string[]
  }): Promise<ThreadInfo> {
    const ch = await this.fetchTextChannel(channelId)
    const archiveDuration = opts?.archiveDuration ?? 1440
    let thread: AnyThreadChannel

    if (opts?.messageId) {
      const msg = await ch.messages.fetch(opts.messageId)
      thread = await msg.startThread({ name: name.slice(0, 100), autoArchiveDuration: archiveDuration })
    } else {
      if (!('threads' in ch)) throw new Error('channel does not support threads')
      thread = await ch.threads.create({ name: name.slice(0, 100), autoArchiveDuration: archiveDuration })
    }

    let messageId: string | undefined
    if (opts?.text) {
      if (opts?.files?.length) {
        for (const f of opts.files) {
          const st = statSync(f)
          if (st.size > MAX_ATTACHMENT_BYTES) {
            throw new Error(`file too large: ${f} (${(st.size / 1024 / 1024).toFixed(1)}MB, max 25MB)`)
          }
        }
      }
      const sent = await thread.send(this.previewPolicy({
        content: opts.text,
        ...(opts?.files?.length ? { files: opts.files } : {}),
      }, [thread.id, ...this.previewIds(ch)], opts.text))
      this.noteSent(sent.id)
      messageId = sent.id
    }

    let url = ''
    try {
      if (thread.guildId) {
        url = `https://discord.com/channels/${thread.guildId}/${thread.id}`
      }
    } catch {}

    return { id: thread.id, url }
  }

  async downloadAttachments(channelId: string, messageId: string, store: InboxStore): Promise<DownloadedFile[]> {
    const msg = await this.fetchMessage(channelId, messageId)
    if (msg.attachments.size === 0) return []

    const atts = [...msg.attachments.values()]
    // All of a message's files are held in memory together (at most maxAttachments x the size limit) because the batch is saved all-or-none.
    const downloaded: { name: string; data: Buffer }[] = []
    for (const att of atts) {
      if (att.size > MAX_ATTACHMENT_BYTES) {
        throw new Error(`attachment too large: ${(att.size / 1024 / 1024).toFixed(1)}MB, max 25MB`)
      }
      const res = await fetch(att.url)
      downloaded.push({ name: att.name || `${att.id}`, data: Buffer.from(await res.arrayBuffer()) })
    }
    const paths = await store(downloaded)
    return atts.map((att, i) => ({
      path: paths[i]!,
      name: (att.name ?? att.id).replace(/[\[\]\r\n;]/g, '_'),
      contentType: att.contentType ?? 'unknown',
      sizeKB: (att.size / 1024).toFixed(0),
    }))
  }

  async sendDM(userId: string, text: string, buttons?: ButtonDef[], file?: OutboundFile): Promise<SentMessage> {
    const user = await this.client.users.fetch(userId)
    const sent = await user.send(this.previewPolicy(dmPayload(text, buttons, file, this.opened.discord), [DISCORD_DM_ID], text))
    return { id: sent.id, channelId: sent.channelId }
  }

  sendDMWithFile(userId: string, text: string, file: OutboundFile, buttons?: ButtonDef[]): Promise<SentMessage> {
    return this.sendDM(userId, text, buttons, file)
  }

  async isMentioned(msg: InboundMessage, extraPatterns?: string[]): Promise<boolean> {
    // Check @mention of bot
    const discordMsg = await this.fetchMessage(msg.channelId, msg.id)
    if (this.client.user && discordMsg.mentions.has(this.client.user)) return true

    // Check reply-to one of our messages
    if (msg.referenceMessageId) {
      if (this.recentSentIds.has(msg.referenceMessageId)) return true
      try {
        const ref = await discordMsg.fetchReference()
        if (ref.author.id === this.client.user?.id) return true
      } catch {}
    }

    // Check extra patterns
    for (const pat of extraPatterns ?? []) {
      try {
        if (new RegExp(pat, 'i').test(msg.content)) return true
      } catch {}
    }
    return false
  }

  noteSent(id: string): void {
    this.recentSentIds.add(id)
    if (this.recentSentIds.size > RECENT_SENT_CAP) {
      const first = this.recentSentIds.values().next().value
      if (first) this.recentSentIds.delete(first)
    }
  }

  wasSentByUs(id: string): boolean {
    return this.recentSentIds.has(id)
  }

  isReplyToUs(msg: InboundMessage): boolean {
    return !!msg.referenceMessageId && this.wasSentByUs(msg.referenceMessageId)
  }

  async getThreadUrl(threadId: string): Promise<string> {
    try {
      const ch = await this.client.channels.fetch(threadId)
      if (ch && 'guildId' in ch && ch.guildId) {
        return `https://discord.com/channels/${ch.guildId}/${threadId}`
      }
    } catch {}
    return ''
  }

  getThreadAnchor(_threadId: string): { channelId: string; messageId: string } | null {
    return null
  }

  // A thread is a channel here, so its id mentions it; Discord renders that as the thread's pill with its live name, which a bare or wrapped URL does not always do.
  threadMention(threadId: string): string {
    return `<#${threadId}>`
  }

  // Sync by contract, so the guild comes from cache rather than a fetch.
  // Discord thread IDs *are* channel IDs, so threadId slots straight into the URL.
  //
  // An uncached channel yields '' rather than a guess: every caller falls back
  // to the thread URL on empty, and picking an arbitrary guild would hand them
  // a confidently wrong deep link instead — which they cannot detect. Matches
  // getThreadUrl above, which declines the same guess.
  getMessageUrl(threadId: string, messageId: string): string {
    if (!threadId || !messageId) return ''
    const cached = this.conn?.client.channels.cache.get(threadId)
    if (!cached) return ''
    // A DM channel has no guildId; its messages live under the /@me pseudo-guild.
    const guildId = 'guildId' in cached ? (cached as { guildId?: string | null }).guildId : null
    return `https://discord.com/channels/${guildId ?? '@me'}/${threadId}/${messageId}`
  }

  // Discord enforces a shared-scope rate limit on thread name changes
  // (x-ratelimit-scope: shared), separate from the per-route bucket (10/15s).
  // Under burst conditions, ~2 rapid renames trigger 429 + retry-after: ~600s.
  // In practice, natural gaps between review turns reduce the effective wait.
  // Scope (per-channel vs global to the bot) is unconfirmed empirically.
  // discord.js retries 429s internally. ThrottledQueue coalesces rapid updates
  // (latest value wins) and retries on non-429 failures (network, deleted thread).
  // One slot per thread: its name, and `archive` true (archive), false (bring it back: a live repaint) or absent (leave it). The archive carries the latest requested
  // name, so it names the thread even when the rename ahead of it was dropped; what the thread already has is not sent. A plain rename keeps a pending archive.
  private wantedName = new Map<string, string>(); private archiveWanted = new Set<string>()
  private threadEditQueue = new ThrottledQueue<{ name?: string; archive?: boolean }>(async (threadId, edit) => {
    const ch = await this.client.channels.fetch(threadId)
    if (!ch?.isThread()) return
    const name = edit.name?.slice(0, 100)
    const archived = edit.archive === true ? true : edit.archive === false && ch.archived ? false : undefined
    const patch = { ...(name !== undefined && name !== ch.name && { name }), ...(archived !== undefined && archived !== ch.archived && { archived }) }
    if (Object.keys(patch).length) await ch.edit(patch)
    if (edit.archive === true) this.archiveWanted.delete(threadId)
  }, 1_000)

  private reactionQueue = new ThrottledQueue<{ channelId: string; emoji: string; countEmoji?: string }>(
    async (messageId, { channelId, emoji, countEmoji }) => {
      const ch = await this.client.channels.fetch(channelId)
      if (!ch?.isTextBased() || !('messages' in ch)) return
      const msg = await ch.messages.fetch(messageId)
      if (!msg) return
      const botId = this.client.user?.id
      const reactions = [...(msg.reactions?.cache?.values() ?? [])]
      const desired = countEmoji ? [emoji, countEmoji] : [emoji]
      const plan = planReactionReconciliation(reactions.map(r => ({
        emoji: r.emoji?.toString?.() ?? r.emoji?.name ?? '',
        mine: !!r.me || (!!botId && !!r.users?.cache?.has?.(botId)),
      })), desired)
      const removePromises = reactions
        .filter(r => plan.remove.includes(r.emoji?.toString?.() ?? r.emoji?.name ?? ''))
        .map(r => r.users.remove(botId).catch((e: unknown) => process.stderr.write(`discord gateway: reaction remove failed: ${e}\n`)))
      await Promise.allSettled(removePromises)
      for (const toAdd of plan.add) {
        await msg.react(toAdd).catch((e: unknown) => process.stderr.write(`discord gateway: react failed: ${e}\n`))
      }
    }, 500,
  )

  async renameThread(threadId: string, name: string, priority: 'high' | 'normal' = 'normal', opts?: { live?: boolean }): Promise<void> {
    this.wantedName.set(threadId, name)
    if (opts?.live) this.archiveWanted.delete(threadId)
    this.threadEditQueue.enqueue(threadId, { name, archive: this.archiveWanted.has(threadId) ? true : opts?.live ? false : undefined }, priority)
  }

  async archiveThread(threadId: string): Promise<void> {
    this.archiveWanted.add(threadId)
    this.threadEditQueue.enqueue(threadId, { name: this.wantedName.get(threadId), archive: true }, 'high')
  }

  private static readonly COUNT_EMOJI = COUNT_EMOJI

  async updateSessionVisual(threadId: string, opts: SessionVisualOpts): Promise<void> {
    const { name, priority } = formatThreadName(opts)
    process.stderr.write(`discord gateway: visual update: state=${opts.state} paused=${opts.paused} priority=${priority}\n`)
    await this.renameThread(threadId, name, priority, { live: opts.state === 'live' || opts.state === 'respawned_session' })

    if (!opts.anchorMessageId) {
      process.stderr.write(`discord gateway: no anchorMessageId for thread ${threadId} — skipping anchor reactions\n`)
    }
    if (opts.anchorChannelId && opts.anchorMessageId) {
      const dead = opts.state === 'done' || opts.state === 'killed' || opts.state === 'crashed'
      const emoji = dead ? deadMark(opts.state) : opts.emoji
      const countEmoji = opts.state === 'respawned_session' && opts.respawnCount && opts.respawnCount > 0
        ? DiscordGateway.COUNT_EMOJI[Math.min(opts.respawnCount - 1, DiscordGateway.COUNT_EMOJI.length - 1)]
        : undefined
      this.reactionQueue.enqueue(opts.anchorMessageId, {
        channelId: opts.anchorChannelId, emoji, countEmoji,
      }, priority)
    }
  }

  /** Start a thread on a message in a guild channel (for threadReply policy). */
  async startThreadOnMessage(msg: InboundMessage, preview: string, archiveDuration: number): Promise<string | null> {
    const ch = await this.fetchTextChannel(msg.channelId)
    const discordMsg = await ch.messages.fetch(msg.id)

    if (discordMsg.hasThread && discordMsg.thread) {
      return discordMsg.thread.id
    }

    try {
      const thread = await discordMsg.startThread({
        name: preview.slice(0, 100),
        autoArchiveDuration: archiveDuration,
      })
      return thread.id
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err)
      process.stderr.write(`discord gateway: startThread failed: ${errMsg}\n`)
      try {
        const refetched = await ch.messages.fetch(msg.id)
        if (refetched.hasThread && refetched.thread) {
          return refetched.thread.id
        }
      } catch {}
    }
    return null
  }

  /** Fetch thread starter message content (for thread context). */
  async getThreadStarterInfo(channelId: string): Promise<{
    threadName: string
    starterUser: string
    starterContent: string
    starterId: string
  } | null> {
    try {
      const ch = await this.client.channels.fetch(channelId)
      if (!ch || !ch.isThread()) return null
      const starter = await ch.fetchStarterMessage()
      if (!starter) return null
      return {
        threadName: ch.name,
        starterUser: starter.author.username,
        starterContent: starter.content.slice(0, 500),
        starterId: starter.id,
      }
    } catch {
      return null
    }
  }

  /** The message a Discord Reply points at: its author and text. A forward is not a reply; a deleted original keeps its id. */
  async getReplyContext(msg: InboundMessage): Promise<ReplyContext | null> {
    if (!msg.referenceMessageId) return null
    const discordMsg = await this.fetchMessage(msg.channelId, msg.id)
    if (discordMsg.reference?.type === this.opened.discord.MessageReferenceType.Forward) return null
    try {
      const ref = await discordMsg.fetchReference()
      return { id: ref.id, author: ref.author.username, content: ref.content || null, byUs: ref.author.id === this.client.user?.id }
    } catch {
      return { id: msg.referenceMessageId, author: null, content: null, byUs: this.wasSentByUs(msg.referenceMessageId) }
    }
  }

  /** A button click: hands it to the registered handler, whose respond and clearButtons edit or answer the message it was on. `/action_items` goes to discord-home.ts. */
  private handleInteraction(interaction: import('discord.js').Interaction): void {
    if (!interaction.isButton()) {
      if (this.home) dispatchHomeInteraction(interaction, this.home, this.opened.discord)
      return
    }
    if (!this.buttonClickHandler) return
    // The message a button click edits or answers is in the same place as the message it was on: the same previews rule.
    const ids = this.previewIds({ id: interaction.channelId ?? '', isThread: () => !!interaction.channel?.isThread?.(), parentId: (interaction.channel as { parentId?: string | null } | null)?.parentId, isDMBased: () => !!interaction.channel?.isDMBased?.() })
    this.buttonClickHandler({
      userId: interaction.user.id,
      customId: interaction.customId,
      messageContent: interaction.message.content,
      edited: async () => interaction.message.editedTimestamp !== null,
      respond: async (text, buttons) => {
        if (buttons) {
          const row = buttonRow(buttons, this.opened.discord)
          await interaction.update(this.previewPolicy({ content: text, components: [row] }, ids, text)).catch(() => {})
        } else {
          await interaction.reply(this.previewPolicy({ content: text, ephemeral: true }, ids, text)).catch(() => {})
        }
      },
      clearButtons: async (text) => {
        await interaction.update(this.previewPolicy({ content: text, components: [] }, ids, text)).catch(() => {})
      },
    })
  }

  /** The ids a channel is a place by: itself, and for a thread its parent channel (the place a thread belongs to). */
  private previewIds(ch: { id: string; isThread?: () => boolean; isDMBased?: () => boolean; parentId?: string | null }): string[] {
    return [ch.id, ...(ch.isThread?.() && ch.parentId ? [ch.parentId] : []), ...(ch.isDMBased?.() ? [DISCORD_DM_ID] : [])]
  }

  /**
   * The one point where this gateway decides how a message is sent (send, a new thread's first message, a DM): a place that sets
   * `link_previews = false` gets the suppress-embeds flag, and so does a post with 2+ links to one that sets `"single"`. A caller's own `unfurl: false` always
   * suppresses (`send` only: the other sends do not take it).
   */
  private previewPolicy<T extends Record<string, unknown>>(payload: T, ids: string[], text: string, callerOff = false): T {
    return callerOff || linkPreviewsOff('discord', ids, {}, text) ? { ...payload, flags: this.opened.discord.MessageFlags.SuppressEmbeds } : payload
  }

  private async fetchTextChannel(id: string) {
    const ch = await this.client.channels.fetch(id)
    if (!ch || !ch.isTextBased()) {
      throw new Error(`channel ${id} not found or not text-based`)
    }
    return ch
  }

  private async fetchMessage(channelId: string, messageId: string) {
    return (await this.fetchTextChannel(channelId)).messages.fetch(messageId)
  }
}
