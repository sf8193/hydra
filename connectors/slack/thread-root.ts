// Resolves a Slack message ts to its thread's parent ts via conversations.replies, so binding a reply's link
// binds the parent thread (Intake.classify matches inbound messages on the parent thread_ts, never a reply's ts).
//
// Slack's conversations.replies docs state that `ts` accepts either a thread's parent message or a message in the
// thread, and returns a single message when there are no replies; the docs do not specify which message comes first
// for a reply's ts, so `parentTsOf` handles both shapes seen in Slack and already handled by post-once.ts
// (`findInThread`) and listener.ts (`author`): `{ ts: reply, thread_ts: parent }` and `{ ts: parent, thread_ts: parent }`.
// For an unthreaded message (no `thread_ts`), `first.ts` is returned; on an empty page, callers keep the given ts.
import { isRouter, type HydraConfig } from '../../config/types.js'
import { appOfEntry, conversationId, THREAD_TS, TOP_LEVEL, type ConversationRef } from '../../shared/slack-conversation.js'
import { isRestricted } from '../../shared/policy-record.js'
import { isSessionThread } from '../../routing/route.js'
import { occupied } from '../../sessions/occupancy.js'
import { registry, type SessionInfo } from '../../sessions/registry.js'
import { occupancy } from '../../sessions/session-reachability.js'
import { specialistOf } from '../../sessions/specialists.js'
import type { RawMessage, SlackApi } from './catchup.js'
import type { ConversationConfig } from './conversation-types.js'
import { appName } from './app.js'
import { AS_OPERATOR, cantRead, channelInSlack, NOT_A_MEMBER, operatorReaders, placeName } from './places.js'

/** What one Slack read of a thread tells a binder: which token read it and the thread's parent ts. */
export type ThreadRead = { via: 'bot' | 'user'; root: string }

/** Appended to an unchecked bind's result when Slack could not be asked to resolve a reply ts. */
export const UNCHECKED_REPLY_NOTE = "a reply's ts wasn't resolved and will hear nothing"

const errText = (err: unknown): string => err instanceof Error ? err.message : String(err)

const normalizeTs = (ts: string): string => ts.replace(/\.(\d+)$/, (_, f: string) => `.${f.padEnd(6, '0')}`)

/** Extracts the parent thread ts from a conversations.replies messages array, or undefined when none is usable. */
export function parentTsOf(messages: readonly Pick<RawMessage, 'ts' | 'thread_ts'>[]): string | undefined {
  const first = messages[0]
  const raw = first?.thread_ts || first?.ts
  if (!raw || !THREAD_TS.test(raw)) return undefined
  return normalizeTs(raw)
}

/** Leading sentence when a bind resolved a reply's ts to its parent thread; empty when the ts was already the parent. */
export function replyBoundNote(fromReply: string | undefined, bound: ConversationRef): string {
  return fromReply ? `${fromReply} is a reply; bound its parent thread ${conversationId(bound)}. ` : ''
}

/**
 * Reads one message via conversations.replies (bounded by `timeoutMs`) to learn both who can read the thread
 * (`bot` or `user`) and its parent ts. Returns null when disconnected or past the deadline; throws when Slack
 * refuses or returns no message.
 */
export async function readThreadFromApi(
  api: SlackApi | null | undefined,
  channel: string,
  threadTs: string,
  timeoutMs: number,
): Promise<ThreadRead | null> {
  if (!api) return null
  // A tool call must not wait out the SDK's retries: past the deadline the bind is made unchecked, as when disconnected.
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), timeoutMs) })
  const req = api.replies({ channel, ts: threadTs, oldest: threadTs, inclusive: true, limit: 1 })
  // If the deadline wins the race, a late rejection from `req` must not become an unhandled rejection.
  req.catch(() => {})
  try {
    const r = await Promise.race([req, late])
    if (!r) return null
    // Empty page (or missing ts): keep the given ts, matching main's behaviour instead of adding a refusal.
    return { via: r.via ?? 'bot', root: parentTsOf(r.messages) ?? threadTs }
  } finally { clearTimeout(timer) }
}

/**
 * Strict read for `bind_conversation` (self-bind): asks Slack who can read the thread and its parent ts, falling back
 * to an app that reads as the operator when no app was named and the default bot isn't in the channel (session threads
 * only). Throws a formatted refusal when neither bot nor operator can read it.
 */
export async function resolveThreadRead(
  named: ConversationRef,
  me: string,
  v: Pick<ConversationConfig, 'hydra' | 'directory' | 'app'>,
  read: (channel: string, ts: string, app: string) => Promise<ThreadRead | null>,
  configOf: (app: string) => ConversationConfig | null,
): Promise<{ c: ConversationRef; app: string; via: 'bot' | 'user' | null; fromReply?: string }> {
  let c = named
  let app = appOfEntry(c)
  const got = await read(c.channel, c.threadTs, app).catch(async (err: unknown) => {
    // An id naming no app is the default's; a thread its bot isn't in may be read through an app that reads as the operator (not by a specialist, which answers as the bot).
    const why = errText(err)
    const readers = !named.app && NOT_A_MEMBER.test(why) && isSessionThread(me) ? operatorReaders(v.hydra.slackApps, app) : []
    let asOperator = why.includes(AS_OPERATOR) ? why : undefined
    for (const r of readers) {
      const hit = await read(c.channel, c.threadTs, r).catch((e: unknown) => {
        if (errText(e).includes(AS_OPERATOR)) asOperator ??= errText(e)
        return null
      })
      if (hit) { c = { ...c, app: r }; app = r; return hit }
    }
    throw new Error(`not bound: ${conversationId(c)}: ${cantRead(v.hydra.slackApps, app, channelInSlack(configOf(app), c.channel), asOperator ?? why, { handle: configOf(app)?.botHandle, ...(isSessionThread(me) && { thread: c }), ...(!readers.length && { readers: operatorReaders(v.hydra.slackApps, app) }) })}`)
  })
  if (!got) return { c, app, via: null }
  if (got.root !== c.threadTs) return { c: { ...c, threadTs: got.root }, app, via: got.via, fromReply: c.threadTs }
  return { c, app, via: got.via }
}

/** Formats the user-facing result string for `bind_conversation` (self-bind), including app-switch and reply-resolution notes. */
export function formatBindResult(
  me: string,
  initialApp: string,
  resolved: { c: ConversationRef; app: string; via: 'bot' | 'user' | null; fromReply?: string },
  v: Pick<ConversationConfig, 'hydra' | 'directory' | 'app'>,
  configOf: (app: string) => ConversationConfig | null,
): string {
  const { c, app, via, fromReply } = resolved
  const place = placeName(configOf(app) ?? v, c.channel)
  const how = via === 'bot' ? `live: the bot is in ${place}`
    : via === 'user' ? `live, read as the operator: the bot isn't in ${place}`
    : isSessionThread(me) ? `not checked: Slack isn't connected; if the thread can't be read, the next deep catch-up lets it go and says so here; ${UNCHECKED_REPLY_NOTE}`
    : `not checked: Slack isn't connected; ${UNCHECKED_REPLY_NOTE}`
  const appNote = app === initialApp ? '' : `Bound through ${appName(v.hydra.slackApps, app)}${via === 'user' ? ', read as the operator' : ''}, since ${appName(v.hydra.slackApps, initialApp)} isn't in ${channelInSlack(configOf(initialApp), c.channel)}. `
  const replyNote = replyBoundNote(fromReply, c)
  if (isSessionThread(me)) return `${appNote}${replyNote}${conversationId(c)} is bound to this session (${how}): each new message in it is delivered here until it has been idle a week, saying whether ${appName(v.hydra.slackApps, app)} was tagged and by whom. Answer in it with reply (chat_id ${conversationId(c)}) when the operator or an approved person (declared in [people]) tags ${appName(v.hydra.slackApps, app)} and asks you something; otherwise listen${via === 'user' ? `. While the bot isn't in ${place}, a reply goes to the operator's DM with a link to the thread` : ''}`
  return `${replyNote}${conversationId(c)} is bound to ${me} (${how})`
}

/** Validates a `target` session name for `bind_conversation` (live, occupied, not guest/restricted/write-confined/router). */
export function validBindTarget(h: HydraConfig, caller: Partial<Pick<SessionInfo, 'threadId'>> | undefined, name: string): SessionInfo {
  const session = [...registry.values()].filter(s => s.deadAt === undefined && (s.threadId === name || s.tmuxName === name)).sort((a, b) => Number(a.sessionType === 'thread_guest') - Number(b.sessionType === 'thread_guest'))[0]
  if (!session?.threadId || !occupied(occupancy(session))) throw new Error(`no live session "${name}": name one from list_sessions, or spawn one for this thread`)
  const fills = specialistOf(session, h)
  if (session.sessionType === 'thread_guest' || isRestricted(session) || (fills !== undefined && (h.specialists[fills]?.restricted || h.specialists[fills]?.canOnlyWriteTo))) throw new Error(`${session.tmuxName} is a restricted, write-confined or guest session: name another session, or spawn one`)
  if (session.threadId === caller?.threadId || (fills !== undefined && isRouter(h, fills))) throw new Error(`${session.tmuxName} is the router: a conversation bound to it comes back to it. Name another session, or spawn one`)
  return session
}

/** Result of a non-throwing parent lookup (`bind_conversation` with target, and `hydra conversations bind`). */
export type SoftResolve = { c: ConversationRef; via?: 'bot' | 'user'; fromReply?: string; uncheckedWhy?: string }

/**
 * Best-effort parent lookup for `hydra conversations bind` and `bind_conversation` with target: resolves a reply ts
 * to its parent whenever Slack can be asked (even if a stale row is already stored at `c`), and never calls Slack for
 * `TOP_LEVEL` (a DM). When Slack is disconnected or refuses, keeps `c` as given and records `uncheckedWhy` when no
 * entry already exists at `c`.
 */
export async function resolveThreadSoft(
  c: ConversationRef,
  app: string,
  hasEntry: boolean,
  read: (channel: string, ts: string, app: string) => Promise<ThreadRead | null>,
): Promise<SoftResolve> {
  if (c.threadTs === TOP_LEVEL) return { c }
  try {
    const got = await read(c.channel, c.threadTs, app)
    if (!got) return { c, ...(!hasEntry && { uncheckedWhy: "Slack isn't connected" }) }
    if (got.root !== c.threadTs) return { c: { ...c, threadTs: got.root }, via: got.via, fromReply: c.threadTs }
    return { c, via: got.via }
  } catch (err) {
    return { c, ...(!hasEntry && { uncheckedWhy: errText(err).split('\n')[0]! }) }
  }
}
