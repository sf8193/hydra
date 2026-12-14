/**
 * The local chat gateway: a chat hydra keeps itself, for people and agents without Slack or Discord.
 *
 * Its state is in memory and appended to `<state dir>/local-chat.jsonl` (one snapshot per change, the last one wins), so a restart keeps
 * the history. People act through the HTTP API in gateways/local-server.ts; hydra acts through the ChatGateway methods. A thread is a
 * conversation of its own (`t:<n>`), with a parent and the message it hangs on, as on Discord.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'fs'
import { join } from 'path'
import type { InboxLimits } from '../config/write-confinement.js'
import { GatewayHealth } from '../infra/gateway-health.js'
import { gatewayProfile } from '../shared/gateways/index.js'
import { LOCAL_BOT_ID, LOCAL_CHANNEL_ID_RE, LOCAL_DEFAULT_CHANNEL, LOCAL_NAME_RE, LOCAL_THREAD_ID_RE } from '../shared/gateways/local.js'
import { customEmojiId } from '../shared/slack-lines.js'
import type {
  ButtonClick, ButtonDef, ChannelInfo, ChatGateway, DownloadedFile, FetchedMessage, InboundMessage, MessagePage,
  ReactionEvent, ReplyContext, SendOptions, SentMessage, ThreadInfo, ThreadStarterInfo,
} from './gateway.js'
import { serveLocalChat, type LocalChatServer } from './local-server.js'

const PAGE_SIZE = 100
const HEARTBEAT_TICK_MS = 30_000
export const LOCAL_CHAT_FILE = 'local-chat.jsonl'

export type LocalConversation = {
  id: string
  kind: 'channel' | 'dm' | 'thread'
  name: string
  /** A thread's conversation; null for a channel or DM. */
  parentId: string | null
  /** The message a thread hangs on; null when it was opened on its own. */
  starterId: string | null
}

export type LocalMessage = {
  id: string
  /** The conversation it is in. */
  in: string
  /** The change counter when it last changed: a reader's cursor. */
  rev: number
  authorId: string
  text: string
  createdAt: string
  buttons: ButtonDef[]
  /** Its text was rewritten (`edit`) after it was posted. */
  edited: boolean
  deleted: boolean
  pinned: boolean
  reactions: Record<string, string[]>
  replyTo: string | null
  /** The thread that hangs on it. */
  threadId: string | null
  /** Paths of the files hydra attached: the local chat has no file store, so a reader opens them on this machine. */
  files: string[]
}

type Rec = { conv: LocalConversation } | { msg: LocalMessage } | { goneConv: string }

/** What a person's action over HTTP came to: an error is the person's own input, said back to them. */
export type LocalResult<T> = { ok: true; value: T } | { ok: false; error: string }

const fail = (error: string): { ok: false; error: string } => ({ ok: false, error })

/** Whether `id` has the shape of a local conversation: a channel, a DM or a thread. */
export function isLocalConversationId(id: string): boolean {
  return LOCAL_CHANNEL_ID_RE.test(id) || LOCAL_THREAD_ID_RE.test(id) || (id.startsWith('dm:') && LOCAL_NAME_RE.test(id.slice(3)))
}

export class LocalGateway implements ChatGateway {
  readonly platform = 'local' as const
  readonly botId = LOCAL_BOT_ID
  // A thread can hang on any message, a DM's too; a DM and its threads have only the person and the bot in them.
  readonly canThreadInDM = true
  readonly dmThreadsAreExclusive = true
  readonly postsReactions = gatewayProfile('local').postsReactions
  readonly maxMessageLength = 4000
  readonly maxAttachments = 10

  private readonly file: string
  private readonly health: GatewayHealth
  private readonly convs = new Map<string, LocalConversation>()
  private readonly msgs = new Map<string, LocalMessage>()
  private rev = 0
  private waiters = new Set<() => void>()
  private server: LocalChatServer | null = null
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null
  private messageHandler: ((msg: InboundMessage) => Promise<void>) | null = null
  private threadDeleteHandler: ((threadId: string) => void) | null = null
  private messageDeleteHandler: ((messageId: string, threadId: string | null) => void) | null = null
  private buttonClickHandler: ((click: ButtonClick) => void) | null = null
  private reactionHandler: ((event: ReactionEvent) => Promise<void>) | null = null

  constructor(private readonly opts: { stateDir: string; port: number; heartbeatPath?: string | null }) {
    this.file = join(opts.stateDir, LOCAL_CHAT_FILE)
    this.health = new GatewayHealth({ heartbeatPath: opts.heartbeatPath ?? null })
  }

  get healthCheckUrl(): string { return `${this.baseUrl()}/health` }

  /** The token is unused: the local chat takes none. */
  async start(_token: string): Promise<void> {
    this.load()
    if (!this.convs.has(LOCAL_DEFAULT_CHANNEL)) this.putConv({ id: LOCAL_DEFAULT_CHANNEL, kind: 'channel', name: LOCAL_DEFAULT_CHANNEL.slice(2), parentId: null, starterId: null })
    this.server = serveLocalChat(this, this.opts.port)
    process.stderr.write(`local gateway: listening on ${this.baseUrl()}\n`)
    this.health.markAlive()
    this.heartbeatTimer = setInterval(() => this.health.markAlive(), HEARTBEAT_TICK_MS)
  }

  async stop(): Promise<void> {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer)
    this.heartbeatTimer = null
    await this.server?.stop()
    this.server = null
  }

  isConnected(): boolean { return this.server !== null }

  onMessage(handler: (msg: InboundMessage) => Promise<void>): void { this.messageHandler = handler }
  onThreadDelete(handler: (threadId: string) => void): void { this.threadDeleteHandler = handler }
  onMessageDelete(handler: (messageId: string, threadId: string | null) => void): void { this.messageDeleteHandler = handler }
  onButtonClick(handler: (click: ButtonClick) => void): void { this.buttonClickHandler = handler }
  onReaction(handler: (event: ReactionEvent) => Promise<void>): void { this.reactionHandler = handler }

  // ---------------------------------------------------------------------------
  // What people do (the HTTP API)
  // ---------------------------------------------------------------------------

  /** `as` posts `text` in `to` (a channel, their own DM, or a thread), or in the thread on message `threadOn`, opening it if there is none. */
  userPost(as: string, text: string, where: { to?: string; threadOn?: string; replyTo?: string }): LocalResult<LocalMessage> {
    const who = this.person(as)
    if (!who.ok) return who
    if (!text.trim()) return fail('text is empty')
    if (text.length > this.maxMessageLength) return fail(`text is ${text.length} characters; the most is ${this.maxMessageLength}`)
    let to = where.to
    if (where.threadOn) {
      const on = this.live(where.threadOn)
      if (!on) return fail(`no message ${where.threadOn}`)
      if (!this.mayRead(as, on.in)) return fail(`${as} is not in ${on.in}`)
      to = this.threadOn(on, text.slice(0, 50)).id
    }
    if (!to) return fail('say where: to or thread_on')
    const isNew = !this.convs.has(to)
    if (isNew && to !== `dm:${as}` && !LOCAL_CHANNEL_ID_RE.test(to)) return fail(`no conversation ${to}: post to c:<name>, dm:${as} or a thread id`)
    if (!isNew && !this.mayRead(as, to)) return fail(`${as} is not in ${to}: a DM is dm:<your id>`)
    // A reply in a new conversation has nothing to point at; checked before the conversation is made, so a refused post makes nothing.
    if (where.replyTo && (isNew || this.live(where.replyTo)?.in !== to)) return fail(`no message ${where.replyTo} in ${to}`)
    if (isNew) this.putConv(to.startsWith('dm:') ? { id: to, kind: 'dm', name: as, parentId: null, starterId: null } : { id: to, kind: 'channel', name: to.slice(2), parentId: null, starterId: null })
    const msg = this.post(to, as, text, { replyTo: where.replyTo })
    this.messageHandler?.(this.inbound(msg)).catch(e => process.stderr.write(`local gateway: message handler error: ${e}\n`))
    return { ok: true, value: msg }
  }

  /** `as` clicks button `buttonId` on message `messageId`. */
  userClick(as: string, messageId: string, buttonId: string): LocalResult<void> {
    const who = this.person(as)
    if (!who.ok) return who
    const msg = this.live(messageId)
    if (!msg || !this.mayRead(as, msg.in)) return fail(`no message ${messageId} that ${as} can see`)
    if (!msg.buttons.some(b => b.id === buttonId)) return fail(`message ${messageId} has no button ${buttonId}`)
    this.buttonClickHandler?.({
      userId: as,
      customId: buttonId,
      messageContent: msg.text,
      edited: async () => msg.edited,
      // An answer without buttons replies in the conversation: the local chat has no message only the clicker sees.
      respond: async (text, buttons) => {
        if (buttons) this.change(msg, { text, buttons })
        else this.post(msg.in, LOCAL_BOT_ID, text, { replyTo: msg.id })
      },
      clearButtons: async text => { this.change(msg, { text, buttons: [] }) },
    })
    return { ok: true, value: undefined }
  }

  /** `as` adds a reaction to message `messageId`. */
  userReact(as: string, messageId: string, emoji: string): LocalResult<void> {
    const who = this.person(as)
    if (!who.ok) return who
    const msg = this.live(messageId)
    if (!msg || !this.mayRead(as, msg.in)) return fail(`no message ${messageId} that ${as} can see`)
    if (!emoji.trim()) return fail('emoji is empty')
    this.setReaction(msg, emoji, as, true)
    const conv = this.convs.get(msg.in)!
    this.reactionHandler?.({ channelId: msg.in, messageId, userId: as, emoji, isDM: this.inDM(conv), parentChannelId: conv.parentId })
      .catch(e => process.stderr.write(`local gateway: reaction handler error: ${e}\n`))
    return { ok: true, value: undefined }
  }

  /** The conversations `as` can read (every one when absent). */
  conversations(as?: string): LocalConversation[] {
    return [...this.convs.values()].filter(c => as === undefined || this.mayRead(as, c.id))
  }

  /** The messages in `conv` changed after `since` (a `rev`), oldest change first, deletions included. */
  changes(conv: string, since: number): LocalMessage[] {
    return [...this.msgs.values()].filter(m => m.in === conv && m.rev > since).sort((a, b) => a.rev - b.rev)
  }

  /** Resolves on the next change anywhere, or after `ms`. */
  nextChange(ms: number): Promise<void> {
    return new Promise(resolve => {
      const done = () => { clearTimeout(timer); this.waiters.delete(done); resolve() }
      const timer = setTimeout(done, ms)
      this.waiters.add(done)
    })
  }

  mayRead(as: string, conv: string): boolean {
    const c = this.convs.get(conv)
    if (!c) return false
    const root = this.rootOf(c)
    return root.kind !== 'dm' || root.id === `dm:${as}`
  }

  // ---------------------------------------------------------------------------
  // ChatGateway: what hydra does
  // ---------------------------------------------------------------------------

  async send(channelId: string, text: string, opts?: SendOptions): Promise<SentMessage> {
    this.conv(channelId)
    if (opts?.files && opts.files.length > this.maxAttachments) throw new Error(`the local chat allows max ${this.maxAttachments} files per message`)
    // Nothing previews a link here (`unfurl`), and subtext shows as plain text.
    const msg = this.post(channelId, LOCAL_BOT_ID, withByline(text, opts?.byline), { replyTo: opts?.replyTo, buttons: opts?.buttons, files: opts?.files })
    return { id: msg.id, channelId }
  }

  async edit(channelId: string, messageId: string, text: string, opts?: Pick<SendOptions, 'byline'>): Promise<string> {
    const msg = this.mustGet(channelId, messageId)
    this.change(msg, { text: withByline(text, opts?.byline), edited: true })
    return msg.id
  }

  async delete(channelId: string, messageId: string): Promise<void> {
    const msg = this.mustGet(channelId, messageId)
    this.change(msg, { deleted: true, text: '', buttons: [] })
    if (msg.threadId) this.messageDeleteHandler?.(msg.id, msg.threadId)
  }

  async pin(channelId: string, messageId: string): Promise<void> { this.change(this.mustGet(channelId, messageId), { pinned: true }) }
  async unpin(channelId: string, messageId: string): Promise<void> { this.change(this.mustGet(channelId, messageId), { pinned: false }) }
  async messageAuthorId(channelId: string, messageId: string): Promise<string> { return this.mustGet(channelId, messageId).authorId }

  async react(channelId: string, messageId: string, emoji: string): Promise<void> { this.setReaction(this.mustGet(channelId, messageId), emoji, LOCAL_BOT_ID, true) }
  async unreact(channelId: string, messageId: string, emoji: string): Promise<void> { this.setReaction(this.mustGet(channelId, messageId), emoji, LOCAL_BOT_ID, false) }

  /** The local chat shows no typing indicator. */
  async typing(_channelId: string): Promise<void> {}

  isThreadId(id: string): boolean { return isLocalConversationId(id) }

  async fetchChannel(id: string): Promise<ChannelInfo> {
    const c = this.conv(id)
    const root = this.rootOf(c)
    return { id, name: c.name, isDM: root.kind === 'dm', isThread: c.kind === 'thread', parentId: c.parentId, recipientId: root.kind === 'dm' ? root.name : '', sendable: true }
  }

  async threadExists(threadId: string): Promise<boolean> {
    return this.isThreadId(threadId) && this.convs.has(threadId)
  }

  async fetchMessages(channelId: string, limit: number): Promise<FetchedMessage[]> {
    return this.history(channelId).slice(-Math.min(limit, PAGE_SIZE)).map(fetched)
  }

  /** Newest first, as on Discord: `next` is the oldest id of the page. */
  async fetchMessagePage(channelId: string, cursor?: string, since?: Date): Promise<MessagePage> {
    const all = this.history(channelId)
    const end = cursor ? all.findIndex(m => m.id === cursor) : all.length
    const page = all.slice(Math.max(0, end - PAGE_SIZE), Math.max(0, end)).reverse().map(fetched)
    const oldest = page.at(-1)
    const done = end <= PAGE_SIZE || !oldest || (since !== undefined && oldest.createdAt < since)
    return done ? { messages: page } : { messages: page, next: oldest.id }
  }

  async fetchMessageById(channelId: string, messageId: string): Promise<FetchedMessage | null> {
    this.conv(channelId)
    const m = this.live(messageId)
    return m && m.in === channelId ? fetched(m) : null
  }

  async readLinkedMessage(url: string, within: string): Promise<FetchedMessage | undefined> {
    const link = parseMessageUrl(url, this.baseUrl())
    if (!link || link.in !== within) return undefined
    const m = this.live(link.id)
    return m && m.in === within ? fetched(m) : undefined
  }

  async createThread(channelId: string, name: string, opts?: { messageId?: string; archiveDuration?: number; text?: string; files?: string[] }): Promise<ThreadInfo> {
    this.conv(channelId)
    const thread = opts?.messageId ? this.threadOn(this.mustGet(channelId, opts.messageId), name) : this.openThread(channelId, name, null)
    if (opts?.text) this.post(thread.id, LOCAL_BOT_ID, opts.text, { files: opts.files })
    return { id: thread.id, url: await this.getThreadUrl(thread.id) }
  }

  async startThreadOnMessage(msg: InboundMessage, preview: string, _archiveDuration: number): Promise<string | null> {
    const on = this.mustGet(msg.channelId, msg.id)
    return this.threadOn(on, preview).id
  }

  async renameThread(threadId: string, name: string): Promise<void> {
    const c = this.conv(threadId)
    this.putConv({ ...c, name: name.slice(0, 100) })
  }

  async deleteThread(threadId: string): Promise<void> {
    const c = this.conv(threadId)
    if (c.kind !== 'thread') throw new Error(`${threadId} is not a thread`)
    this.convs.delete(threadId)
    this.write({ goneConv: threadId })
    const starter = c.starterId ? this.msgs.get(c.starterId) : undefined
    if (starter) this.change(starter, { threadId: null })
    this.threadDeleteHandler?.(threadId)
  }

  async getThreadStarterInfo(channelId: string): Promise<ThreadStarterInfo | null> {
    const c = this.convs.get(channelId)
    const starter = c?.kind === 'thread' && c.starterId ? this.live(c.starterId) : undefined
    if (!c || !starter) return null
    return { threadName: c.name, starterUser: starter.authorId, starterContent: starter.text.slice(0, 500), starterId: starter.id }
  }

  /** People cannot attach files in the local chat, so an inbound message has none to save. */
  async downloadAttachments(_channelId: string, _messageId: string, _inboxDir: string, _limits?: InboxLimits): Promise<DownloadedFile[]> {
    return []
  }

  async sendDM(userId: string, text: string, buttons?: ButtonDef[]): Promise<void> {
    const id = await this.openDMChannel(userId)
    this.post(id, LOCAL_BOT_ID, text, { buttons })
  }

  async openDMChannel(userId: string): Promise<string> {
    if (!LOCAL_NAME_RE.test(userId)) throw new Error(`"${userId}" is not a local chat user id`)
    const id = `dm:${userId}`
    if (!this.convs.has(id)) this.putConv({ id, kind: 'dm', name: userId, parentId: null, starterId: null })
    return id
  }

  canRenderEmoji(emoji: string): boolean { return customEmojiId(emoji) === undefined }

  async isMentioned(msg: InboundMessage, extraPatterns?: string[]): Promise<boolean> {
    if (new RegExp(`(^|\\W)@${LOCAL_BOT_ID}\\b`, 'i').test(msg.content)) return true
    if (this.isReplyToUs(msg)) return true
    return (extraPatterns ?? []).some(p => { try { return new RegExp(p, 'i').test(msg.content) } catch { return false } })
  }

  async getReplyContext(msg: InboundMessage): Promise<ReplyContext | null> {
    if (!msg.referenceMessageId) return null
    const ref = this.live(msg.referenceMessageId)
    return ref ? { id: ref.id, author: ref.authorId, content: ref.text || null, byUs: ref.authorId === LOCAL_BOT_ID } : { id: msg.referenceMessageId, author: null, content: null, byUs: false }
  }

  /** Who wrote each message is kept with it, so there is nothing to note. */
  noteSent(_id: string): void {}
  wasSentByUs(id: string): boolean { return this.msgs.get(id)?.authorId === LOCAL_BOT_ID }
  isReplyToUs(msg: InboundMessage): boolean { return !!msg.referenceMessageId && this.wasSentByUs(msg.referenceMessageId) }

  getThreadAnchor(threadId: string): { channelId: string; messageId: string } | null {
    const c = this.convs.get(threadId)
    return c?.kind === 'thread' && c.parentId && c.starterId ? { channelId: c.parentId, messageId: c.starterId } : null
  }

  async getThreadUrl(threadId: string): Promise<string> { return `${this.baseUrl()}/messages?in=${encodeURIComponent(threadId)}` }
  getMessageUrl(threadId: string, messageId: string): string { return `${this.baseUrl()}/messages?in=${encodeURIComponent(threadId)}&id=${encodeURIComponent(messageId)}` }

  // ---------------------------------------------------------------------------
  // State
  // ---------------------------------------------------------------------------

  /** A message by id, unless it was deleted. */
  live(id: string): LocalMessage | undefined {
    const m = this.msgs.get(id)
    return m && !m.deleted ? m : undefined
  }

  private baseUrl(): string { return `http://127.0.0.1:${this.server?.port ?? this.opts.port}` }

  private person(as: string): LocalResult<void> {
    if (!LOCAL_NAME_RE.test(as)) return fail(`"${as}" is not a user id: lowercase letters, digits, _ and -`)
    if (as === LOCAL_BOT_ID) return fail(`${LOCAL_BOT_ID} is the bot`)
    return { ok: true, value: undefined }
  }

  private conv(id: string): LocalConversation {
    const c = this.convs.get(id)
    if (!c) throw new Error(`local chat: no conversation ${id}`)
    return c
  }

  private mustGet(channelId: string, messageId: string): LocalMessage {
    const m = this.live(messageId)
    if (!m || m.in !== channelId) throw new Error(`local chat: no message ${messageId} in ${channelId}`)
    return m
  }

  private rootOf(c: LocalConversation): LocalConversation {
    return c.kind === 'thread' && c.parentId ? this.convs.get(c.parentId) ?? c : c
  }

  private inDM(c: LocalConversation): boolean { return this.rootOf(c).kind === 'dm' }

  private history(channelId: string): LocalMessage[] {
    this.conv(channelId)
    // ponytail: a scan of every message per read; an index per conversation if a chat grows past a few thousand messages.
    return [...this.msgs.values()].filter(m => m.in === channelId && !m.deleted).sort((a, b) => Number(a.id) - Number(b.id))
  }

  /** The thread a reply to `on` goes in: the one `on` is in, else the one that hangs on it, else a new one. Never a thread inside a thread. */
  private threadOn(on: LocalMessage, name: string): LocalConversation {
    const where = this.conv(on.in)
    if (where.kind === 'thread') return where
    return (on.threadId ? this.convs.get(on.threadId) : undefined) ?? this.openThread(on.in, name, on.id)
  }

  /** A new thread in a channel or DM: a thread's parent is never a thread. */
  private openThread(parentId: string, name: string, starterId: string | null): LocalConversation {
    if (this.conv(parentId).kind === 'thread') throw new Error(`local chat: ${parentId} is a thread; a thread opens in a channel or DM`)
    const thread: LocalConversation = { id: `t:${++this.rev}`, kind: 'thread', name: name.slice(0, 100) || 'Thread', parentId, starterId }
    this.putConv(thread)
    const starter = starterId ? this.msgs.get(starterId) : undefined
    if (starter) this.change(starter, { threadId: thread.id })
    return thread
  }

  private post(conv: string, authorId: string, text: string, opts: { replyTo?: string; buttons?: ButtonDef[]; files?: string[] }): LocalMessage {
    const rev = ++this.rev
    const msg: LocalMessage = {
      id: String(rev), in: conv, rev, authorId, text, createdAt: new Date().toISOString(), buttons: opts.buttons ?? [], edited: false, deleted: false,
      pinned: false, reactions: {}, replyTo: opts.replyTo ?? null, threadId: null, files: opts.files ?? [],
    }
    this.msgs.set(msg.id, msg)
    this.write({ msg })
    return msg
  }

  private change(msg: LocalMessage, patch: Partial<LocalMessage>): void {
    Object.assign(msg, patch, { rev: ++this.rev })
    this.write({ msg })
  }

  private setReaction(msg: LocalMessage, emoji: string, user: string, on: boolean): void {
    const users = (msg.reactions[emoji] ?? []).filter(u => u !== user)
    const reactions = { ...msg.reactions, [emoji]: on ? [...users, user] : users }
    if (reactions[emoji].length === 0) delete reactions[emoji]
    this.change(msg, { reactions })
  }

  private putConv(conv: LocalConversation): void {
    this.convs.set(conv.id, conv)
    this.write({ conv })
  }

  private inbound(m: LocalMessage): InboundMessage {
    const c = this.conv(m.in)
    const isThread = c.kind === 'thread'
    return {
      id: m.id, channelId: m.in, authorId: m.authorId, authorUsername: m.authorId, content: m.text,
      isDM: this.inDM(c), isThread, isBot: m.authorId === LOCAL_BOT_ID, parentChannelId: c.parentId,
      hasExistingThread: m.threadId !== null, existingThreadId: m.threadId, referenceMessageId: m.replyTo,
      effectiveThreadId: isThread ? m.in : m.threadId, attachments: [], createdAt: new Date(m.createdAt),
    }
  }

  private write(rec: Rec): void {
    appendFileSync(this.file, JSON.stringify(rec) + '\n')
    const waiting = [...this.waiters]
    for (const w of waiting) w()
  }

  private load(): void {
    mkdirSync(this.opts.stateDir, { recursive: true })
    if (!existsSync(this.file)) return
    const text = readFileSync(this.file, 'utf8')
    // A line cut short by a crash is ended here, so the next append starts a line of its own instead of joining it.
    if (text && !text.endsWith('\n')) appendFileSync(this.file, '\n')
    for (const line of text.split('\n')) {
      if (!line) continue
      let rec: Rec
      // A line cut short by a crash mid-write is the only one that cannot parse; the rest of the history still loads.
      try { rec = JSON.parse(line) as Rec } catch { continue }
      if ('msg' in rec) { this.msgs.set(rec.msg.id, rec.msg); this.rev = Math.max(this.rev, rec.msg.rev) }
      else if ('conv' in rec) { this.convs.set(rec.conv.id, rec.conv); if (rec.conv.kind === 'thread') this.rev = Math.max(this.rev, Number(rec.conv.id.slice(2))) }
      else this.convs.delete(rec.goneConv)
    }
  }
}

/** A message with its byline as a first line, as the other gateways show it above the text. */
const withByline = (text: string, byline?: string): string => byline ? [byline, text].filter(Boolean).join('\n') : text

const fetched = (m: LocalMessage): FetchedMessage => ({
  id: m.id, authorId: m.authorId, authorUsername: m.authorId, content: m.text, attachmentCount: m.files.length, createdAt: new Date(m.createdAt),
})

/** The conversation and message a local chat message link (`getMessageUrl`) names, or undefined for any other link. */
function parseMessageUrl(url: string, base: string): { in: string; id: string } | undefined {
  if (!url.startsWith(`${base}/messages?`)) return undefined
  const q = new URL(url).searchParams
  const conv = q.get('in'), id = q.get('id')
  return conv && id ? { in: conv, id } : undefined
}
