// The web app's gateway: no outside service and no message store, since a web chat is read from the agents' own logs.
// A send mints an id and tells the page.

import { createHash, randomUUID } from 'crypto'
import { readFileSync, writeFileSync } from 'fs'
import { nowDate, nowMs } from '../shared/clock.js'
import type { ChatResponse, PageEvent } from '../shared/web-api.js'
import { DEFAULT_LAYOUT } from '../shared/home-layout.js'
import { WEB_DM_DIGIT } from '../shared/gateways/web.js'
import { MAX_FILES } from '../shared/web-files.js'
import { attach, drop, filesOf, keep } from '../infra/web-files.js'
import { changeLine, keepPosts } from '../infra/web-kept.js'
import { isWebThread } from '../shared/specialist-name.js'
import { gatewayProfile } from '../shared/gateways/index.js'
import type { ButtonClick, ChannelInfo, ChatGateway, DownloadedFile, FetchedMessage, HomeDrawing, InboundMessage, InboundOutcome, InboxStore, PageLink, SendOptions, SentMessage, ThreadInfo, EditOptions } from './gateway.js'

/** Well inside the age at which the watchdog calls a heartbeat stale. */
const HEARTBEAT_MS = 10_000

const newThreadId = (): string => `web-${randomUUID()}`

/** The same id for the same operator across restarts: a thread id's shape, with the version digit that marks a DM. */
const dmId = (userId: string): string => {
  const h = createHash('sha256').update(userId).digest('hex')
  return `web-${h.slice(0, 8)}-${h.slice(8, 12)}-${WEB_DM_DIGIT}${h.slice(13, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`
}

export class WebGateway implements ChatGateway {
  readonly platform = 'web' as const
  /** Every session posts as this one, as they share the bot on Discord: `fetch_messages` marks these `me`. */
  readonly botId = 'web-bot'
  private chat: (thread: string) => ChatResponse = () => { throw new Error('the web server is not up, so no chat can be read') }
  readonly canThreadInDM = true
  readonly dmThreadsAreExclusive = true
  readonly postsReactions = gatewayProfile('web').postsReactions
  readonly closingStatus = gatewayProfile('web').closingStatus
  readonly maxMessageLength = 100_000
  readonly maxAttachments = MAX_FILES
  /** What the daemon registered, for the web app to call. */
  readonly handlers: {
    message?: (msg: InboundMessage) => Promise<InboundOutcome>
    threadDelete?: (threadId: string) => void
    messageDelete?: (messageId: string, threadId: string) => void
    buttonClick?: (click: ButtonClick) => void
  } = {}
  private heartbeat: ReturnType<typeof setInterval> | undefined
  private lastMessage = 0
  private hear: (event: PageEvent) => void = () => {}
  /** What the operator wrote: nobody else edits or deletes it. */
  private readonly theirs = new Set<string>()
  /** The page lists every item and nests sessions; a feed's line is plain text. */
  readonly homeDrawing: HomeDrawing = {
    fits: () => true, surface: 'web', nests: true, uncut: true, eachCrash: true, keepLongIdle: true, layout: DEFAULT_LAYOUT,
    change: c => `${c.key}${c.move?.to ? `: ${c.move.to}` : ''}`,
    handoff: h => `${h.key}${'done' in h ? ' done' : ''}`,
  }
  /** Set by the daemon; no operators until then. */
  operators: () => string[] = () => []

  constructor(private readonly heartbeatPath: string) {}

  async start(): Promise<void> {
    this.beat()
    this.heartbeat = setInterval(() => this.beat(), HEARTBEAT_MS)
  }
  async stop(): Promise<void> {
    clearInterval(this.heartbeat)
    this.heartbeat = undefined
  }
  isConnected(): boolean { return this.heartbeat !== undefined }
  private beat(): void {
    try { writeFileSync(this.heartbeatPath, String(nowMs()) + '\n') } catch {}
  }

  onMessage(handler: (msg: InboundMessage) => Promise<InboundOutcome>): void { this.handlers.message = handler }
  onThreadDelete(handler: (threadId: string) => void): void { this.handlers.threadDelete = handler }
  onMessageDelete(handler: (messageId: string, threadId: string) => void): void { this.handlers.messageDelete = handler }
  onButtonClick(handler: (click: ButtonClick) => void): void { this.handlers.buttonClick = handler }

  private mint(channelId: string): SentMessage {
    this.lastMessage = Math.max(this.lastMessage + 1, nowMs() * 1000)
    return { id: String(this.lastMessage), channelId }
  }
  async send(channelId: string, text: string, opts?: SendOptions): Promise<SentMessage> {
    const sent = this.mint(channelId)
    const at = nowDate().toISOString()
    // Hydra's own notice shows none.
    if (opts?.author) keep(channelId, sent.id, opts.files ?? [])
    if (opts?.keep) keepPosts(channelId, [{ id: sent.id, at, text, line: true }])
    // A question's card (two buttons or more; an act report has one): the page draws it from the decision log, never from this post.
    this.hear(opts?.author === 'in-log' || (opts?.card && (opts.buttons?.length ?? 0) > 1)
      ? { type: 'reread', thread: channelId }
      : opts?.author
      ? { type: 'message', thread: channelId, message: { id: sent.id, at, from: opts.author, text, files: filesOf(channelId, sent.id).map(f => f.name) } }
      : { type: 'notice', thread: channelId, id: sent.id, at, text })
    return sent
  }
  private ours(messageId: string): void {
    if (this.theirs.has(messageId)) throw new Error(`message ${messageId} is the operator's: only its writer changes it`)
  }
  async edit(channelId: string, messageId: string, text: string, opts?: EditOptions): Promise<string> {
    this.ours(messageId)
    changeLine(channelId, messageId, text, opts?.keep)
    this.hear({ type: 'edit', thread: channelId, id: messageId, text })
    // A card the page never drew: its closing line is in the log, so the page reads again.
    if (opts?.card) this.hear({ type: 'reread', thread: channelId })
    return messageId
  }
  async delete(channelId: string, messageId: string): Promise<void> {
    this.ours(messageId)
    drop(channelId, messageId)
    changeLine(channelId, messageId)
    this.hear({ type: 'delete', thread: channelId, id: messageId })
    this.handlers.messageDelete?.(messageId, channelId)
  }
  async react(): Promise<void> {}
  async unreact(): Promise<void> {}
  async typing(): Promise<void> {}

  isThreadId(id: string): boolean { return isWebThread(id) }
  async threadExists(threadId: string): Promise<boolean> { return this.isThreadId(threadId) }
  /** Every conversation on web is the operator's own: their DM, or a thread under it. */
  async fetchChannel(id: string): Promise<ChannelInfo> {
    if (!this.isThreadId(id)) throw new Error(`${id} is not a web thread id`)
    const operators = this.operators()
    const isThread = !gatewayProfile('web').isDmId(id)
    // A former operator's DM has no recipient, so `reply` and pins refuse it.
    const recipientId = (isThread ? operators[0] : operators.find(u => dmId(u) === id)) ?? ''
    const parentId = isThread && recipientId ? dmId(recipientId) : null
    return { id, isDM: true, isThread, parentId, recipientId, sendable: true }
  }
  /** The newest `limit` of the chat, oldest first. Hydra's notices are among them, so a chat that can't be read never looks empty. */
  async fetchMessages(channelId: string, limit: number): Promise<FetchedMessage[]> {
    if (!this.isThreadId(channelId)) throw new Error(`${channelId} is not a web thread id`)
    const { messages, notices } = this.chat(channelId)
    const line = (id: string, at: string, author: string, content: string, attachmentCount = 0): FetchedMessage =>
      ({ id, createdAt: new Date(at), authorId: author, byHand: author !== this.botId && author !== 'hydra', authorUsername: author, content, attachmentCount })
    const said = messages.map(m => {
      const who = m.from.who === 'operator' ? this.page.operator() : m.from.who === 'session' ? this.botId : m.from.name
      return line(m.id, m.at, who, m.text, m.files.length)
    })
    return [...said, ...notices.map(n => line(n.id, n.at, 'hydra', n.text))].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime()).slice(-limit)
  }
  async readLinkedMessage(): Promise<undefined> { return undefined }
  /** The whole chat at once: what a transcript save writes out. What it then deletes is noted as struck, so the logs don't bring it back. */
  async fetchMessagePage(channelId: string): Promise<{ messages: FetchedMessage[] }> { return { messages: await this.fetchMessages(channelId, Infinity) } }
  // Not "deleted" (null): with no store, web cannot tell. So a save leaves in place what the chat no longer holds.
  async fetchMessageById(): Promise<never> { throw new Error('web keeps no messages') }
  async fetchMessagesBefore(): Promise<never> { throw new Error('web keeps no messages') }
  async readTyped(channelId: string, messageId: string): Promise<FetchedMessage | null> {
    return (await this.fetchMessages(channelId, Infinity)).find(m => m.id === messageId) ?? null
  }
  async createThread(): Promise<ThreadInfo> {
    const id = newThreadId()
    return { id, url: await this.getThreadUrl(id) }
  }
  async startThreadOnMessage(): Promise<string> { return newThreadId() }
  async getThreadStarterInfo(): Promise<null> { return null }
  /** Nothing is fetched: hydra has its own copy. */
  async downloadAttachments(channelId: string, messageId: string, store: InboxStore): Promise<DownloadedFile[]> {
    const files = filesOf(channelId, messageId)
    const paths = files.length ? await store(files.map(f => ({ name: f.name, data: readFileSync(f.path) }))) : []
    return files.map((f, i) => ({ path: paths[i]!, name: f.name, contentType: f.type, sizeKB: (f.size / 1024).toFixed(0) }))
  }

  noSessionFor(threadId: string): void { void this.send(threadId, 'No session is running in this chat, so main got your message.') }
  /** A change to the board: the page reads it again, so nothing of it is sent. */
  async publishHomeTab(): Promise<void> { this.hear({ type: 'board' }) }

  readonly page: PageLink = {
    listen: fn => {
      this.hear = fn
      return () => { this.hear = () => {} }
    },
    setChatReader: chat => { this.chat = chat },
    redraw: () => this.hear({ type: 'board' }),
    operator: () => this.operators()[0] ?? '',
    post: (thread, text, key, sentFrom, files = [], { command, tapped } = {}) => {
      const operator = this.page.operator()
      const { id } = this.mint(thread)
      this.theirs.add(id)
      attach(thread, id, files)
      const attached = filesOf(thread, id)
      const at = nowDate()
      const isThread = !gatewayProfile('web').isDmId(thread)
      // The same message the other gateways hand the router, so it is gated, queued and delivered by the same rules.
      void this.handlers.message!({
        id, channelId: thread, authorId: operator, authorUsername: operator, content: text, isDM: true, isThread, isBot: false, byHand: true,
        parentChannelId: isThread ? dmId(operator) : null, hasExistingThread: false, existingThreadId: null, referenceMessageId: null,
        effectiveThreadId: isThread ? thread : null, attachments: attached.map((f, i) => ({ id: String(i), name: f.name, contentType: f.type, size: f.size, url: '' })), createdAt: at, sentFrom, ...(tapped && { tapped: true }),
      }).then(out => typeof out === 'object' && out.took).catch(err => { process.stderr.write(`web gateway: message ${id} in ${thread} was not delivered: ${err}\n`); return false }).then(took => tapped?.(took))
      this.hear({ type: 'message', thread, message: { id, at: at.toISOString(), from: { who: 'operator' }, text, files: attached.map(f => f.name), ...(command && { command }) }, key })
      return id
    },
  }

  async openDMChannel(userId: string): Promise<string> { return dmId(userId) }
  async sendDM(userId: string, text: string): Promise<SentMessage> { return this.send(dmId(userId), text) }

  canRenderEmoji(emoji: string): boolean { return !emoji.startsWith('<') }
  async isMentioned(): Promise<boolean> { return false }
  // A web message points at none it answers.
  noteSent(): void {}
  wasSentByUs(): boolean { return false }
  isReplyToUs(): boolean { return false }

  getThreadAnchor(): null { return null }
  // No link: nothing on the page is addressed by a thread's URL.
  async getThreadUrl(_threadId: string): Promise<string> { return '' }
  getMessageUrl(): string { return '' }
}
