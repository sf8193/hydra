// The web app's gateway: no outside service and no message store, since a web chat is read from the agents' own logs.
// A send only mints an id, and a history read finds nothing.

import { createHash, randomUUID } from 'crypto'
import { writeFileSync } from 'fs'
import { nowMs } from '../shared/clock.js'
import { WEB_DM_DIGIT } from '../shared/gateways/web.js'
import { isWebThread } from '../shared/specialist-name.js'
import { gatewayProfile } from '../shared/gateways/index.js'
import type { ButtonClick, ChannelInfo, ChatGateway, InboundMessage, InboundOutcome, SentMessage, ThreadInfo } from './gateway.js'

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
  readonly botId = null
  readonly canThreadInDM = true
  readonly dmThreadsAreExclusive = true
  readonly postsReactions = gatewayProfile('web').postsReactions
  readonly maxMessageLength = 100_000
  readonly maxAttachments = 10
  /** What the daemon registered, for the web app to call. */
  readonly handlers: {
    message?: (msg: InboundMessage) => Promise<InboundOutcome>
    threadDelete?: (threadId: string) => void
    messageDelete?: (messageId: string, threadId: string | null) => void
    buttonClick?: (click: ButtonClick) => void
  } = {}
  private heartbeat: ReturnType<typeof setInterval> | undefined
  private lastMessage = 0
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
  onMessageDelete(handler: (messageId: string, threadId: string | null) => void): void { this.handlers.messageDelete = handler }
  onButtonClick(handler: (click: ButtonClick) => void): void { this.handlers.buttonClick = handler }

  private post(channelId: string): SentMessage {
    this.lastMessage = Math.max(this.lastMessage + 1, nowMs() * 1000)
    return { id: String(this.lastMessage), channelId }
  }
  async send(channelId: string): Promise<SentMessage> { return this.post(channelId) }
  async edit(_channelId: string, messageId: string): Promise<string> { return messageId }
  async delete(): Promise<void> {}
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
  async fetchMessages(): Promise<[]> { return [] }
  async readLinkedMessage(): Promise<undefined> { return undefined }
  async fetchMessagePage(): Promise<{ messages: [] }> { return { messages: [] } }
  // Not "deleted" (null): with no store, web cannot tell.
  async fetchMessageById(): Promise<never> { throw new Error('web keeps no messages') }
  async createThread(): Promise<ThreadInfo> {
    const id = newThreadId()
    return { id, url: await this.getThreadUrl(id) }
  }
  async startThreadOnMessage(): Promise<string> { return newThreadId() }
  async getThreadStarterInfo(): Promise<null> { return null }
  async downloadAttachments(): Promise<[]> { return [] }

  async openDMChannel(userId: string): Promise<string> { return dmId(userId) }
  async sendDM(userId: string): Promise<SentMessage> { return this.post(dmId(userId)) }

  canRenderEmoji(emoji: string): boolean { return !emoji.startsWith('<') }
  async isMentioned(): Promise<boolean> { return false }
  // Nothing is received on web yet, so no message can answer one of ours.
  noteSent(): void {}
  wasSentByUs(): boolean { return false }
  isReplyToUs(): boolean { return false }

  getThreadAnchor(): null { return null }
  // There is no page to link to yet.
  async getThreadUrl(_threadId: string): Promise<string> { return '' }
  getMessageUrl(): string { return '' }
}
