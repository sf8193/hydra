// Who has spoken in a web thread: the sessions its history names, each under every conversation it has had, and main. Also the task the
// thread was started with, which no session's log holds as a message.

import { hasOwnPlan, planCount } from '../shared/plan.js'
import { getActiveProtocolBadge } from '../sessions/anchor-state.js'
import { conversationsOf, visitorsOf } from '../infra/conversations.js'
import { DEFAULT_SESSION_CHANNEL } from '../infra/config.js'
import { bytesOf } from '../infra/usage.js'
import { occupied } from '../sessions/occupancy.js'
import { heldFor } from '../sessions/relaunch-hold.js'
import { occupancy } from '../sessions/session-reachability.js'
import { operatorIds } from '../sessions/access.js'
import { hosts } from '../infra/host/pool.js'
import { LOCAL_HOST } from '../shared/host-protocol.js'
import { resolveEngine } from '../sessions/engine-instances.js'
import { mainTmux } from '../sessions/main.js'
import { parentSessionOf, registry, threadRegistry, type SessionInfo } from '../sessions/registry.js'
import { routeThreadId } from '../sessions/thread-route.js'
import type { ChatMessage } from '../shared/chat-entry.js'
import type { BoardSession, HomeBoard } from '../shared/home-board.js'
import { effectiveGroups, resolveRootGroup } from '../shared/session-group.js'
import { appOfEntry, namesConversation, parseConversation } from '../shared/slack-conversation.js'
import { slackConfigured, type HydraConfig } from '../config/types.js'
import { currentHydraConfig } from '../infra/hydra-config.js'
import { actsFor } from '../sessions/specialists.js'
import { getConversationTable } from '../connectors/slack/runtime.js'
import { currentId } from '../routing/route.js'
import { backoffRefusal } from './recovery.js'
import { whoseThread } from './specialist-thread.js'
import type { ChatRecord } from './web-chat.js'

/** Every conversation of a session that is running (`tmuxName`) or has ended (no `tmuxName`: its name may be another's by now). */
function conversations(key: string, engine: ChatRecord['engine'], recorded: string | undefined, tmuxName?: string): string[] {
  return conversationsOf(key, recorded, tmuxName === undefined ? undefined : resolveEngine(engine).conversationNow?.({ tmuxName }))
}

const mainConversations = (): string[] => conversations('main', 'claude', undefined, mainTmux())

/**
 * Whether writing in `thread` first has to bring its session back. `ended`: nobody is home, and writing starts the session again.
 * `blocked`: a revive would be refused (running but not connected, or backing off), and writing says why. `live`: the message goes to
 * the router as any other, which covers main's chat, a thread hydra never ran a session in, and the ones it holds messages for itself
 * (a specialist's, or one being relaunched). The send route and the page's `ended` both ask here.
 */
export function chatState(thread: string): 'live' | 'ended' | 'blocked' {
  if (thread === DEFAULT_SESSION_CHANNEL || !threadRegistry.get(thread)?.sessionHistory.length || heldFor({ threadId: thread }) || whoseThread(thread)) return 'live'
  const state = occupancy(registry.get(registry.getByThread(thread) ?? ''))
  if (state === 'orphaned') return 'blocked'
  if (occupied(state)) return 'live'
  return backoffRefusal(thread) ? 'blocked' : 'ended'
}

/** The sessions still waiting for their first connection, which the board calls disconnected. */
export const startingSessions = (): string[] => [...registry.values()].filter(s => occupancy(s) === 'starting').map(s => s.sessionId)

/** The chat of each session the board can name, by session id: the running ones, and the crashed ones it still asks about. */
export const boardThreads = (): Record<string, string> => Object.fromEntries([
  ...threadRegistry.unseenCrashes().map(c => [c.last.sessionId, c.thread.threadId]),
  ...[...registry.values()].map(s => [s.sessionId, routeThreadId(s) ?? s.threadId]),
])

/** The board with what each session is on. Not on the shared one: Slack and Discord draw it again whenever it changes, and show no such line. */
export function withInFlight(board: HomeBoard): HomeBoard {
  const each = (s: BoardSession): BoardSession => {
    const info = registry.get(s.sessionId)
    const { inFlight, inFlightSeen } = info?.progress ?? {}
    // A run's mark and round, which Discord wears on the thread's name.
    const badge = info && getActiveProtocolBadge(info.threadId)
    const plan = info && hasOwnPlan(info) ? threadRegistry.get(info.threadId)?.plan : undefined
    return { ...s, ...(badge && { description: `${badge} ${s.description}` }), ...(s.progress && inFlight && { progress: { ...s.progress, inFlight, ...(inFlightSeen !== undefined && { inFlightSeen }) } }), ...(plan && { plan: { count: planCount(plan.steps), at: plan.at } }), ...(s.children && { children: s.children.map(each) }) }
  }
  return { ...board, sessions: board.sessions.map(each) }
}

/** The sessions a message in their chat reaches: a guest, or a session with no thread of its own, writes into another's. */
export const ownThreads = (): string[] => [
  ...crashedSessions(),
  ...ownRunning().map(s => s.sessionId),
]

const ownRunning = () => [...registry.values()].filter(s => registry.getByThread(s.threadId) === s.sessionId && routeThreadId(s) === s.threadId)

/** Who can be told something or asked by name: main, and the running sessions whose chat is their own. */
export const runningChats = () => [{ name: 'main', thread: DEFAULT_SESSION_CHANNEL }, ...ownRunning().map(s => ({ name: s.tmuxName, thread: s.threadId }))]

/** The folders of the sessions of a chat that are on this computer: the worktrees they made, and where they were launched. */
export function foldersOf(thread: string): { worktrees: string[]; launches: string[] } {
  const mine = [...registry.values()].filter(s => (routeThreadId(s) ?? s.threadId) === thread && hosts.nameOf(s) === LOCAL_HOST)
  return {
    worktrees: mine.flatMap(s => [...(s.worktree ? [s.worktree.path] : []), ...(s.adoptedWorktrees ?? []).map(w => w.path)]),
    launches: mine.flatMap(s => s.launchCwd ?? s.sessionMetadata?.cwd ?? []),
  }
}

/** The crashed sessions Home still asks about, the only ones with no row that can be restarted. */
export const crashedSessions = (): string[] => threadRegistry.unseenCrashes().map(c => c.last.sessionId)

/** Notes what each running session's conversation is now. Run on a timer, so a /clear between two reads of a chat is not missed. */
export function noteConversations(): void {
  mainConversations()
  for (const s of registry.values()) conversations(s.sessionId, s.engine, s.claudeSessionId, s.tmuxName)
}

/** Main and every session hydra runs, each with the chat it talks in. */
const running = () => [
  { key: 'main', engine: 'claude' as const, tmuxName: mainTmux(), thread: DEFAULT_SESSION_CHANNEL, claudeSessionId: undefined, codexThreadId: undefined, codexHomeName: undefined },
  ...[...registry.values()].map(s => ({ key: s.sessionId, engine: s.engine, tmuxName: s.tmuxName, thread: routeThreadId(s) ?? s.threadId, claudeSessionId: s.claudeSessionId, codexThreadId: s.codexThreadId, codexHomeName: s.codexHomeName })),
]

export interface LogTarget { key: string; thread: string; path: string }

/** The log of each running session that has one on this computer, with the chat it talks in. */
export const logTargets = (): LogTarget[] => running().flatMap(({ key, engine, thread, ...record }) => {
  const path = resolveEngine(engine).logPath?.({ sessionId: key, ...record })
  return path ? [{ key, thread, path }] : []
})

/**
 * The chats whose session's log has grown since the last call with this `seen`, so a page reads again and shows the step it is on. Every
 * growth is told: holding one back shows a step late. The first sight of a session only notes the size.
 */
export function grownLogs(seen: Map<string, number>, targets = logTargets()): string[] {
  return targets.flatMap(({ key, thread, path }) => {
    const bytes = bytesOf(path)
    const before = seen.get(key)
    if (bytes === undefined) return []
    seen.set(key, bytes)
    return before === undefined || before === bytes ? [] : [thread]
  })
}

/**
 * The chats whose session has ended a turn since the last call with this `seen`. The first sight of a session only notes where it is, a first turn
 * still under way too, so that turn's end is told. A turn's
 * last words are in its log and in no send, so a page has to read again to have them.
 */
export function endedTurns(seen: Map<string, number>): string[] {
  return running().flatMap(({ key, engine, tmuxName, thread }) => {
    const at = resolveEngine(engine).turnEndedAt({ tmuxName, sessionId: key })
    const before = seen.get(key)
    if (at === undefined) {
      if (before === undefined) seen.set(key, 0)
      return []
    }
    seen.set(key, at)
    return before === undefined || before === at ? [] : [thread]
  })
}

/** One record per conversation: only the last carries how the session ended. */
function expand(record: ChatRecord, ids: string[]): ChatRecord[] {
  const id = resolveEngine(record.engine).conversationField ?? 'claudeSessionId'
  return ids.length ? ids.map((conversation, i) => ({ ...record, [id]: conversation, ...(i < ids.length - 1 && { endedAt: undefined, past: true as const }) })) : [record]
}

/**
 * The sessions that may have spoken in a thread: its own, oldest first, then the visitors: main, which gets a message no session is
 * there for and answers it there, and any session that replied in it. Main's own chat is main and its visitors.
 */
export function sessionsOf(thread: string): ChatRecord[] {
  const main = expand({ sessionId: 'main', tmuxName: 'main', engine: 'claude', startedAt: 0, main: true }, mainConversations())
  const others = visitorsOf(thread).flatMap(v => expand(
    { sessionId: v.sessionId, tmuxName: v.tmuxName, engine: v.engine, startedAt: 0, visitor: true, codexHomeName: v.codexHomeName },
    conversations(v.sessionId, v.engine, undefined, registry.get(v.sessionId)?.tmuxName)))
  if (thread === DEFAULT_SESSION_CHANNEL) return [...main, ...others]
  const own = (threadRegistry.get(thread)?.sessionHistory ?? []).flatMap(h =>
    expand(h, conversations(h.sessionId, h.engine, h.claudeSessionId ?? h.codexThreadId, h.endedAt == null ? registry.get(h.sessionId)?.tmuxName : undefined)))
  return [...own, ...main.map(r => ({ ...r, visitor: true as const })), ...others]
}

/** The id of that message, by which its files are kept too. */
export const taskId = (sessionId: string): string => `task-${sessionId}`

/** What the thread's first session was asked to do, as a message from whoever asked. A specialist's kickoff is nobody's words. */
export function taskOf(thread: string): ChatMessage | undefined {
  const meta = threadRegistry.get(thread)
  const first = meta?.sessionHistory[0]
  if (!first?.initiator || first.kickoffHash !== undefined || (first.originType !== 'spawn' && first.originType !== 'fork')) return undefined
  const from: ChatMessage['from'] = operatorIds().includes(first.initiator) ? { who: 'operator' } : { who: 'other', name: first.initiator }
  return { id: taskId(first.sessionId), at: new Date(first.startedAt).toISOString(), from, text: meta!.topic, files: [] }
}

type Bound = readonly { app?: string; specialist?: string }[]

/** The Slack app of the conversation a session was born in. A stored id that no longer reads names none. */
function appOfConversation(id: string | undefined): string | undefined {
  if (id === undefined || !namesConversation(id)) return undefined
  try { return appOfEntry(parseConversation(id)) } catch { return undefined }
}

/** The Slack apps a chat is bound to: its own conversation's, its specialist's, and those of the conversations bound to either. */
function boundApps(info: SessionInfo | undefined, thread: string | undefined, specialist: string | undefined, cfg: HydraConfig, table: Bound): string[] {
  const declared = specialist === undefined ? undefined : cfg.specialists[specialist]
  const mine = table.filter(e => e.specialist !== undefined && (e.specialist === thread || currentId(cfg, e.specialist) === specialist))
  return [...new Set([appOfConversation(info?.conversation?.id), ...(declared?.pinnedTo ?? []), declared?.speaksAs, ...mine.map(appOfEntry)].filter((a): a is string => !!a))]
}

/** The board with its groups, each root session in one or none. The web page's alone: Slack's Home would be published again for it. */
export function withGroups(board: HomeBoard, cfg: HydraConfig = currentHydraConfig(), slackTable: () => Bound = () => getConversationTable().list()): HomeBoard {
  const groups = effectiveGroups(cfg.groups, cfg.slackApps)
  if (!groups.length) return board
  const table = slackConfigured(cfg) ? slackTable() : []
  const sessions = board.sessions.map(s => {
    const info = registry.get(s.sessionId)
    const thread = info && (routeThreadId(info) ?? info.threadId)
    const meta = thread ? threadRegistry.get(thread) : undefined
    const specialist = actsFor(info, cfg)
    const group = resolveRootGroup({
      manualGroup: meta?.group,
      inferredGroup: meta?.inferredGroup,
      specialist,
      slackApps: boundApps(info, thread, specialist, cfg, table),
      paths: [info?.worktree?.repo, ...(info?.adoptedWorktrees ?? []).map(w => w.repo), info?.sessionMetadata?.cwd],
    }, cfg.groups, cfg.slackApps)
    return group ? { ...s, group } : s
  })
  return { ...board, groups, sessions }
}

export type MoveRefused = { status: 400 | 404 | 409; error: string }

/** The operator moves a chat to a group, or to none (null): stored as '', so no rule or guess puts it back. */
export function setChatGroup(thread: string, group: string | null, cfg: HydraConfig = currentHydraConfig()): MoveRefused | undefined {
  const meta = thread === DEFAULT_SESSION_CHANNEL ? undefined : threadRegistry.get(thread)
  if (!meta) return { status: 404, error: `${thread} is not a chat that can be moved` }
  const info = registry.get(registry.getByThread(thread) ?? '')
  const parent = info && occupied(occupancy(info)) ? parentSessionOf(info) : undefined
  if (parent && occupied(occupancy(parent))) return { status: 409, error: "a child session follows its parent's group" }
  if (group !== null && !effectiveGroups(cfg.groups, cfg.slackApps).some(g => g.id === group)) return { status: 400, error: `no group ${group}` }
  meta.group = group ?? ''
  threadRegistry.persist()
  return undefined
}
