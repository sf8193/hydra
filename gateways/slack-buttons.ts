// A Slack message with buttons, as Block Kit: one shape for a new message, a DM, and a click's update (gateways/slack.ts).
// Block Kit reads classic mrkdwn, where `<!channel>`, `<@U…>` and `<url|label>` are live: text a session wrote (a diff line, a tool's
// input) could ping a channel or show a label that is not in it. So fenced code goes out as `rich_text_preformatted`, whose text is
// never parsed, and every other `&`, `<` and `>` is escaped but hydra's own mention of a person (`<@U…>`, outside a code span).
// A section's text holds at most 3000 characters: longer prose and code are split across blocks.

import type { ButtonDef } from './gateway.js'
import { cutFirstLine } from '../shared/hydra-marks.js'

/** What a button click's payload says of the message it was on (Slack's `block_actions` body). */
export type SlackClickBody = { message?: { ts?: string; edited?: unknown }; container?: { channel_id?: string; message_ts?: string }; channel?: { id?: string } }
/** Reads one message: what `conversations.replies` gives for its ts (the message itself first). */
export type SlackReader = { conversations: { replies(args: { channel: string; ts: string; limit: number }): Promise<{ messages?: Array<{ ts?: string; edited?: unknown }> }> } }

/**
 * Whether the message a button was on was edited after it was posted. Slack marks an edited message with `edited` (who, when): the
 * click's payload carries the message when it can, and otherwise it is read once by its ts. Undefined when neither says.
 */
export async function slackMessageEdited(body: SlackClickBody, client: SlackReader): Promise<boolean | undefined> {
  if (body.message) return body.message.edited !== undefined
  const channel = body.container?.channel_id ?? body.channel?.id, ts = body.container?.message_ts
  if (!channel || !ts) return undefined
  try {
    const m = (await client.conversations.replies({ channel, ts, limit: 1 })).messages?.find(x => x.ts === ts)
    return m ? m.edited !== undefined : undefined
  } catch { return undefined }
}

/** Slack's limit on one section's text, and the size each preformatted block is cut to. */
export const SLACK_SECTION_MAX = 3000

const escapeAll = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
/** The text a click's message carries back (`body.message.text`), as hydra wrote it before `slackButtonMessage` escaped it. */
export const slackUnescape = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')

/** Prose as mrkdwn: a code span is escaped whole; outside one, only hydra's own `<@U…>` stays live. A `card` (a decision card, hydra's own
 *  markdown) also turns `**bold**` into mrkdwn's `*bold*`, around a code span or a mention too (a `**` inside a code span stays), and
 *  keeps the profile's `<!date^…>` clock live. Any other text, a tool's input among it, is shown exactly as written. */
function mrkdwnSafe(prose: string, card: boolean): string {
  const bold = card ? prose.replace(/(`[^`\n]*`)|\*\*([^*\n]+?)\*\*/g, (m, code: string | undefined, inner: string | undefined) => code ?? `*${inner}*`) : prose
  const live = card ? /(<@[A-Z0-9]+>|<!date\^\d+\^\{\w+\}\|[^<>|]*>)/ : /(<@[A-Z0-9]+>)/
  return bold.split(/(`[^`\n]*`)/).map((part, i) => i % 2 ? escapeAll(part) : part.split(live).map((x, j) => j % 2 ? x : escapeAll(x)).join('')).join('')
}

/** A piece of a block's text, and whether it begins at the start of a line of the text it was cut from. */
type Piece = { text: string; lineStart: boolean }

/** Cuts text into pieces of at most `max` characters, at a line end where one is near, else inside a line (a piece after that cut is not at a line start). */
function cut(text: string, max: number, lineStart: boolean): Piece[] {
  const out: Piece[] = []
  let rest = text
  while (rest.length > max) {
    const nl = rest.lastIndexOf('\n', max)
    const at = nl > max / 2 ? nl + 1 : max
    out.push({ text: rest.slice(0, at), lineStart }); rest = rest.slice(at); lineStart = at === nl + 1
  }
  if (rest) out.push({ text: rest, lineStart })
  return out
}

/** The prose and the fenced code of `text`, each with whether it begins a line: the words after a fence on the same line, or a fence's body
 *  opened on its line, do not. Odd-numbered fence bodies drop their language tag. */
function parts(text: string): Array<Piece & { code: boolean }> {
  const out: Array<Piece & { code: boolean }> = []
  let last = 0
  for (const m of text.matchAll(/```[a-z]*(\n?)([\s\S]*?)\n?```/g)) {
    const prose = text.slice(last, m.index)
    out.push({ text: prose, lineStart: last === 0 || text[last - 1] === '\n' || prose.startsWith('\n'), code: false }, { text: m[2]!, lineStart: m[1] === '\n', code: true })
    last = m.index! + m[0].length
  }
  const tail = text.slice(last)
  out.push({ text: tail, lineStart: last === 0 || text[last - 1] === '\n' || tail.startsWith('\n'), code: false })
  return out
}

/** The blocks of `text`. A block that begins inside a line of it (after a fence on that line, a fence body opened on its line, a hard split)
 *  has its first line cut of hydra's marks, so no block the operator sees begins with one unless hydra's text did. Only a decision `card` is cut:
 *  any other text, such as a permission's details, is shown as it is, so the operator approves what they see. */
export function slackButtonBlocks(text: string, buttons?: ButtonDef[], card = false): Array<Record<string, unknown>> {
  const blocks: Array<Record<string, unknown>> = []
  for (const part of parts(text)) {
    if (part.code) {
      for (const piece of cut(part.text, SLACK_SECTION_MAX, part.lineStart)) {
        const text = piece.lineStart || !card ? piece.text : cutFirstLine(piece.text)
        if (text) blocks.push({ type: 'rich_text', elements: [{ type: 'rich_text_preformatted', elements: [{ type: 'text', text }] }] })   // as for a section: a piece of only hydra's marks is nothing
      }
    } else if (part.text.trim()) {
      for (const piece of cut(mrkdwnSafe(part.text.replace(/^\n+|\n+$/g, ''), card), SLACK_SECTION_MAX, part.lineStart)) {
        const text = piece.lineStart || !card ? piece.text : cutFirstLine(piece.text)
        if (text) blocks.push({ type: 'section', text: { type: 'mrkdwn', text } })   // a piece of only hydra's marks is nothing: Slack refuses an empty section
      }
    }
  }
  if (buttons?.length) blocks.push({
    type: 'actions',
    elements: buttons.map(b => ({
      type: 'button',
      text: { type: 'plain_text', text: `${b.emoji ? b.emoji + ' ' : ''}${b.label}` },
      action_id: b.id,
      style: b.style === 'success' ? 'primary' : b.style === 'danger' ? 'danger' : undefined,
    })),
  })
  return blocks
}

/** A button message's payload: its blocks, and its fallback text (notifications) escaped whole. */
export function slackButtonMessage(text: string, buttons?: ButtonDef[], card = false): { text: string; blocks: Array<Record<string, unknown>> } {
  return { text: escapeAll(text), blocks: slackButtonBlocks(text, buttons, card) }
}
