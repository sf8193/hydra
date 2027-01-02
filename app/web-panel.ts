// The panel beside a web chat: what hydra knows of the chat's running session, and its terminal. Read-only.

import { isCompletePhase } from '../shared/phases.js'
import { getWatchesBySession } from '../connectors/github/pr-watch.js'
import { talksOf } from '../connectors/slack/talk.js'
import { ticketsOf } from '../infra/linear-tickets.js'
import { homeStatus, standingProgress } from '../infra/home-status.js'
import { boardLinks, linearIssue } from '../infra/artifacts.js'
import { DEFAULT_SESSION_CHANNEL } from '../infra/config.js'
import { hosts } from '../infra/host/pool.js'
import { recoveryEntry, recoveryModel } from '../infra/recovery-selection.js'
import { emojiOf } from '../sessions/anchor-state.js'
import { claudeEngine, resolveEngine, withOneReadPerEngine } from '../sessions/engine-instances.js'
import type { EngineAdapter, RunningModelRecord } from '../engines/engine-adapter.js'
import { mainAlive, mainCreatedAt, mainLaunchModel, mainSubject, mainTmux } from '../sessions/main.js'
import { occupied, paneProbe } from '../sessions/occupancy.js'
import { registry, threadRegistry, type SessionInfo } from '../sessions/registry.js'
import { liveOccupant, occupancy } from '../sessions/session-reachability.js'
import { type Host, type PaneTarget } from '../shared/host-protocol.js'
import { CHECK_WORDS } from '../shared/board-links.js'
import { modelAliasOf, MODEL_ID_PREFIXES } from '../shared/constants.js'
import { parsePrUrl } from '../shared/pr-url.js'
import { MAIN_EMOJI } from '../shared/web-fleet.js'
import type { PanelResponse, ScreenResponse, TerminalRef } from '../shared/web-api.js'
import { stepsOf } from './web-chat.js'
import { atRest, planCount } from '../shared/plan.js'
import { sessionsOf } from './web-sessions.js'
import { firstAsk, speaksItems } from './thread-board.js'

/** The newest few: a session can read many tickets on the way to the one it works on. */
const TICKETS = 5
/** Why nothing is shown or typed while `id` or main's start time is missing. */
export const NO_MAIN_TIME = 'tmux did not say when main started'

/** What runs in a chat: where its terminal is, and what hydra knows of it, asked only by the panel. */
type Running = {
  /** The session's id; main's changes each time its tmux session is made again, and is absent while tmux won't say when that was. */
  id?: string
  paused?: boolean
  host: Host
  pane: PaneTarget
  facts(): { talks: ReturnType<typeof talksOf>; watcher: string; startedAt?: number; memory?: number; model?: string; artifacts?: string[]; contextLinks?: string[] } & Partial<ReturnType<typeof workOf>>
}

/**
 * A terminal of this chat: its own session's, or with `session` that one's, if it runs here: the chat's own, or a guest of it (a review's
 * critic). Never another chat's.
 */
export function running(thread: string, session?: string): Running | undefined {
  if (session === undefined) return ownerOf(thread)
  const guest = guestsOf(thread).find(s => s.sessionId === session)
  if (guest) return runningOf(guest, thread)
  const owner = ownerOf(thread)
  // Without main's start time its id is unknown, and the caller says so.
  return owner && (owner.id === undefined || owner.id === session) ? owner : undefined
}

const guestsOf = (thread: string): SessionInfo[] =>
  [...registry.values()].filter(s => s.sessionType === 'thread_guest' && s.threadId === thread && occupied(occupancy(s)))

/** Main, which has no record, or the session the thread is bound to while anything of it runs: one starting or not connected included, when its terminal says why. */
function ownerOf(thread: string): Running | undefined {
  if (thread === DEFAULT_SESSION_CHANNEL) {
    if (!mainAlive()) return undefined
    const created = mainCreatedAt()
    return {
      id: created === undefined ? undefined : `main-${created}`,
      host: hosts.local,
      pane: { tmuxName: mainTmux(), exact: true },
      facts: () => ({ talks: talksOf(undefined), watcher: 'main', startedAt: created, memory: claudeEngine.usage(mainSubject())?.percent, model: runningModelOf(claudeEngine, { sessionId: 'main', live: true, tmuxName: mainTmux(), model: mainLaunchModel() }) }),
    }
  }
  const s = liveOccupant(thread)
  return s && runningOf(s, thread)
}

function runningOf(s: SessionInfo, thread: string): Running {
  const engine = resolveEngine(s.engine)
  return {
    id: s.sessionId,
    paused: s.paused,
    host: hosts.of(s),
    pane: { tmuxName: s.tmuxName, window: engine.window, exact: true },
    facts: () => ({
      watcher: s.sessionId,
      talks: talksOf(s),
      startedAt: threadRegistry.get(thread)?.sessionHistory[0]?.startedAt ?? s.createdAt,
      memory: engine.usage(s)?.percent,
      model: runningModelOf(engine, { ...s, live: true, model: s.sessionMetadata?.model }),
      artifacts: s.artifacts,
      contextLinks: s.contextLinks,
      ...workOf(s),
    }),
  }
}

/** What it is doing since when, its next step, and whether its checklist stands still: nothing is under way, the case is finished, or the turn is the operator's. */
function workOf(s: SessionInfo) {
  const p = standingProgress(s), ask = firstAsk(s)
  return {
    doing: s.now !== undefined ? { at: s.nowSeen ?? 0, doing: s.now } : p?.inFlight ? { at: p.at, doing: p.inFlight } : undefined,
    next: ask ? { text: ask.text, holder: 'you' as const } : p?.next ? { text: p.next, holder: p.holder } : undefined,
    rest: speaksItems(s) ? s.now === undefined : p?.holder === 'you' || isCompletePhase(p?.phase),
  }
}

export function panelOf(thread: string): PanelResponse | { unread: string } | undefined {
  const facts = withOneReadPerEngine(() => running(thread)?.facts() ?? keptFacts(thread))
  if (!facts) return undefined
  const { talks, watcher, startedAt, memory, doing, next, rest } = facts
  // With the ended sessions' of the thread, so a resumed chat does not lose them.
  const { links: kept, plan, formerThreadIds } = threadRegistry.get(thread) ?? {}
  const artifacts = [...kept?.artifacts ?? [], ...facts.artifacts ?? []], contextLinks = [...kept?.contextLinks ?? [], ...facts.contextLinks ?? []]
  // Every link: one left out without a word looks like it does not exist.
  if (startedAt === undefined) return { unread: NO_MAIN_TIME }
  const links = boardLinks({ watches: getWatchesBySession(watcher), artifacts, contextLinks, max: Infinity })
  const tickets = ticketsOf(thread)
  // A watched PR whose title names another ticket of a listed team is worth a look.
  const teams = new Set(tickets.map(t => t.key.split('-')[0]))
  const other = (title: string): string | undefined => (title.toUpperCase().match(/\b[A-Z][A-Z0-9]*-\d+\b/g) ?? []).find(k => teams.has(k.split('-')[0]) && !tickets.some(t => t.key === k))
  const model = modelLabel(facts.model)
  return {
    startedAt,
    ...(model && { model }),
    ...(plan && { plan: { steps: atRest(plan.steps, !running(thread) || !!rest), count: planCount(plan.steps), at: plan.at } }),
    ...(tickets.length && { tickets: tickets.slice(0, TICKETS) }),
    ...(talks.length && { threads: talks }),
    steps: stepsOf(thread, sessionsOf(thread), resolveEngine, doing, formerThreadIds),
    ...(next && { next }),
    ...(memory !== undefined && { memory }),
    links: links.flatMap(link => {
      if (!('url' in link)) return []   // a Slack channel has no address
      // A ticket is listed only from what Linear answered, and a talked-in thread once.
      if (linearIssue(link.url) || talks.some(t => t.url === link.url)) return []
      const repo = parsePrUrl(link.url)?.repo
      const named = link.kind === 'watch' ? other(link.label) : undefined
      const state = link.kind === 'watch' ? [CHECK_WORDS[link.check], named && `names ${named}`].filter(Boolean).join(' · ') : undefined
      return [{ title: link.label, url: link.url, ...(repo && { repo }), ...(state && { state }) }]
    }),
  }
}

/** What a chat with no session still has: its ended sessions' links. */
function keptFacts(thread: string): ReturnType<Running['facts']> | undefined {
  const meta = threadRegistry.get(thread)
  if (!meta || (!meta.links && !meta.plan)) return undefined
  const last = recoveryEntry(meta.sessionHistory)
  const { tmuxName: _reusable, ...ended } = last ?? {}
  return { talks: [], watcher: '', startedAt: meta.sessionHistory[0]?.startedAt ?? meta.createdAt, model: last && runningModelOf(resolveEngine(last.engine), { ...ended, sessionId: last.sessionId, live: false }) }
}

const runningModelOf = (adapter: EngineAdapter, record: RunningModelRecord): string | undefined =>
  adapter.runningModel?.(record) ?? adapter.otherModel?.({ sessionId: record.sessionId, model: record.model })?.running ?? record.model

const modelLabel = (raw: string | undefined): string | undefined => {
  const id = recoveryModel(raw?.trim())
  return id ? modelAliasOf(id) ?? (MODEL_ID_PREFIXES.some(p => id.toLowerCase().startsWith(p)) ? id : undefined) : undefined
}

/** A dialog on its screen or a permission prompt holds it. Asked as connected: one held at a start-up dialog has no bridge yet. */
function held(tmuxName: string, s?: SessionInfo): boolean {
  // The engine's own word, not sessionLiveAsync: that one also asks tmux whether it is working, and this is read once a second.
  let live = null
  try { live = s?.adapter?.turn(s, 0).live ?? null } catch {}
  return homeStatus({ connected: true, live, working: false, stuck: paneProbe.stuckState(tmuxName)?.kind ?? null, waitsOnOperator: false }) !== 'idle'
}

/** The chat's terminals to choose between, its own session's first; nothing to choose with no guest. */
function terminalsOf(thread: string): TerminalRef[] | undefined {
  const guests = guestsOf(thread)
  if (!guests.length) return undefined
  const owner = ownerOf(thread)
  const record = thread === DEFAULT_SESSION_CHANNEL ? undefined : liveOccupant(thread)
  const one = (id: string, name: string, emoji: string, role: TerminalRef['role'], tmux: string, s?: SessionInfo): TerminalRef =>
    ({ id, name, emoji, role, ...(held(tmux, s) && { blocked: true }) })
  return [
    ...(owner?.id === undefined ? [] : [one(owner.id, record?.tmuxName ?? 'main', record ? emojiOf(record) : MAIN_EMOJI, 'owner', owner.pane.tmuxName, record)]),
    ...guests.map(s => one(s.sessionId, s.tmuxName, emojiOf(s), 'guest', s.tmuxName, s)),
  ]
}

/**
 * A terminal as it is now: `session`'s, or else the chat's own, or a guest's while the chat has none of its own. `unread` when its pane cannot
 * be read; undefined when it does not run.
 */
export async function screenOf(thread: string, session?: string): Promise<ScreenResponse | { unread: string; terminals: TerminalRef[] } | undefined> {
  const at = running(thread, session) ?? (session === undefined ? running(thread, guestsOf(thread)[0]?.sessionId) : undefined)
  if (!at) return undefined
  // An empty list says there is no guest; only an answer with no list leaves the page's as it was.
  if (at.id === undefined) return { unread: NO_MAIN_TIME, terminals: terminalsOf(thread) ?? [] }
  // Listed before the screen is waited for, so a session that ends meanwhile is still named beside its own screen.
  const terminals = terminalsOf(thread)
  try {
    // Not the engine's surface(): that one may start a terminal, and this is read once a second.
    return { text: await at.host.screen(at.pane, { ansi: true }), session: at.id, terminals }
  } catch (err) {
    // With the list, so a guest can still be chosen.
    return { unread: `the terminal could not be read: ${err instanceof Error ? err.message : err}`, terminals: terminals ?? [] }
  }
}
