import { HOLD_TOOL } from '../shared/holds.js'
import { WAIT_TOOL } from '../shared/waits.js'
import { registry, threadRegistry } from './registry.js'
import { drawsChats, gateway, drawsPlan } from '../infra/config.js'
import { transport } from './bridge-transport.js'
import { protocolChildRequiresPrivate } from './protocol-registry.js'
import { withPlan, withPreview, computeToolsForSession, type SessionTool } from '../engines/bridge-tools.js'
import { CONFINED_TOOLS as TYPED_CONFINED_TOOLS, BASE_TOOLS as TYPED_BASE_TOOLS, ALL_CAPABILITY_TOOLS as TYPED_ALL_CAPABILITY_TOOLS, DECISION_TOOL_NAMES, LEGIBILITY_TOOL_NAMES, LINEAR_TICKET_TOOL } from '../shared/constants.js'
import { STANDARDS_TOOL, describeReach } from '../shared/standards.js'
import { KILL_DECISIONS_NOTE, KILL_DROP_DECISIONS, UNIVERSAL_TOOLS } from '../shared/tool-definitions.js'
import type { ToolBase, ToolName, Capability, DerivedCapability } from '../shared/constants.js'
import { isRestricted } from '../shared/policy-record.js'
import type { SessionInfo } from './registry.js'
import { hosts } from '../infra/host/pool.js'
import { pendingSession } from './cli-caller.js'
import { resolveEngine } from './engine-instances.js'
import { specialistOf, boundAs, sendsToOf } from './specialists.js'
import { currentHydraConfig, currentStandards, decisionsEnabled, legibilityGateEnabled, onHydraConfigLoad } from '../infra/hydra-config.js'
import { slackConfigured } from '../config/types.js'
import { engineProfile } from '../shared/engines/index.js'

// Widened views: isToolAllowed checks arbitrary wire names, not just known ToolNames.
const BASE_TOOLS: Readonly<Record<ToolBase, ReadonlySet<string>>> = TYPED_BASE_TOOLS
const CONFINED_TOOLS: ReadonlySet<string> = TYPED_CONFINED_TOOLS
const ALL_CAPABILITY_TOOLS: Readonly<Record<Capability | DerivedCapability, ReadonlySet<string>>> = TYPED_ALL_CAPABILITY_TOOLS

/** Whether ask_predecessor works end to end: the predecessor's engine can fork it one-shot (askFork),
 * and the successor's MCP client waits out a fork turn. Only Claude's bridge reads LONG_TOOL_TIMEOUTS_MS:
 * Codex's client stops at its default tool_timeout_sec (60s), omp's bridge at a fixed 60s. */
export function predecessorAsker(info: Pick<SessionInfo, 'engine' | 'predecessor'>): ((question: string, timeoutMs: number) => Promise<string>) | undefined {
  const p = info.predecessor
  const engine = p && resolveEngine(p.engine)
  if (!p || !engine?.askFork || !engineProfile(info.engine).waitsOutLongTools) return undefined
  return (question, timeoutMs) => engine.askFork!({ ...p.fork, host: hosts.nameOf(p) }, p.cwd, question, timeoutMs, p.model)  // a method call, so the adapter keeps its this
}

export const canAskPredecessor = (info: Pick<SessionInfo, 'engine' | 'predecessor'>): boolean => !!predecessorAsker(info)


/** Whether this session acts for a specialist declared in hydra.toml (its thread, or one of its conversation sessions). */
export const isSpecialistOccupant = (info: Partial<Pick<SessionInfo, 'threadId' | 'tmuxName' | 'conversation'>>): boolean => !!specialistOf(info)

/** Whether this session holds Slack conversations of its own (specialists.ts boundAs), once hydra.toml configures Slack. */
export const holdsConversations = (info: Partial<Pick<SessionInfo, 'threadId' | 'tmuxName' | 'conversation' | 'sessionType'>>): boolean =>
  slackConfigured(currentHydraConfig()) && !!boundAs(info)

/** Stored capabilities plus the derived ones: a session that can ask its predecessor, or that holds Slack conversations, gets those tools. */
export function sessionCapabilities(info: Pick<SessionInfo, 'capabilities' | 'engine' | 'predecessor'> & Partial<Pick<SessionInfo, 'threadId' | 'tmuxName' | 'conversation' | 'sessionType'>>): Set<Capability | DerivedCapability> {
  const caps = new Set<Capability | DerivedCapability>(info.capabilities ?? [])
  if (canAskPredecessor(info)) caps.add('predecessor')
  if (holdsConversations(info)) caps.add('conversations')
  return caps
}

/**
 * Session ids whose bridge declared itself restricted when it registered (HYDRA_RESTRICTED=1, set by the launch). A bridge can only
 * narrow itself this way: a declaration is believed whether or not the registry knows the id, and never undone.
 */
const declaredRestricted = new Set<string>()

/** Records what a registering bridge says it is. Only a restriction matters: the declaration that takes tools away. */
export function noteDeclaredRestrictions(sessionId: string, declared: { restricted?: unknown; writeConfined?: unknown }): void {
  const { restricted, writeConfined } = declared
  if (restricted === true && sessionId !== 'main') declaredRestricted.add(sessionId)
  if (writeConfined === true && sessionId !== 'main') declaredConfined.add(sessionId)
}

/** The same for a write-confined launch (HYDRA_WRITE_CONFINED): a session that lost its record (a lingering claude whose bridge reconnects) must not be handed thread_owner's tools. */
const declaredConfined = new Set<string>()

/** Whether this session runs as a restricted specialist: its record says so, or its bridge declared it (an unregistered id never falls back to a wider surface). */
export const isRestrictedSession = (sessionId: string): boolean => {
  if (declaredRestricted.has(sessionId)) return true
  // isRestricted fails closed (policy-record.ts): a policy not exactly `restricted: false` holds the restricted tools, never a wider set.
  return isRestricted(registry.get(sessionId))
}

/** Whether a session runs only in its own workdir (restricted or write-confined), by its record or its bridge's word: never in a git worktree, and never owes a report. Fails closed, as each part does. */
export const confinedToWorkdir = (info: Pick<SessionInfo, 'sessionId' | 'policy'>): boolean =>
  isRestricted(info) || !!info.policy?.canOnlyWriteTo || isRestrictedSession(info.sessionId) || isWriteConfinedSession(info.sessionId)

/** Whether this session's record says its writes are confined (`can_only_write_to`), or its bridge declared it: it holds CONFINED_TOOLS and nothing a capability would add. */
export const isWriteConfinedSession = (sessionId: string): boolean => sessionId !== 'main' && (declaredConfined.has(sessionId) || !!registry.get(sessionId)?.policy?.canOnlyWriteTo)

const LEGIBILITY_TOOLS: readonly SessionTool[] = UNIVERSAL_TOOLS.filter(t => LEGIBILITY_TOOL_NAMES.has(t.name))

/** Whether this session reports legibility checks from hydra's mod (`runsHydraMod: true`); other engines are gated daemon-side. */
const usesModLegibilityReporter = (sessionId: string): boolean =>
  legibilityGateEnabled() && engineProfile(registry.get(sessionId)?.engine)?.runsHydraMod === true

/** Whether this session is shown the operator's standards before the tools they apply to: main, or a registered session that hydra's mod runs in and nothing confines. The files are the operator's own, so a session with no record is refused them. */
const takesStandards = (sessionId: string): boolean => {
  const info = registry.get(sessionId)
  return currentStandards().length > 0 && (sessionId === 'main' || (!!info && !confinedToWorkdir(info) && engineProfile(info.engine).runsHydraMod))
}

/** The tool the mod takes the standards with, saying which tools they apply to. */
function standardsTools(): SessionTool[] {
  const appliesTo = [...new Set(currentStandards().flatMap(s => s.appliesTo))]
  return UNIVERSAL_TOOLS.filter(t => t.name === STANDARDS_TOOL).map(t => ({ ...t, description: describeReach(appliesTo, t.description) }))
}

/** Main, and a thread's own unconfined session, where hydra lists tickets beside the chat. Only the mod can tell Linear's words from the model's. */
const reportsTickets = (sessionId: string): boolean => {
  const info = registry.get(sessionId)
  return drawsChats() && (sessionId === 'main' || (!!info && info.sessionType !== 'thread_guest' && !confinedToWorkdir(info) && engineProfile(info.engine).runsHydraMod))
}

/** A thread's own session, where hydra draws its checklist beside the chat. Elsewhere the tools stay as they were, byte for byte. */
const keepsPlan = (sessionId: string): boolean => {
  const info = registry.get(sessionId)
  return !!info && drawsPlan(info)
}

/** A protocol's private helper is ended with its phase, so it keeps no waits or holds, whatever its kind has. Read by the offered list and the gate on a call. */
const withheldFromHelper = (sessionId: string, toolName: string): boolean =>
  (toolName === WAIT_TOOL || toolName === HOLD_TOOL) && protocolChildRequiresPrivate(sessionId)

/** Whether a session is given `wait_for`. The launch reads it too, and leaves an engine's own timers on for whoever has no waits. */
export const hasWaits = (sessionId: string, kind: ToolBase = sessionId === 'main' ? 'master_orchestrator' : registry.get(sessionId)?.sessionType ?? 'thread_owner'): boolean =>
  BASE_TOOLS[kind].has(WAIT_TOOL) && !withheldFromHelper(sessionId, WAIT_TOOL)

/** Whether `HYDRA_V5_SESSIONS` (names or ids, comma-separated, or `*`) puts a session launched now on the items API: `reply` and `set_progress` with `now` and `items`. */
export const launchesOnItemsApi = (sessionId: string, name?: string): boolean =>
  (process.env.HYDRA_V5_SESSIONS || '').split(',').map(s => s.trim()).some(s => s !== '' && (s === '*' || s === sessionId || s === name))

/** Whether this session is on the items API: as its launch had it, so the tools it loaded never change under it. Main has no record. */
export const usesV5ItemsApi = (sessionId: string): boolean => sessionId === 'main' ? launchesOnItemsApi(sessionId) : registry.get(sessionId)?.itemsApi === true

/** The tool list a session is offered: what its kind and capabilities give, less the decision tools while `[decisions] enabled` is off, plus the legibility-gate reporter while `[experiments] legibility_gate` is on for mod-enabled engines, plus the ticket reporter where `reportsTickets` allows and the standards' tool where `takesStandards` does. */
export function getToolsForSession(sessionId: string): SessionTool[] {
  const tools = toolsOf(sessionId).filter(t => !withheldFromHelper(sessionId, t.name))
  const base = decisionsEnabled() ? tools : tools.filter(t => !DECISION_TOOL_NAMES.has(t.name)).map(withoutDecisions)
  const tickets = reportsTickets(sessionId) ? UNIVERSAL_TOOLS.filter(t => t.name === LINEAR_TICKET_TOOL) : []
  const planned = keepsPlan(sessionId) ? base.map(withPlan) : base
  const offered = drawsChats() ? planned.map(withPreview) : planned
  return [...offered, ...(usesModLegibilityReporter(sessionId) ? LEGIBILITY_TOOLS : []), ...tickets, ...(takesStandards(sessionId) ? standardsTools() : [])]
}

/** A tool as it was before decisions, for the one that says something of them: `kill_session`, less its note and its `drop_decisions`. */
function withoutDecisions(t: SessionTool): SessionTool {
  if (t.name !== 'kill_session') return t
  const props = (t.inputSchema as { properties?: Record<string, unknown> }).properties ?? {}
  const kept = Object.fromEntries(Object.entries(props).filter(([k]) => !(k in KILL_DROP_DECISIONS)))
  return { ...t, description: t.description.replace(KILL_DECISIONS_NOTE, ''), inputSchema: { ...t.inputSchema, properties: kept } }
}

function toolsOf(sessionId: string): SessionTool[] {
  const v5 = usesV5ItemsApi(sessionId)
  if (sessionId === 'main') {
    return computeToolsForSession('master_orchestrator', new Set<Capability>(['main_handoff']), undefined, v5)
  }
  const info = registry.get(sessionId)
  // A pending session has not reached registry.set() or Stage 5 verification yet, even if it declared restrictions.
  if (!info && pendingSession(sessionId)) return []
  if (isWriteConfinedSession(sessionId)) return computeToolsForSession(info?.sessionType ?? 'thread_owner', new Set(), { descriptions: info?.toolDescriptions, inputSchemas: info?.toolInputSchemas }, v5).filter(t => CONFINED_TOOLS.has(t.name))
  if (isRestrictedSession(sessionId)) {
    const tools = computeToolsForSession('restricted', new Set(), { descriptions: info?.toolDescriptions, inputSchemas: info?.toolInputSchemas }, v5)
    // send_to_thread is advertised only to a specialist with someone to send to; the call is held to the list at the gate either way.
    return sendsToOf(info).length ? tools : tools.filter(t => t.name !== 'send_to_thread')
  }
  if (!info) {
    process.stderr.write(`daemon: getToolsForSession: no registry entry for ${sessionId}, using thread_owner defaults\n`)
    return computeToolsForSession('thread_owner', new Set())
  }
  return computeToolsForSession(
    info.sessionType,
    sessionCapabilities(info),
    {
      descriptions: info.toolDescriptions,
      inputSchemas: info.toolInputSchemas,
    },
    v5,
  )
}

/** What a write-confined session may call. Narrows its own kind, as toolsOf does: confinement never gives a guest a tool guests lack. */
const confinedTools = (sessionId: string): string[] =>
  [...CONFINED_TOOLS].filter(t => BASE_TOOLS[registry.get(sessionId)?.sessionType ?? 'thread_owner'].has(t))

/** O(1) name-only check — avoids rebuilding the full tool list on every tool_call. */
export function isToolAllowed(sessionId: string, toolName: string): boolean {
  const info = registry.get(sessionId)
  if (!info && pendingSession(sessionId)) return false
  if (LEGIBILITY_TOOL_NAMES.has(toolName)) return usesModLegibilityReporter(sessionId)
  if (toolName === LINEAR_TICKET_TOOL) return reportsTickets(sessionId)
  if (toolName === STANDARDS_TOOL) return takesStandards(sessionId)
  if (withheldFromHelper(sessionId, toolName)) return false
  if (DECISION_TOOL_NAMES.has(toolName) && !decisionsEnabled()) return false
  if (sessionId === 'main') {
    return BASE_TOOLS.master_orchestrator.has(toolName) || ALL_CAPABILITY_TOOLS.main_handoff.has(toolName)
  }
  // Before the registry lookup: a restricted caller whose record is missing must not be handed thread_owner's tools.
  if (isRestrictedSession(sessionId)) return BASE_TOOLS.restricted.has(toolName)
  if (isWriteConfinedSession(sessionId)) return confinedTools(sessionId).includes(toolName)
  if (!info) return BASE_TOOLS.thread_owner.has(toolName)
  if (BASE_TOOLS[info.sessionType].has(toolName)) return true
  for (const cap of sessionCapabilities(info)) {
    if (ALL_CAPABILITY_TOOLS[cap]?.has(toolName)) return true
  }
  return false
}

/** What a refused tool call says: a restricted session is told what it has, anyone else the plain refusal. */
export function refusalText(sessionId: string, name: string): string {
  const hasSendsTo = sendsToOf(registry.get(sessionId)).length > 0
  if (isWriteConfinedSession(sessionId)) return `${name} is not available to a write-confined session: it runs on the operator's account, so it has no tool that starts, lists, reads, messages or ends another session. It has ${confinedTools(sessionId).join(', ')}, each only on itself or in its own conversation`
  return isRestrictedSession(sessionId)
    ? `${name} is not available to a restricted session: it has set_description, set_progress, ${WAIT_TOOL} and ${HOLD_TOOL} (on itself) and, each only in its own conversation, ${[...BASE_TOOLS.restricted].filter(t => t !== 'set_description' && t !== 'set_progress' && t !== WAIT_TOOL && t !== HOLD_TOOL && (hasSendsTo || t !== 'send_to_thread')).join(', ')}`
    : `${name} is not available to this session`
}

/** A hash of the tool list each session was last sent: what pushChangedToolSurfaces compares against, so only a changed list is pushed. */
const advertised = new Map<string, number | bigint>()
const listKey = (tools: readonly SessionTool[]): number | bigint => Bun.hash(JSON.stringify(tools))

/** The tool list to send this session now, noted as the one it holds. Every list the daemon sends a bridge comes from here: registration, a pull and a push. */
export function advertiseTools(sessionId: string): SessionTool[] {
  const tools = getToolsForSession(sessionId)
  advertised.set(sessionId, listKey(tools))
  return tools
}

export function pushToolSurface(sessionId: string): void {
  const tools = advertiseTools(sessionId)
  process.stderr.write(`daemon: pushToolSurface ${sessionId} → ${tools.length} tools\n`)
  transport.sendOrQueue(sessionId, { type: 'tools_update', tools })
}

/**
 * Pushes the tool list to every session whose list is no longer the one it was sent: after a hydra.toml load (`sends_to` adds or removes
 * send_to_thread; Slack being configured adds or removes the conversation tools) or a specialist's thread moved by the CLI. Sessions never
 * sent a list are skipped: their registration will carry the current one.
 */
export function pushChangedToolSurfaces(): void {
  for (const [sessionId, sent] of advertised) {
    // `main` has no registry entry (bridge-transport keys it directly), so keep pushing to it on config reload.
    if (sessionId !== 'main' && !registry.has(sessionId)) { advertised.delete(sessionId); continue }
    if (listKey(getToolsForSession(sessionId)) !== sent) pushToolSurface(sessionId)
  }
}
// Everything the list reads from hydra.toml is read live, so a load is where a config change reaches a running session's list.
export function bindToolSurface(): void {
  onHydraConfigLoad(() => pushChangedToolSurfaces())
}

// A session's stored tool surface, edited in place: its capabilities, and the descriptions and input schemas that override a tool's own.

export function addCapability(info: SessionInfo, cap: Capability): void {
  const caps = new Set(info.capabilities ?? [])
  caps.add(cap)
  info.capabilities = [...caps]
}

export function removeCapability(info: SessionInfo, cap: Capability): void {
  const caps = new Set(info.capabilities ?? [])
  caps.delete(cap)
  info.capabilities = caps.size > 0 ? [...caps] : undefined
}

export function setToolDescription(info: SessionInfo, name: ToolName, description: string): void {
  info.toolDescriptions = { ...(info.toolDescriptions ?? {}), [name]: description }
}

export function removeToolDescriptions(info: SessionInfo, ...names: ToolName[]): void {
  if (!info.toolDescriptions) return
  for (const name of names) delete info.toolDescriptions[name]
  if (Object.keys(info.toolDescriptions).length === 0) delete info.toolDescriptions
}

export function setToolInputSchema(info: SessionInfo, name: ToolName, schema: object): void {
  info.toolInputSchemas = { ...(info.toolInputSchemas ?? {}), [name]: schema }
}

export function removeToolInputSchemas(info: SessionInfo, ...names: ToolName[]): void {
  if (!info.toolInputSchemas) return
  for (const name of names) delete info.toolInputSchemas[name]
  if (Object.keys(info.toolInputSchemas).length === 0) delete info.toolInputSchemas
}
