// One accepted Slack message as an `Item`, and how a batch of them is rendered and packed for delivery to a session.
import { randomBytes } from 'crypto'
import { attr, clean, fence, oneLine, quoteBody, UNTRUSTED_TEXT_MAX_CHARS } from '../../shared/untrusted-text.js'
import { archiveUrl, conversationId, TOP_LEVEL } from '../../shared/slack-conversation.js'
import { isDm } from './places.js'
import type { ConversationEntry, FileRef, SlackFile } from './conversation-types.js'

/**
 * Who sent a message in a thread bound to a session's thread, as that session weighs it: the operator, someone declared in hydra.toml's `[people]` (approved),
 * or anyone else.
 */
export type SenderStanding = 'operator' | 'approved' | 'other'

/**
 * One message. `person`, `roles` and `operator` are who hydra.toml says sent it, filled in at delivery. `tagged` and `from` are set only on a
 * delivery to the session the conversation is bound to (`boundSessionFacts`).
 */
export type Item = {
  ts: string; user?: string; name?: string; person?: string; roles?: string[]; operator?: boolean
  kind: 'mention' | 'follow-up' | 'dm' | 'reaction' | 'edit'; text: string; files?: SlackFile[]; saved?: FileRef[]
  /** Slack's `edited.ts` when this item is an operator edit (`kind === 'edit'`). */
  editedTs?: string
  /** The `[voice transcript]` block for the item's audio, kept apart from the typed `text` so it has its own cap (`SPOKEN_MAX_BYTES`) and note. */
  spoken?: string
  /** The part of `spoken` the guard judged for the conversation's own specialist, when `spoken` holds more: what a delivery that falls back to that specialist carries. */
  spokenCleared?: string
  tagged?: boolean; from?: SenderStanding
  /** How routing took it, kept for the event written when its delivery settles: `via` is what chose the place, `tagged` whether the text tags the bot. */
  routed?: { via: string; tagged: boolean }
}

export const ITEM_TEXT_MAX_CHARS = UNTRUSTED_TEXT_MAX_CHARS
/**
 * The most bytes of transcript one message carries (about three minutes of English): bytes, not characters, because a delivery is bounded in bytes and a
 * transcript can be in any script. It is not a guarantee that the message fits: typed text (`ITEM_TEXT_MAX_CHARS`) in a 3- or 4-byte script with files can leave
 * less room, and then `deliverGroup` sends the batch again without its transcripts rather than lose the message.
 */
export const SPOKEN_MAX_BYTES = 3000
const audioIsListed = (cut: number): string => ` […transcript cut; ${cut} more characters; the audio file is listed below]`
/** `quoteBody` cuts by characters: this finds the character count that fits `SPOKEN_MAX_BYTES`. */
function spokenChars(text: string): number {
  let bytes = 0, n = 0
  for (const ch of Array.from(clean(text))) { bytes += Buffer.byteLength(ch); if (bytes > SPOKEN_MAX_BYTES) break; n++ }
  return n
}
export const BATCH_MAX_BYTES = 8000

/** Unique token for an item within a thread: an `[edit]` pairs `ts` with `editedTs`; originals always keep their plain `ts`. */
export const itemKey = (i: Pick<Item, 'ts' | 'kind' | 'editedTs'>): string =>
  i.kind === 'edit' && i.editedTs ? `${i.ts}:${i.editedTs}` : i.ts

/** Chronological timestamp of an item: when an edit happened, else when the message was posted. */
export const itemOrderTs = (i: Pick<Item, 'ts' | 'kind' | 'editedTs'>): string =>
  i.kind === 'edit' && i.editedTs ? i.editedTs : i.ts

/**
 * One message, as the specialist reads it. Who sent it rides as attributes on its header line, never as prose, and the
 * words are quoted line by line so they cannot pose as a header.
 */
export function renderItem(i: Item): string {
  const name = oneLine(i.name, 60)
  const who = [
    `person=${i.person ? attr(i.person) : 'null'}`,
    `roles=${attr((i.roles ?? ['anyone']).join(','))}`,
    `operator=${i.operator ? 'true' : 'false'}`,
    ...(i.user ? [`address=${attr(`slack:${i.user}`)}`] : []),
    ...(name ? [`name=${attr(name)}`] : []),
    ...(i.from ? [`tagged=${i.tagged ? 'true' : 'false'}`, `from=${i.from}`] : []),
  ]
  // File names are the sender's words too: one line each, cleaned, and never at the start of a line where they could pose as an item.
  const files = (i.saved ?? []).map(f => `  file: ${oneLine(f.name, 120) || '(unnamed)'}${f.size !== undefined ? ` (${formatBytes(f.size)})` : ''}${f.path ? ` → ${f.path}` : `: ${f.note}`}`)
  const head = `[${i.kind} ts=${attr(i.ts)}${i.kind === 'edit' && i.editedTs ? ` edited_ts=${attr(i.editedTs)}` : ''} ${who.join(' ')}]`
  return [head, quoteBody(i.text), ...(i.spoken ? [quoteBody(i.spoken, spokenChars(i.spoken), audioIsListed)] : []), ...files].join('\n')
}

const formatBytes = (n: number): string => n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${Math.round(n / 1024)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`

/**
 * hydra's line in every delivery from a Slack conversation: its audience is outside hydra, so what a session says there is about their ask and
 * nothing of hydra's own. Fixed text: no sender line can change or imitate it (it sits outside the quoted words).
 */
export const EXTERNAL_AUDIENCE_NOTE = "hydra: this conversation's audience is outside hydra. Reply only about their ask, and never post links to Discord, hydra or private Slack conversations, or internal session names."

/**
 * What the specialist's occupant reads. The Slack text is other people's words, so it sits inside the untrusted
 * envelope: markers carrying a one-off nonce the text cannot forge. Where it was said rides on the opening marker.
 */
export function formatDelivery(
  entry: Pick<ConversationEntry, 'channel' | 'threadTs'>,
  items: Item[],
  where: { place: string; workspaceUrl?: string; note?: string },
  nonce: string = randomBytes(6).toString('hex'),
): string {
  const dm = isDm(entry.channel)
  const link = where.workspaceUrl ? archiveUrl(where.workspaceUrl, entry.channel, dm || entry.threadTs === TOP_LEVEL ? undefined : entry.threadTs) : undefined
  const attrs = [`place=${attr(where.place)}`, `conversation=${attr(conversationId(entry))}`, ...(link ? [`link=${attr(link)}`] : [])]
  // hydra's own line, unquoted, ahead of the items: every line of a sender's words is quoted, so none can pose as it.
  return fence('SLACK-UNTRUSTED', nonce, attrs, [EXTERNAL_AUDIENCE_NOTE, ...(where.note ? [where.note] : []), items.map(renderItem).join('\n\n')])
}

/**
 * What main is told with the first messages of a channel thread new to it: main answers it, or hands it to a session. The bind sends
 * the notice to that session's own thread, never into the Slack thread.
 */
export const NEW_TO_MAIN_NOTE = 'hydra: this Slack thread is new to main. Answer it (reply with the conversation above as chat_id), or hand it to a session: '
  + 'one already on this work, or one you spawn for it, with `hydra conversations bind <conversation> thread:<thread id> --why "<one line>"`. '
  + 'The bind posts nothing in the Slack thread: the notice (which session took it, a link to its thread, and the reason) goes to that session\'s own thread. Later messages in the Slack thread go to that session, which answers there about the ask.'

/**
 * When the app uses `router = "main"`, main reads the thread, starts (or picks) a session with what was asked, the conversation id,
 * and to answer with `reply` as its topic, binds the thread with `bind_conversation`, and posts nothing in Slack itself. Everyone else keeps `NEW_TO_MAIN_NOTE` unchanged.
 */
export const ROUTER_MAIN_NOTE = 'hydra: this Slack thread is new to main. Read the thread first, start a session for it (or pick one already on this work) with what was asked, the conversation id, and to answer with `reply` as its topic, '
  + 'bind the thread with `bind_conversation({ conversation, target, why })`, and let that session answer in the thread. '
  + 'Do not post in Slack yourself. The bind posts nothing in Slack.'

/** Whether the app was tagged in it: in a DM only `routed` says so. */
export const isTagged = (i: Item): boolean => i.kind === 'mention' || !!i.routed?.tagged

/**
 * A delivery's items as the session the conversation is bound to reads them: whether the app that heard the thread was tagged in each
 * (isTagged), and who sent it. Approved is declared in `[people]`, the roster: the default a specialist's `reachable_by` admits.
 */
export const boundSessionFacts = (items: Item[]): Item[] => items.map(i => ({ ...i, tagged: isTagged(i), from: i.operator ? 'operator' : i.person ? 'approved' : 'other' }))

/** Whether a message likely asks the session its conversation is bound to: the app was tagged in it by the operator or an approved person. */
export const asksBoundSession = (i: Item): boolean => i.tagged === true && (i.from === 'operator' || i.from === 'approved')

/** How many asking messages the line names; past that it counts them, so the line stays within the room packing leaves for it. */
const ASKED_NAMED_MAX = 5
/** Room a delivery to a session's thread keeps for the line and the facts it adds beyond what `packItems` counts. */
export const BOUND_NOTE_ROOM = 700 + EXTERNAL_AUDIENCE_NOTE.length

/**
 * The hydra line the session a conversation is bound to reads with each delivery: the default its items' facts suggest, which the session applies with
 * judgment. A tag from the operator or an approved person likely asks something; anything else is for listening. A session that may not speak
 * there (restricted or write-confined: `speaks` false) is told it only listens.
 */
export function boundSessionNote(items: Item[], app: string, speaks: boolean): string {
  if (!speaks) return 'hydra: this Slack thread is bound to you to listen to: this session does not speak in Slack here (reply would be refused), so take it in and stay quiet.'
  const asking = items.filter(asksBoundSession).map(i => `ts=${i.ts}`)
  const asked = asking.length > ASKED_NAMED_MAX ? [...asking.slice(0, ASKED_NAMED_MAX), `${asking.length - ASKED_NAMED_MAX} more`] : asking
  if (!asked.length) return `hydra: this Slack thread is bound to you, and you are listening: nothing here tags ${app} from the operator or an approved person (from=operator or from=approved). Stay quiet in Slack.`
  return `hydra: this Slack thread is bound to you, and the operator or an approved person tagged ${app} in ${asked.join(', ')}: you are likely being asked. `
    + 'Answer in the thread (reply with the conversation above as chat_id) if it asks or needs something from you; a pure cc needs no reply.'
    + (asking.length < items.length ? ' The other messages here are for listening.' : '')
}

/** Split a burst into deliveries that each fit under the cap. */
export function packItems(items: Item[], maxBytes: number = BATCH_MAX_BYTES): Item[][] {
  const overhead = 700 // header, permalink, markers
  const batches: Item[][] = []
  let current: Item[] = []
  let size = overhead
  for (const item of items) {
    const bytes = Buffer.byteLength(renderItem(item)) + 2
    if (current.length && size + bytes > maxBytes) { batches.push(current); current = []; size = overhead }
    current.push(item)
    size += bytes
  }
  if (current.length) batches.push(current)
  return batches
}
