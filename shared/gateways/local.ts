import type { GatewayProfile } from './profile.js'

// The local chat (gateways/local.ts): a chat hydra serves itself over HTTP on 127.0.0.1, for people and agents without Slack or Discord.
// Conversation ids carry their kind, so none can be taken for a session name: a channel `c:<name>`, a DM `dm:<user id>` (one bot, so one DM
// per person), a thread `t:<n>`. Channels are addressed by id, never by `#name`. Nothing previews a link, and a reaction the bot posts is
// stored and shown to readers.

/** A local user id (`me`, `alice`, `persona-3`): also a channel's name. No `:`, so `dm:<user id>` reads back. */
export const LOCAL_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/
/** A local channel's id, as a place names it (`local:c:general`). A thread (`t:<n>`) is never a place: it belongs to its channel's. */
export const LOCAL_CHANNEL_ID_RE = /^c:[a-z0-9][a-z0-9_-]{0,63}$/
/** A local thread's id. */
export const LOCAL_THREAD_ID_RE = /^t:\d+$/
/** The bot's user id: a message tags it with `@hydra`. */
export const LOCAL_BOT_ID = 'hydra'
/** The channel every local chat starts with. */
export const LOCAL_DEFAULT_CHANNEL = 'c:general'
/** The port the local chat's HTTP API listens on when LOCAL_CHAT_PORT is unset. */
export const LOCAL_CHAT_DEFAULT_PORT = 8787
/** LOCAL_CHAT_PORT's value: the default when unset or blank; undefined when it is not a port. */
export function localChatPort(raw: string | undefined): number | undefined {
  const v = raw?.trim()
  if (!v) return LOCAL_CHAT_DEFAULT_PORT
  const n = Number(v)
  return /^\d+$/.test(v) && n >= 1 && n <= 65535 ? n : undefined
}

export const local: GatewayProfile = {
  label: 'local chat', channelNames: false, perAppDms: false, previewsWrappedLinks: false,
  postsReactions: true,
  isDmId: id => id.startsWith('dm:'),
}
