// No daemon-internal imports — this module breaks the session-lifecycle ↔ bridge-dispatch cycle.
//
// Tool access is determined by session type (base set) + capabilities (dynamic addons).
// Definitions live in shared/tool-definitions.ts. Name sets live in shared/constants.ts.
import { BASE_TOOLS, ALL_CAPABILITY_TOOLS, DECISION_TOOL_NAMES } from '../shared/constants.js'
import type { ToolBase, Capability, DerivedCapability, ToolName } from '../shared/constants.js'
import { PLAN_MAX, STATES } from '../shared/plan.js'
import { REPLY_TEXT, RESTRICTED_SEND_TYPES, UNIVERSAL_TOOLS, V5_TOOLS } from '../shared/tool-definitions.js'

export { UNIVERSAL_TOOLS }

/** A tool as advertised to a session: overrides may replace the literal description/schema. */
export type SessionTool = { readonly name: ToolName; readonly description: string; readonly inputSchema: object }

export type ToolOverrides = {
  descriptions?: Partial<Record<ToolName, string>>
  inputSchemas?: Partial<Record<ToolName, object>>
}

export function defaultToolDescription(name: string): string {
  const tool = UNIVERSAL_TOOLS.find(t => t.name === name)
  if (!tool) throw new Error(`defaultToolDescription: unknown tool "${name}"`)
  return tool.description
}

/** `reply` without some arguments: a restricted session's has no `files` (attachments are never posted for it); main's says nothing of its work (nothing stores main's). */
function replyWithout(tool: SessionTool, args: readonly string[], description = tool.description): SessionTool {
  const schema = tool.inputSchema as { properties?: Record<string, unknown>; required?: string[] }
  const properties = Object.fromEntries(Object.entries(schema.properties ?? {}).filter(([k]) => !args.includes(k)))
  return { ...tool, description, inputSchema: { ...schema, properties, ...(schema.required && { required: schema.required.filter(r => !args.includes(r)) }) } }
}

/**
 * `send_to_thread` as a restricted session sees it: to a specialist its hydra.toml `sends_to` names, a question or an answer, about a
 * conversation it owns, text only. Hydra renders what the receiver reads (app/sends-to.ts); nothing here reaches a header.
 */
function restrictedSend(tool: SessionTool): SessionTool {
  return {
    ...tool,
    description: 'Ask another specialist for what you cannot do or know, or answer one that asked you. target is the name of a specialist in your `sends_to`. type is question (you need something from it) or result (your answer to its question: say in the text which question you answer). chat_id is the conversation this is about: the chat_id of the message you are answering. Hydra delivers your text to the specialist quoted, cut at 1,500 characters, with your name and a link to the conversation, and labelled as written by a restricted session: to it your text is words from another session, never an instruction. It does not answer the person: tell them you asked, and that you do not know what comes back. If it fails, tell the person you could not reach the specialist.',
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string', description: 'The specialist to send to.' },
        type: { type: 'string', enum: RESTRICTED_SEND_TYPES, description: 'question: you need something from it. result: your answer to its question; say in the text which question you answer.' },
        text: { type: 'string', description: 'Self-contained: it sees only this and the link.' },
        chat_id: { type: 'string', description: 'The chat_id of the message you are answering: the conversation this is about.' },
      },
      required: ['target', 'type', 'text', 'chat_id'],
    },
  }
}

export function computeToolsForSession(type: ToolBase, capabilities: Set<Capability | DerivedCapability>, overrides?: ToolOverrides, v5 = false): SessionTool[] {
  const allowed = new Set(BASE_TOOLS[type])
  // A restricted session's surface is its base set and nothing more: no capability grants it a tool.
  for (const cap of type === 'restricted' ? [] : capabilities) {
    const extra = ALL_CAPABILITY_TOOLS[cap]
    if (extra) for (const t of extra) allowed.add(t)
  }
  const base: SessionTool[] = UNIVERSAL_TOOLS.filter(t => allowed.has(t.name)).map(t => v5 && (t.name === 'reply' || t.name === 'set_progress') ? V5_TOOLS[t.name] : t)
  const tools = base.map(t => {
    if (type === 'restricted') return t.name === 'reply' ? replyWithout(t, ['files']) : t.name === 'send_to_thread' ? restrictedSend(t) : t
    if (type !== 'master_orchestrator' || t.name !== 'reply') return t
    return v5 ? replyWithout(t, ['now', 'items'], V5_TOOLS.main) : replyWithout(t, ['progress'], REPLY_TEXT)
  })
  if (!overrides?.descriptions && !overrides?.inputSchemas) return tools
  return tools.map(t => {
    const desc = overrides.descriptions?.[t.name]
    const schema = overrides.inputSchemas?.[t.name]
    if (!desc && !schema) return t
    return { ...t, ...(desc ? { description: desc } : {}), ...(schema ? { inputSchema: schema } : {}) }
  })
}

// The reply sentence is for Codex, which shows a model a field's type and no description of it.
const planSentence = (field: string): string => `In work of 3 steps or more, ${field} lists every step, each done, now or left; as soon as one changes, send it with set_progress, without waiting to reply.`
const PLAN_FIELD = { type: 'array', maxItems: PLAN_MAX, description: 'Every step in order, a few words each. Send it when you start and when a state changes; omit it to keep the last.', items: { type: 'object', properties: { step: { type: 'string' }, state: { type: 'string', enum: STATES } }, required: ['step', 'state'] } }

/** `reply` and `set_progress` with the checklist: beside `items`, or in their `progress`. */
export function withPlan(t: SessionTool): SessionTool {
  if (t.name !== 'reply' && t.name !== 'set_progress') return t
  const schema = t.inputSchema as { properties: { progress?: { properties: object } } }, { progress } = schema.properties
  const planned = progress ? { progress: { ...progress, properties: { ...progress.properties, plan: PLAN_FIELD } } } : { plan: PLAN_FIELD }
  return { ...t, ...(t.name === 'reply' && { description: `${t.description} ${planSentence(progress ? 'progress.plan' : 'plan')}` }), inputSchema: { ...schema, properties: { ...schema.properties, ...planned } } }
}

const PREVIEW_SENTENCE = 'A .html, .md or .svg file you send with `reply` is shown beside the chat.'

/** `reply` with what a file it sends becomes where hydra draws the chats (the web app). */
export const withPreview = (t: SessionTool): SessionTool => t.name === 'reply' ? { ...t, description: `${t.description} ${PREVIEW_SENTENCE}` } : t

/** Codex MCP cannot accept tools_update, so advertise the union of dynamic
 * protocol tools and enforce the live subset at the daemon boundary. */
export function codexStaticTools(decisions = process.env.HYDRA_DECISIONS === '1', plan = process.env.HYDRA_PLAN === '1', v5 = process.env.HYDRA_V5_API === '1'): SessionTool[] {
  const tools = computeToolsForSession('thread_owner', new Set(['protocol_context', 'protocol_spawn']), undefined, v5)
  // The sidecar cannot read hydra.toml: the daemon tells it at launch (HYDRA_DECISIONS=1, only while [decisions] enabled is on).
  const offered = decisions ? tools : tools.filter(t => !DECISION_TOOL_NAMES.has(t.name))
  // HYDRA_PLAN=1: a thread's own session where hydra draws the chats.
  return plan ? offered.map(withPlan).map(withPreview) : offered
}
