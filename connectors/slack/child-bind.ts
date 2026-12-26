// Authority and target checks for managing a child session's Slack thread binding (`isAboveThreadByParent`).
// Split from runtime.ts so deciding (who may release/move, which destination is valid, what notices say)
// stays separate from acting (mutating ConversationTable and sending alerts).
import { DEFAULT_SLACK_APP, isRouter, routerOf, type HydraConfig } from '../../config/types.js'
import { currentId, isSessionThread, MAIN } from '../../routing/route.js'
import { canCrossThread, isAboveThreadByParent } from '../../sessions/lineage.js'
import { occupied } from '../../sessions/occupancy.js'
import { registry, threadRegistry, type SessionInfo } from '../../sessions/registry.js'
import { occupancy } from '../../sessions/session-reachability.js'
import { isRestrictedSession, isWriteConfinedSession } from '../../sessions/tool-surface.js'
import { boundAs, specialistOf } from '../../sessions/specialists.js'
import { BIND_WHY_MAX } from '../../shared/events.js'
import { isRestricted } from '../../shared/policy-record.js'
import { appOfEntry, conversationId, parseConversation, TOP_LEVEL, type ConversationRef } from '../../shared/slack-conversation.js'
import { oneLine } from '../../shared/untrusted-text.js'
import { checkBind, type BindPlan } from './bind-check.js'
import type { BoundBy } from './conversation-types.js'
import { isDm } from './places.js'
import { resolveThreadSoft, type SoftResolve, type ThreadRead } from './thread-root.js'
import { heldBySession, type ConversationTable } from './watch.js'

/** A caller value that carries a full SessionInfo record (live registry entry, not a bare threadId stub). */
export type BindCaller = Partial<Pick<SessionInfo, 'sessionId' | 'threadId' | 'tmuxName' | 'conversation' | 'sessionType'>> | undefined

/** Resolves a caller to its full SessionInfo record when it has a sessionId. */
export function fullSession(caller: BindCaller): SessionInfo | undefined {
  if (!caller || typeof caller.sessionId !== 'string' || !caller.sessionId) return undefined
  return registry.get(caller.sessionId) ?? (caller.threadId && caller.sessionType ? caller as SessionInfo : undefined)
}

/**
 * Whether `caller` is above `holder` (a Slack conversation bound to a child session's thread):
 * only bindings held by a session's thread (`isSessionThread(holder)`) qualify; specialist and `main` bindings
 * stay the operator's to move. Uses `isAboveThreadByParent` (`parentsOf()` walk; `repointChildren` moves live and
 * ended children on handoff and recovery, so an unrelated session spawned into an ended parent's thread never matches).
 */
export function isAboveHolder(caller: BindCaller, holder: string | undefined): boolean {
  if (!holder || !isSessionThread(holder)) return false
  const info = fullSession(caller)
  if (!info || holder === info.threadId) return false
  return isAboveThreadByParent(info, holder)
}

/** Human-readable name for the session in `threadId` (live occupant, else latest ended history entry, else threadId). */
export function holderLabel(threadId: string): string {
  const liveId = registry.getByThread(threadId)
  const liveName = liveId ? registry.get(liveId)?.tmuxName : undefined
  if (liveName) return liveName
  const liveByScan = [...registry.values()].find(s => s.threadId === threadId && s.deadAt === undefined && s.sessionType !== 'thread_guest')?.tmuxName
  if (liveByScan) return liveByScan
  return threadRegistry.get(threadId)?.sessionHistory.at(-1)?.tmuxName ?? threadId
}

/**
 * When `c` named no app (`default`), returns full conversation ids (`slack:<app>:<channel>:<ts>`) held by another
 * app for a child session `caller` is above. Never reveals bindings `caller` is not above.
 */
export function otherAppChildIds(caller: BindCaller, c: ConversationRef, table: ConversationTable): string[] {
  if (c.app !== undefined || isDm(c.channel) || c.threadTs === TOP_LEVEL) return []
  return table.list()
    .filter(e => e.channel === c.channel && e.threadTs === c.threadTs && appOfEntry(e) !== DEFAULT_SLACK_APP && isAboveHolder(caller, e.specialist))
    .map(conversationId)
}

/**
 * Resolves and validates a `target` session for `bind_conversation`:
 * must be live and occupied, never a guest, restricted, write-confined (by record, bridge, or specialist config),
 * or router session. When `allowSelf` is false (router/main hand-off), refuses `caller.threadId`.
 * When `requireAbove` is true (parent moving a child's binding), requires `session.threadId === caller.threadId`
 * or `isAboveThreadByParent(caller, session.threadId)`.
 */
export function resolveTargetSession(
  h: HydraConfig,
  caller: SessionInfo | undefined,
  target: unknown,
  opts: { allowSelf: boolean; requireAbove: boolean },
): SessionInfo {
  if (typeof target !== 'string' || !target.trim()) throw new Error('target must name a session: its name (list_sessions) or thread:<thread id>')
  const name = target.trim().replace(/^thread:/, '')
  const session = [...registry.values()]
    .filter(s => s.deadAt === undefined && (s.threadId === name || s.tmuxName === name))
    .sort((a, b) => Number(a.sessionType === 'thread_guest') - Number(b.sessionType === 'thread_guest'))[0]
  if (!session?.threadId || !occupied(occupancy(session))) throw new Error(`no live session "${name}": name one from list_sessions, or spawn one for this thread`)
  const fills = specialistOf(session, h)
  // A session whose reach is cut down, or that sits in another's thread, is no place to send a stranger's thread: `reachable_by` is not asked of a session's own thread.
  if (session.sessionType === 'thread_guest' || isRestricted(session) || isRestrictedSession(session.sessionId) || isWriteConfinedSession(session.sessionId) || (fills !== undefined && (h.specialists[fills]?.restricted || h.specialists[fills]?.canOnlyWriteTo))) {
    throw new Error(`${session.tmuxName} is a restricted, write-confined or guest session: name another session, or spawn one`)
  }
  if ((!opts.allowSelf && session.threadId === caller?.threadId) || (fills !== undefined && isRouter(h, fills))) {
    throw new Error(`${session.tmuxName} is the router: a conversation bound to it comes back to it. Name another session, or spawn one`)
  }
  if (opts.requireAbove) {
    if (!caller || (session.threadId !== caller.threadId && !isAboveThreadByParent(caller, session.threadId))) {
      throw new Error(`${caller?.tmuxName ?? 'this session'} is not above ${session.tmuxName}: a session may move a child's Slack thread only to itself or to another session it is also above`)
    }
  }
  return session
}

const endPunct = (s: string): string => /[.!?]$/.test(s) ? '' : '.'
const convRefText = (convId: string, link?: string): string => link ? `[${convId}](${link})` : convId

/** Notice sent to a child session's own thread when a session above it releases its Slack binding (never posted in Slack). */
export function childReleaseNotice(callerName: string, convId: string, dropped: number, why: string | undefined, sending = 0, link?: string): string {
  const parts: string[] = []
  if (dropped) parts.push(`${dropped} owed message${dropped === 1 ? '' : 's'} dropped`)
  if (sending) parts.push(`${sending} already being sent`)
  const owedPart = parts.length ? ` (${parts.join('; ')})` : ''
  const reason = why?.trim() ? oneLine(why.trim(), BIND_WHY_MAX) : ''
  const tail = reason ? `: ${reason}${endPunct(reason)}` : '.'
  return `ℹ️ ${callerName} released ${convRefText(convId, link)}${owedPart}${tail} This session no longer hears it.`
}

/** Notice sent to a child session's own thread when a session above it takes or moves its Slack binding (never posted in Slack). */
export function childMoveNotice(callerName: string, convId: string, destName: string, toSelf: boolean, why: string, link?: string): string {
  const reason = oneLine(why.trim(), BIND_WHY_MAX)
  const ref = convRefText(convId, link)
  const action = toSelf ? `${callerName} took ${ref}` : `${callerName} moved ${ref} to ${destName}`
  return `ℹ️ ${action}: ${reason}${endPunct(reason)} This session no longer hears it.`
}

/** What child-binding actions need from runtime.ts (injected to keep a clean one-way import edge). */
export type ChildBindOps = {
  hydra: () => HydraConfig
  table: () => ConversationTable
  toolBindMax: number
  routerBindMax: number
  readThread: (channel: string, threadTs: string, app?: string) => Promise<ThreadRead | null>
  finishOperatorBind: (plan: BindPlan, resolved: SoftResolve, why: string | undefined, by: string, hand: BoundBy, onBound?: () => void) => Promise<string>
  alert: (text: string, to: string, app: string) => void
  deliverOwedIn: (threadId: string) => void
  conversationLink: (id: string) => string | undefined
}

/** If `conversation` is an open channel thread held by a child session `caller` is above, returns it; otherwise undefined. */
export function matchChildHolder(caller: BindCaller, conversation: unknown, table: ConversationTable): { c: ConversationRef; holder: string } | undefined {
  let c: ConversationRef
  try { c = parseConversation(conversation) } catch { return undefined }
  if (isDm(c.channel) || c.threadTs === TOP_LEVEL) return undefined
  const holder = table.get(c.channel, c.threadTs, appOfEntry(c))?.specialist
  return isAboveHolder(caller, holder) ? { c, holder: holder! } : undefined
}

/**
 * Moves a Slack thread held by a child session (`prevHolder`) to `target` (the caller itself, or another live
 * non-specialist session the caller is also above), carrying owed messages over and telling the losing session
 * immediately after the state change (before waiting on the destination's notice post).
 */
export async function moveChildBinding(
  ops: ChildBindOps,
  caller: SessionInfo,
  resolved: SoftResolve,
  prevHolder: string,
  target: unknown,
  why: unknown,
): Promise<string> {
  const h = ops.hydra(), c = resolved.c, app = appOfEntry(c), id = conversationId(c), me = boundAs(caller, h) ?? caller.threadId
  if (typeof why !== 'string' || !why.trim()) throw new Error("why is required: one line saying why, sent to the session's thread (never posted in Slack)")
  const dest = resolveTargetSession(h, caller, target, { allowSelf: true, requireAbove: true })
  const destSpecialist = specialistOf(dest, h)
  if (destSpecialist !== undefined) {
    throw new Error(`${dest.tmuxName} is the ${destSpecialist} specialist session: a child's thread cannot be moved onto a specialist session's raw thread (move it to a non-specialist session you are above, unbind it, or let the specialist bind a place it answers directly)`)
  }
  if (dest.threadId === prevHolder) return `${id} is already bound to ${dest.tmuxName}`
  const w = ops.table()
  const destHeld = w.list().filter(e => heldBySession(e) && e.specialist && currentId(h, e.specialist) === dest.threadId).length
  if (destHeld >= ops.toolBindMax) throw new Error(`${dest.tmuxName} already holds ${ops.toolBindMax} conversations it opened itself; unbind one first`)
  const owedTotal = w.get(c.channel, c.threadTs, app)?.owed?.length ?? 0
  const sending = w.sendingCount(c.channel, c.threadTs, app)
  const carried = Math.max(0, owedTotal - sending)
  const plan = checkBind(h, id, `thread:${dest.threadId}`, why, (channel, ts) => w.isHosted(channel, ts))
  // Notify the losing session and wake owed messages as soon as the table updates, before awaiting destination's notice post.
  const out = await ops.finishOperatorBind(plan, resolved, why, me, 'tool', () => {
    ops.alert(childMoveNotice(caller.tmuxName || me, id, dest.tmuxName, dest.threadId === caller.threadId, why, ops.conversationLink(id)), prevHolder, app)
    if (carried) ops.deliverOwedIn(dest.threadId)
  })
  const carriedPart = carried ? `; ${carried} owed message${carried === 1 ? '' : 's'} carried to ${dest.tmuxName}` : ''
  const sendingPart = sending ? `; ${sending} message${sending === 1 ? '' : 's'} already being sent to ${holderLabel(prevHolder)} (carried to ${dest.tmuxName} if that send fails)` : ''
  return `${out}${carriedPart}${sendingPart}`
}

/** Shared suffix for unbind results: dropped queued/owed count and in-progress sending count. */
export function unbindOwedNote(dropped: number, sending: number, alerted = false): string {
  const droppedPart = dropped ? `; ${dropped} message${dropped === 1 ? '' : 's'} it still owed were dropped${alerted ? ' (and alerted)' : ''}` : ''
  const sendingPart = sending ? `; ${sending} message${sending === 1 ? '' : 's'} already being sent (lost if that send fails)` : ''
  return `${droppedPart}${sendingPart}`
}

/** Releases a Slack thread held by a child session, dropping any owed messages (counting messages already being sent separately) and telling the child in its own thread. */
export function releaseChildBinding(
  ops: Pick<ChildBindOps, 'table' | 'alert' | 'conversationLink'>,
  caller: SessionInfo,
  me: string,
  c: ConversationRef,
  holder: string,
  owed: number,
  why: unknown,
  fromReply?: string,
): string {
  const app = appOfEntry(c), id = conversationId(c)
  const reason = typeof why === 'string' && why.trim() ? why.trim() : undefined
  const sending = ops.table().sendingCount(c.channel, c.threadTs, app)
  const dropped = Math.max(0, owed - sending)
  ops.table().unwatch(c.channel, c.threadTs, app, true, { by: me })
  ops.alert(childReleaseNotice(caller.tmuxName || me, id, dropped, reason, sending, ops.conversationLink(id)), holder, app)
  const prefix = fromReply ? `${fromReply} is a reply; ` : ''
  return `${prefix}${id} is unbound (released from ${holderLabel(holder)})${unbindOwedNote(dropped, sending)}`
}

/**
 * `bind_conversation` with a `target` (or `why` on a child's thread):
 * - A session above a child thread's holder moves that child's thread (resolving a reply ts to its parent first)
 *   to itself or another live non-specialist session it is also above.
 * - Main and the router hand a conversation delivered to them on to another session (resolving reply ts via Slack).
 */
export async function bindToTargetSession(
  ops: ChildBindOps,
  caller: BindCaller,
  conversation: unknown,
  target: unknown,
  why: unknown,
  isMain: boolean,
): Promise<string> {
  const w0 = ops.table()
  const callerInfo = fullSession(caller)
  const child = isMain ? undefined : matchChildHolder(caller, conversation, w0)
  if (child && callerInfo) return moveChildBinding(ops, callerInfo, { c: child.c }, child.holder, target === undefined ? callerInfo.threadId : target, why)
  let parsedHint: ConversationRef | undefined
  try { parsedHint = parseConversation(conversation) } catch { parsedHint = undefined }
  if (!isMain && parsedHint) {
    const others = otherAppChildIds(caller, parsedHint, w0)
    if (others.length) throw new Error(`${conversationId(parsedHint)} is not bound through default, but a child session holds ${others.join(', ')}: pass the full id to move it`)
  }
  const h0 = ops.hydra(), me0 = isMain ? MAIN : boundAs(caller, h0)
  const isMainOrRouter = !!me0 && (me0 === MAIN || isRouter(h0, me0))
  // A non-router session (or router calling without `target`) may have passed a reply's ts of a child's thread:
  // resolve the reply to its parent before matching the holder when this caller has any child holding a thread in that channel.
  let uncheckedWhy: string | undefined
  if (!isMain && (!isMainOrRouter || target === undefined) && parsedHint && !isDm(parsedHint.channel) && parsedHint.threadTs !== TOP_LEVEL && callerInfo && canCrossThread(callerInfo)) {
    const app0 = appOfEntry(parsedHint)
    if (w0.list().some(e => e.channel === parsedHint!.channel && isAboveHolder(caller, e.specialist))) {
      const resolved = await resolveThreadSoft(parsedHint, app0, !!w0.get(parsedHint.channel, parsedHint.threadTs, app0), ops.readThread)
      uncheckedWhy = resolved.uncheckedWhy
      const w1 = ops.table()
      const holder = w1.get(resolved.c.channel, resolved.c.threadTs, app0)?.specialist
      if (isAboveHolder(caller, holder)) {
        return moveChildBinding(ops, callerInfo, resolved, holder!, target === undefined ? callerInfo.threadId : target, why)
      }
      const others = otherAppChildIds(caller, resolved.c, w1)
      if (others.length) throw new Error(`${conversationId(resolved.c)} is not bound through default, but a child session holds ${others.join(', ')}: pass the full id to move it`)
    }
  }
  if (!isMainOrRouter) {
    const unchecked = uncheckedWhy ? ` (not checked: ${uncheckedWhy}; a reply's ts could not be resolved to its parent thread)` : ''
    throw new Error(`only main and the router (the specialist an app's \`router\` in hydra.toml names) may bind a conversation to another session; a session above the holder's thread may move a child session's thread; bind_conversation without a target binds it to you${unchecked}`)
  }
  if (typeof target !== 'string' || !target.trim()) throw new Error('target must name a session: its name (list_sessions) or thread:<thread id>')
  if (typeof why !== 'string' || !why.trim()) throw new Error("why is required: one line saying why this session, sent to the bound session's own thread (never posted in Slack)")
  const targetCaller = callerInfo ?? (caller as SessionInfo | undefined)
  resolveTargetSession(h0, targetCaller, target, { allowSelf: false, requireAbove: false })
  const parsed = parseConversation(conversation), app = appOfEntry(parsed)
  if (isDm(parsed.channel) || parsed.threadTs === TOP_LEVEL) throw new Error(`${conversationId(parsed)} is not a thread in a channel: only a thread can be handed on`)
  if (me0 !== MAIN && routerOf(h0, app) !== me0) throw new Error(`${conversationId(parsed)} is through ${app}, whose router is not ${me0}: a router hands on only conversations of the app that names it`)
  const resolved = await resolveThreadSoft(parsed, app, !!w0.get(parsed.channel, parsed.threadTs, app), ops.readThread)
  const h = ops.hydra(), me = isMain ? MAIN : boundAs(caller, h)
  if (!me || (me !== MAIN && !isRouter(h, me))) throw new Error("only main and the router (the specialist an app's `router` in hydra.toml names) may bind a conversation to another session; a session above the holder's thread may move a child session's thread; bind_conversation without a target binds it to you")
  const c = resolved.c, w = ops.table()
  const boundTo = w.get(c.channel, c.threadTs, app)?.specialist
  if (!isMain && callerInfo && isAboveHolder(caller, boundTo)) {
    return moveChildBinding(ops, callerInfo, resolved, boundTo!, target, why)
  }
  const session = resolveTargetSession(h, fullSession(caller) ?? targetCaller, target, { allowSelf: false, requireAbove: false })
  if (!boundTo || currentId(h, boundTo) !== me) {
    const unchecked = !boundTo && resolved.uncheckedWhy ? ` (not checked: ${resolved.uncheckedWhy}; a reply's ts could not be resolved to its parent thread)` : ''
    throw new Error(`${conversationId(c)} is ${boundTo ? `bound to ${boundTo}` : 'not an open conversation'}, not to ${me}: ${me} hands on only a conversation delivered to it${unchecked}`)
  }
  const plan = checkBind(h, conversationId(c), `thread:${session.threadId}`, why, (channel, ts) => w.isHosted(channel, ts))
  if (me === MAIN) return ops.finishOperatorBind(plan, resolved, why, me, 'cli')
  const handed = w.list().filter(e => e.boundBy === 'router' && appOfEntry(e) === app && conversationId(e) !== conversationId(c)).length
  if (handed >= ops.routerBindMax) throw new Error(`${me} already holds ${ops.routerBindMax} conversations it handed on; none is its to unbind now, so wait for a session to let one go, or ask the operator to unbind one (hydra conversations unbind)`)
  return ops.finishOperatorBind(plan, resolved, why, me, 'router')
}
