import type { FetchedMessage } from '../gateways/gateway.js'
import { gateway } from '../infra/config.js'
import { engineProfile } from '../shared/engines/index.js'
import { fromOperator } from '../sessions/access.js'
import type { SessionInfo } from '../sessions/registry.js'
import { deletedBetween } from '../sessions/deleted-posts.js'
import { isRestrictedSession } from '../sessions/tool-surface.js'
import { clean } from '../shared/untrusted-text.js'

/** How many links of one message hydra reads: each is a read of the chat. */
const LINKS_READ = 5

/** How long a send waits for all its reads together. A slow chat gives no quote, or a quote without its context; it never holds the message. */
const READ_DEADLINE_MS = 2000

/** How many posts before the operator's message hydra reads to find what it answered, and how many characters of them it passes on. */
const CONTEXT_POSTS = 50
const CONTEXT_CHARS = 6000

/** Slack cuts an edit's time to whole seconds, so an edit marked up to a second before the operator's message may have come after it: it counts as after. */
const EDIT_MARK_STEP_MS = 1000

/** What the operator's message answered, as far as the chat shows: the text, and in words whatever of it hydra left out or could not read. */
type Context = { text?: string; missing?: string }

/**
 * The text of the posts the operator was answering, newest kept, and what of them is not in it: `gaps`, as the reader found them, and what is
 * left out here. A session can edit its own posts, so one changed after the operator wrote is left out: the operator did not answer what it says now.
 */
function contextOf(posts: FetchedMessage[], answer: FetchedMessage, gaps: readonly (string | false)[] = []): Context {
  const edited = posts.filter(p => p.editedAt && p.editedAt.getTime() + EDIT_MARK_STEP_MS > answer.createdAt.getTime())
  const read = posts.filter(p => !edited.includes(p)).map(p => ({ text: clean(p.content).trim(), files: p.attachmentCount > 0 }))
  const wordless = read.filter(p => !p.text).length
  const withFiles = read.filter(p => p.text && p.files).length
  const chars = Array.from(read.flatMap(p => p.text || []).join('\n\n'))
  const text = chars.slice(-CONTEXT_CHARS).join('')
  const missing = [
    ...gaps,
    edited.length && `${edited.length} left out: edited after the operator wrote`,
    wordless && `${wordless} left out: no text in it`,
    withFiles && `the files of ${withFiles} not read`,
    chars.length > CONTEXT_CHARS && 'earlier text cut',
  ].filter(Boolean).join('; ')
  return { ...(text && { text }), ...(missing && { missing }) }
}

/** What `answer`, the operator's message in `thread`, was answering: the message it replies to, else what was posted since the operator's message before it. */
async function readContext(answer: FetchedMessage, thread: string): Promise<Context> {
  if (answer.repliesTo) {
    const post = await gateway.fetchMessageById(thread, answer.repliesTo)
    return post ? contextOf([post], answer) : { missing: 'the message the operator replied to is deleted' }
  }
  const { messages, older } = await gateway.fetchMessagesBefore(thread, answer.id, CONTEXT_POSTS)
  const last = messages.findLastIndex(fromOperator)
  const context = contextOf(messages.slice(last + 1), answer, [
    last < 0 && older && 'earlier posts not read',
    deletedBetween(thread, messages[last]?.id, answer.id) && 'a post made before the operator wrote is deleted',
  ])
  return context.text || context.missing ? context : { missing: 'nothing was posted just before the operator wrote' }
}

/**
 * The hydra fields for the operator's words behind a link in a message one session sends another, or none. Hydra reads each linked message
 * from the sender's own thread and keeps those an operator wrote with words in them, so the words are the operator's whatever the sender says
 * they were. When several qualify, the latest is kept: the recipient judges recency. Only a recipient whose instructions explain the fields
 * gets them. A link that is not an operator's message is no quote, never an error.
 *
 * The quote carries what it answered (`operator_quote_context`), read from the chat too. Whatever of that hydra left out or could not read is
 * named in a field of its own (`operator_quote_context_missing`): said inside the context, a session's own post could say it. One of the two is always there.
 */
export async function operatorQuoteMeta(text: string, sender: SessionInfo | undefined, to: SessionInfo): Promise<Record<string, string>> {
  if (!sender || isRestrictedSession(to.sessionId) || !to.engine || !engineProfile(to.engine).distrustsMidTurnChannel) return {}
  // A link as agents write it: bare, in backticks, bold or italic, in a markdown link or Slack's <url|label>; the marks around it are not part of it.
  const urls = [...new Set(text.match(/https:\/\/[^\s<>()[\]"'`|*~]+/g)?.map(u => u.replace(/[.,;:!?_]+$/, '')))].slice(0, LINKS_READ)
  const read = Promise.all(urls.map(url => gateway.readLinkedMessage(url, sender.threadId)))
  const deadline = new Promise<undefined>(done => AbortSignal.timeout(READ_DEADLINE_MS).addEventListener('abort', () => done(undefined)))
  const found = await Promise.race([read, deadline])
  const ops = (found ?? []).flatMap(m => m && m.content.trim() && fromOperator(m) ? [m] : [])
  const m = ops.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0]
  if (!m) return {}
  const unread: Context = { missing: 'hydra could not read it from the chat' }
  const context = await Promise.race([readContext(m, sender.threadId).catch(() => unread), deadline]) ?? unread
  return {
    operator_id: m.authorId, operator_quote: m.content, operator_quote_at: m.createdAt.toISOString(),
    ...(context.text && { operator_quote_context: context.text }), ...(context.missing && { operator_quote_context_missing: context.missing }),
  }
}
