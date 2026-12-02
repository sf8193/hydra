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
  const app = new App({ token: tokens.botToken, receiver, socketMode: true, logLevel: LogLevel.ERROR })
  return { app }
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

/** The bot's identity in an auth.test response; a field Slack left out is absent. */
export function parseAuth(auth: { bot_id?: string; user_id?: string; url?: string }): { botId?: string; userId?: string; url?: string } {
  return { ...(auth.bot_id !== undefined && { botId: auth.bot_id }), ...(auth.user_id !== undefined && { userId: auth.user_id }), ...(auth.url && { url: auth.url }) }
}
