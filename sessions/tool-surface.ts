import { PLAN_MAX } from '../shared/plan.js'
import { registry, threadRegistry } from './registry.js'
import { drawsChats, gateway } from '../infra/config.js'
import { operatorAloneIn } from './access.js'
import { transport } from './bridge-transport.js'
import { computeToolsForSession, type SessionTool } from '../engines/bridge-tools.js'
import { CONFINED_TOOLS as TYPED_CONFINED_TOOLS, BASE_TOOLS as TYPED_BASE_TOOLS, ALL_CAPABILITY_TOOLS as TYPED_ALL_CAPABILITY_TOOLS, DECISION_TOOL_NAMES, LEGIBILITY_TOOL_NAMES, LATEST_STATUS_TOOL, LINEAR_TICKET_TOOL } from '../shared/constants.js'
import { KILL_DECISIONS_NOTE, KILL_DROP_DECISIONS, UNIVERSAL_TOOLS } from '../shared/tool-definitions.js'
import type { ToolBase, ToolName, Capability, DerivedCapability } from '../shared/constants.js'
import { isRestricted } from '../shared/policy-record.js'
import type { SessionInfo } from './registry.js'
import { resolveEngine } from './engine-instances.js'
import { specialistOf, boundAs, sendsToOf } from './specialists.js'
import { currentHydraConfig, decisionsEnabled, legibilityGateEnabled, latestStatusEnabled, onHydraConfigLoad } from '../infra/hydra-config.js'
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
  return (question, timeoutMs) => engine.askFork!(p.fork, p.cwd, question, timeoutMs, p.model)  // a method call, so the adapter keeps its this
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
export const confinedToWorkdir = (info: SessionInfo): boolean =>
  isRestricted(info) || !!info.policy?.canOnlyWriteTo || isRestrictedSession(info.sessionId) || isWriteConfinedSession(info.sessionId)

/** Whether this session's record says its writes are confined (`can_only_write_to`), or its bridge declared it: it holds CONFINED_TOOLS and nothing a capability would add. */
export const isWriteConfinedSession = (sessionId: string): boolean => sessionId !== 'main' && (declaredConfined.has(sessionId) || !!registry.get(sessionId)?.policy?.canOnlyWriteTo)

const LEGIBILITY_TOOLS: readonly SessionTool[] = UNIVERSAL_TOOLS.filter(t => LEGIBILITY_TOOL_NAMES.has(t.name))

/** Whether this session reports legibility checks from hydra's mod (`runsHydraMod: true`); other engines are gated daemon-side. */
const usesModLegibilityReporter = (sessionId: string): boolean =>
  legibilityGateEnabled() && engineProfile(registry.get(sessionId)?.engine)?.runsHydraMod === true

/** The thread's own session only, never a restricted or confined one, and only where the operator alone is heard: terminal text was never written for others. */
const reportsUnposted = (sessionId: string): boolean => {
  const info = registry.get(sessionId)
  const thread = info && threadRegistry.get(info.threadId)
  return latestStatusEnabled() && !!gateway.silentSends && info?.sessionType === 'thread_owner' && !confinedToWorkdir(info) && operatorAloneIn(thread) && engineProfile(info.engine)?.runsHydraMod === true
}

/** Main, and a thread's own unconfined session, where hydra lists tickets beside the chat. Only the mod can tell Linear's words from the model's. */
const reportsTickets = (sessionId: string): boolean => {
  const info = registry.get(sessionId)
  return drawsChats() && (sessionId === 'main' || (!!info && info.sessionType !== 'thread_guest' && !confinedToWorkdir(info) && engineProfile(info.engine).runsHydraMod))
}

/** A thread's own session, where hydra draws its checklist beside the chat. Elsewhere the tools stay as they were, byte for byte. */
const keepsPlan = (sessionId: string): boolean => {
  const info = registry.get(sessionId)
  return drawsChats() && !!info && info.sessionType !== 'thread_guest'
}

// The reply sentence is for an engine that shows a model a field's type and no description of it (Codex).
const PLAN_SENTENCE = 'In work of 3 steps or more, progress.plan lists every step, each done, now or left; as soon as one changes, send it with set_progress, without waiting to reply.'
const PLAN_FIELD = { type: 'array', maxItems: PLAN_MAX, description: 'Every step in order, a few words each. Send it when you start and when a state changes; omit it to keep the last.', items: { type: 'object', properties: { step: { type: 'string' }, state: { type: 'string', enum: ['done', 'now', 'left'] } }, required: ['step', 'state'] } }

/** `reply` and `set_progress` with the checklist in their progress. */
function withPlan(t: SessionTool): SessionTool {
  if (t.name !== 'reply' && t.name !== 'set_progress') return t
  const schema = t.inputSchema as { properties: { progress: { properties: object } } }
  const progress = { ...schema.properties.progress, properties: { ...schema.properties.progress.properties, plan: PLAN_FIELD } }
  return { ...t, ...(t.name === 'reply' && { description: `${t.description} ${PLAN_SENTENCE}` }), inputSchema: { ...schema, properties: { ...schema.properties, progress } } }
}

/** The tool list a session is offered: what its kind and capabilities give, less the decision tools while `[decisions] enabled` is off, plus the legibility-gate reporter while `[experiments] legibility_gate` is on for mod-enabled engines, plus the latest-status and ticket reporters where `reportsUnposted` and `reportsTickets` allow. */
export function getToolsForSession(sessionId: string): SessionTool[] {
  const tools = toolsOf(sessionId)
  const base = decisionsEnabled() ? tools : tools.filter(t => !DECISION_TOOL_NAMES.has(t.name)).map(withoutDecisions)
  const status = reportsUnposted(sessionId) ? UNIVERSAL_TOOLS.filter(t => t.name === LATEST_STATUS_TOOL) : []
  const tickets = reportsTickets(sessionId) ? UNIVERSAL_TOOLS.filter(t => t.name === LINEAR_TICKET_TOOL) : []
  return [...(keepsPlan(sessionId) ? base.map(withPlan) : base), ...(usesModLegibilityReporter(sessionId) ? LEGIBILITY_TOOLS : []), ...status, ...tickets]
}

/** A tool as it was before decisions, for the one that says something of them: `kill_session`, less its note and its `drop_decisions`. */
function withoutDecisions(t: SessionTool): SessionTool {
  if (t.name !== 'kill_session') return t
  const props = (t.inputSchema as { properties?: Record<string, unknown> }).properties ?? {}
  const kept = Object.fromEntries(Object.entries(props).filter(([k]) => !(k in KILL_DROP_DECISIONS)))
  return { ...t, description: t.description.replace(KILL_DECISIONS_NOTE, ''), inputSchema: { ...t.inputSchema, properties: kept } }
}

function toolsOf(sessionId: string): SessionTool[] {
  if (sessionId === 'main') {
    return computeToolsForSession('master_orchestrator', new Set<Capability>(['main_handoff']))
  }
  const info = registry.get(sessionId)
  if (isWriteConfinedSession(sessionId)) return computeToolsForSession(info?.sessionType ?? 'thread_owner', new Set(), { descriptions: info?.toolDescriptions, inputSchemas: info?.toolInputSchemas }).filter(t => CONFINED_TOOLS.has(t.name))
  if (isRestrictedSession(sessionId)) {
    const tools = computeToolsForSession('restricted', new Set(), { descriptions: info?.toolDescriptions, inputSchemas: info?.toolInputSchemas })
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
  )
}

/** O(1) name-only check — avoids rebuilding the full tool list on every tool_call. */
export function isToolAllowed(sessionId: string, toolName: string): boolean {
  if (LEGIBILITY_TOOL_NAMES.has(toolName)) return usesModLegibilityReporter(sessionId)
  if (toolName === LATEST_STATUS_TOOL) return reportsUnposted(sessionId)
  if (toolName === LINEAR_TICKET_TOOL) return reportsTickets(sessionId)
  if (DECISION_TOOL_NAMES.has(toolName) && !decisionsEnabled()) return false
  if (sessionId === 'main') {
    return BASE_TOOLS.master_orchestrator.has(toolName) || ALL_CAPABILITY_TOOLS.main_handoff.has(toolName)
  }
  // Before the registry lookup: a restricted caller whose record is missing must not be handed thread_owner's tools.
  if (isRestrictedSession(sessionId)) return BASE_TOOLS.restricted.has(toolName)
  if (isWriteConfinedSession(sessionId)) return CONFINED_TOOLS.has(toolName)
  const info = registry.get(sessionId)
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
  if (isWriteConfinedSession(sessionId)) return `${name} is not available to a write-confined session: it runs on the operator's account, so it has no tool that starts, lists, reads, messages or ends another session. It has ${[...CONFINED_TOOLS].join(', ')}, each only in its own conversation (set_description and set_progress on itself)`
  return isRestrictedSession(sessionId)
    ? `${name} is not available to a restricted session: it has set_description and set_progress (on itself) and, each only in its own conversation, ${[...BASE_TOOLS.restricted].filter(t => t !== 'set_description' && t !== 'set_progress' && (hasSendsTo || t !== 'send_to_thread')).join(', ')}`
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
