// What the Slack gateway (gateways/slack.ts) and the Slack connector (connectors/slack/) set up the same way, so the two differ only in behaviour.
//
// Shared: the Socket Mode connection, the link-preview fields, how a message's text is sent (`messageBody`), how a file is uploaded (`uploadFile`), and reading auth.test. Not shared: how each posts, throttles,
// retries, reads or downloads. Those differ on purpose, and a helper only one side uses does not belong here.

import { App, LogLevel, SocketModeReceiver } from '@slack/bolt'
import type { WebClient } from '@slack/web-api'
import { SLACK_CLIENT_PING_TIMEOUT_MS } from './constants.js'

/**
 * The Socket Mode receiver and the Bolt app on it. Built here, not by Bolt: Bolt's own receiver leaves out clientPingTimeout, and the headroom
 * is the point. `App` and `SocketModeReceiver` are read from the `@slack/bolt` binding at each call, so a test that swaps the module sees the swap.
 */
export function buildSocketApp(tokens: { appToken: string; botToken: string }): { app: App } {
  const receiver = new SocketModeReceiver({ appToken: tokens.appToken, clientPingTimeout: SLACK_CLIENT_PING_TIMEOUT_MS, logLevel: LogLevel.ERROR })
  neverConnectOnceStopped(receiver.client)
  const app = new App({ token: tokens.botToken, receiver, socketMode: true, logLevel: LogLevel.ERROR })
  return { app }
}

/** The slice of the SDK's Socket Mode client that says what happens to it. */
type SocketClient = { on(event: string, listener: (...args: unknown[]) => void): unknown }

/**
 * A client stopped while it is connecting ends with no socket. The SDK's `disconnect()` closes only the socket it has: a client stopped while it was asking Slack for a new
 * URL (its own reconnect) went on to connect, and that second connection took and acknowledged events nothing handled. `disconnecting` comes only
 * from `disconnect()`, and `authenticated` when the URL has come, before a socket is made on it. Throwing there sends the SDK down its own
 * failed-URL path (it logs one error), which ends there while the client stays stopped: a stopped client is replaced, never started again. A stop
 * landing between `authenticated` and the socket being made is past that throw, so a stopped client that still connects is disconnected at once.
 */
export function neverConnectOnceStopped(client: SocketClient & { disconnect(): Promise<void> }): void {
  let stopped = false
  client.on('disconnecting', () => { stopped = true })
  client.on('authenticated', () => { if (stopped) throw new Error('this connection was stopped while it was being opened, so it is not opened') })
  client.on('connected', () => { if (stopped) void client.disconnect() })
}

/** What Slack says of a connection itself: `counted`, how many the app has open and Slack's id for the app, in the `hello` that opens each one; `closing`, that Slack is about to close this one. */
export type ConnectionNotices = { counted(count: number, appId?: string): void; closing(): void }

/** Hands over Slack's connection notices, read from the raw frames: the SDK drops the count, and keeps the `disconnect` to itself. */
export function onConnectionNotices(client: SocketClient, to: ConnectionNotices): void {
  client.on('ws_message', (data, isBinary) => {
    if (isBinary) return
    const text = String(data)
    if (!text.includes('num_connections') && !text.includes('"disconnect"')) return
    let frame: { type?: string; num_connections?: unknown; connection_info?: { app_id?: string } }
    try { frame = JSON.parse(text) } catch { return } // the SDK ignores a frame it cannot parse, and logs it
    if (frame.type === 'hello' && typeof frame.num_connections === 'number') to.counted(frame.num_connections, frame.connection_info?.app_id)
    if (frame.type === 'disconnect') to.closing()
  })
}

/** The chat.postMessage fields that turn link previews off, or none when previews stay as Slack's own default. */
export function unfurlFields(off: boolean): { unfurl_links?: false; unfurl_media?: false } {
  return off ? { unfurl_links: false, unfurl_media: false } : {}
}

/** Hydra's cutoff for `markdown_text` (Slack's own cap is 12,000 characters); past it a message goes as classic mrkdwn `text`. */
export const MARKDOWN_TEXT_MAX = 12000

/**
 * The body field for chat.postMessage and chat.update, one rule for the Slack gateway and the Slack connector. Sessions write GitHub-flavoured
 * markdown, and Slack renders that (tables, lists, headings, `**bold**`, `[text](url)`) only through `markdown_text`; Slack does the conversion,
 * so the text goes byte for byte. Classic `text` goes only for text that is already Slack mrkdwn (`mrkdwn`: the gateway's Block Kit button messages)
 * and for text past `MARKDOWN_TEXT_MAX`. `markdown_text` cannot be combined with `text` or `blocks`.
 *
 * Tags need no exception. A `<@U…>` sent in `markdown_text` is stored as the same `rich_text` `user` element as one sent in `text` (read back
 * with conversations.replies on 23 Nov, two posts of each kind), and a mention is that element, not the field it was sent in.
 */
export function messageBody(text: string, mrkdwn = false): { text: string } | { markdown_text: string } {
  return mrkdwn || text.length > MARKDOWN_TEXT_MAX ? { text } : { markdown_text: text }
}

/**
 * One file into a conversation, in `threadTs`'s thread when given, as the client's bot: files.uploadV2, which is Slack's external upload
 * (files.getUploadURLExternal, the bytes to the URL it gives, files.completeUploadExternal) and needs files:write. With no channel, the upload is
 * completed with none: the file is shared nowhere (a message's image block can show it). It takes the bytes, not a path: which files may be read
 * is the caller's to decide. Resolves to Slack's id for the file.
 */
export async function uploadFile(client: Pick<WebClient, 'files'>, channel: string | undefined, threadTs: string | undefined, file: Buffer, filename: string): Promise<string | undefined> {
  const r = await client.files.uploadV2(!channel ? { file, filename } : threadTs ? { channel_id: channel, file, filename, thread_ts: threadTs } : { channel_id: channel, file, filename }) as { files?: { files?: { id?: string }[] }[] }
  return r.files?.[0]?.files?.[0]?.id
}

/** A reaction on one message as the token's bot: reactions.add, or with `remove` reactions.remove (which takes off only that bot's own). */
export async function setReaction(client: Pick<WebClient, 'reactions'>, token: string, channel: string, ts: string, name: string, remove = false): Promise<void> {
  const r = { token, channel, timestamp: ts, name }
  await (remove ? client.reactions.remove(r) : client.reactions.add(r))
}

/** Slack's `missing_scope` names the scope it needed and the ones the token has, and `invalid_blocks` comes with what was wrong; the SDK's message drops both. Its words stay first: outcome.ts reads them as a refusal. */
export function explainSlackError(err: unknown): Error {
  const data = (err as { data?: { error?: string; needed?: string; provided?: string } } | null)?.data
  if (data?.error === 'missing_scope' && err instanceof Error) return new Error(`${err.message} (the token needs ${data.needed ?? '(unnamed)'} and has ${data.provided ?? '(unknown)'})`)
  // invalid_blocks alone does not say which block: Slack's messages do (`[ERROR] invalid slack file [json-pointer:/blocks/1/…]`).
  const said = (err as { data?: { response_metadata?: { messages?: unknown } } } | null)?.data?.response_metadata?.messages
  if (data?.error === 'invalid_blocks' && err instanceof Error && Array.isArray(said) && said.length) return new Error(`${err.message} (${said.map(String).join('; ')})`)
  return err instanceof Error ? err : new Error(String(err))
}

/** The bot's identity in an auth.test response (`user` is its Slack handle, what `/invite @…` takes); a field Slack left out is absent. */
export function parseAuth(auth: { bot_id?: string; user_id?: string; user?: string; url?: string }): { botId?: string; userId?: string; handle?: string; url?: string } {
  return { ...(auth.bot_id !== undefined && { botId: auth.bot_id }), ...(auth.user_id !== undefined && { userId: auth.user_id }), ...(auth.user && { handle: auth.user }), ...(auth.url && { url: auth.url }) }
}
