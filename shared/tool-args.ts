// Typed MCP tool argument shapes and runtime parser for daemon tool dispatch.
// Pure Tier-0 module: types and runtime parsers only, no I/O.

import type { ToolName } from './tool-definitions.js'
import { HOLD_TOOL } from './holds.js'
import { WAIT_TOOL } from './waits.js'
import type { OverviewHolder, ProgressOverview } from './home-board.js'
import { record } from './record.js'

/** What a posted reply's result says when its progress was refused: the session keeps the one it had. */
export const PROGRESS_IGNORED = 'progress ignored:'
/** A reply's progress, as the schema asks for it; app/progress.ts's parseProgress checks what the model really sent. */
export type ReplyProgress = { in_flight: string; next: string; needs_you: string[]; holder: OverviewHolder; next_url?: string; /** One of ACTS' pairs, read by readAct: anything else refuses the progress. */ act?: unknown; /** Where the case stands (shared/phases.ts): one phase or a list of two (one per track); anything else refuses the progress. */ phase?: unknown; /** ISO 8601 timestamp for when the session checks again. */ wait_until?: unknown; /** What the session is doing meanwhile (≤200 chars). */ meanwhile?: unknown; overview?: Omit<ProgressOverview, 'at'> | null; /** Explicit delta: add or update holds on this thread without replacing existing ones. */ add_holds?: unknown; /** Explicit delta: lift active holds by id with a required reason. */ lift_holds?: unknown; /** The web app's checklist (shared/plan.ts): omitted keeps the last. */ plan?: unknown }

// ---------------------------------------------------------------------------
// Per-tool argument types (one entry for every ToolName)
// Fields marked optional here where tool-definitions.ts lists them required
// mean the handler in app/bridge-dispatch.ts owns the domain refusal text.
// ---------------------------------------------------------------------------

/** What a session says of its work on the items API. Required by the schema, not here: a reply's is never a reason to refuse the post (app/own-record.ts sayItems). */
export type ItemsArgs = {
  /** What it is doing; null: nothing. */
  now?: string | null
  /** The changes to its items, each read by shared/items.ts applyItemDelta. */
  items?: unknown
  /** The web app's checklist (shared/plan.ts): omitted keeps the last. */
  plan?: unknown
}

export type ToolArgsMap = {
  reply: ItemsArgs & {
    chat_id: string
    text?: string
    reply_to?: string
    files?: string[]
    idempotency_key?: string
    broadcast?: boolean
    /** Required by the schema, not here: a missing or bad one is ignored (and the result says so), never a refused reply. `null`: keep what it last said. */
    progress?: ReplyProgress | null
  }
  react: {
    chat_id: string
    message_id: string
    emoji: string
    remove?: boolean
  }
  edit_message: {
    chat_id?: string
    /** Validated by amendInConversation (owns Slack-timestamp error) or Discord path. */
    message_id?: unknown
    /** Expanded and deleted before parseToolCall; kept here to reject non-string link values. */
    link?: string
    text?: string
  }
  delete_message: {
    chat_id?: string
    /** Validated by amendInConversation (owns Slack-timestamp error) or Discord path. */
    message_id?: unknown
    /** Expanded and deleted before parseToolCall; kept here to reject non-string link values. */
    link?: string
  }
  pin_message: {
    chat_id: string
    message_id: string
  }
  unpin_message: {
    chat_id: string
    message_id: string
  }
  download_attachment: {
    chat_id: string
    message_id: string
  }
  create_thread: {
    chat_id: string
    name: string
    message_id?: string
    text?: string
    auto_archive_minutes?: number
    files?: string[]
  }
  fetch_messages: {
    chat_id: string
    /** Validated by bridge-dispatch with its own bespoke message. */
    limit?: unknown
  }
  spawn_session: {
    topic: string
    chat_id?: string
    message_id?: string
    worktree?: string
    model?: string
    phase_budget?: string
    read_thread?: boolean | number
    fork_from?: string
    read_only?: boolean
  }
  list_sessions: {
    include_ended?: boolean
    /** Validated by endedWithinDays() with its own bespoke message. */
    ended_within_days?: unknown
  }
  send_to_thread: {
    target?: string
    type?: string
    text?: string
    files?: string[]
    visibility?: string
    summary?: string
    /** Passed by restricted callers (engines/bridge-tools.ts restrictedSend). */
    chat_id?: string
  }
  peek_session: {
    name?: string
    lines?: number
  }
  review_session: {
    name?: string
    rounds?: number
    topic?: string
    model?: string
    modifiers?: string[]
    answer?: string
  }
  kill_session: {
    session_id?: string
    thread_id?: string
    destroy?: boolean
    drop_decisions?: boolean
  }
  disown_session: {
    name?: string
  }
  set_description: {
    session_id?: string
    description?: string
  }
  set_progress: ItemsArgs & {
    /** Required by the schema, not here: parseProgress says what is wrong with a missing or bad one. */
    progress?: ReplyProgress | null
  }
  decision: {
    kind?: string
    question: string
    options: string[]
    pick: string
    case?: string
    topic?: string
    rule?: string
    context?: string
    token?: string
    expires_in?: string
  }
  answer_decision: {
    id: string
    choice: string
    message_id: string
  }
  void_decision: {
    id: string
    reason: string
  }
  act_and_report: {
    did: string
    rule?: string
    context?: string
    token?: string
  }
  handoff: {
    path?: string
  }
  ask_predecessor: {
    question?: string
  }
  watch_pr: {
    pr_url?: string
    chat_id?: string
    notify_green?: boolean
    wake_on?: string[]
  }
  unwatch_pr: {
    pr_url: string
  }
  [WAIT_TOOL]: {
    in_minutes?: number
    at?: string
    why?: string
    note?: string
    cancel?: string
  }
  [HOLD_TOOL]: {
    dont?: string
    until?: string
    /** "you", "me" or a name. */
    by?: string
    key?: string
    lift?: string
    reason?: string
  }
  bind_session: {
    chat_id: string
    session?: string
    unbind?: boolean
  }
  adopt_worktree: {
    path: string
  }
  report_linear_ticket: {
    url: string
    title: string
    status?: string
  }
  report_github_post: {
    since: string
    done?: boolean
    urls?: string[]
    /** PR numbers the call named without a repository; checked in reportGithubPost. */
    pr_numbers?: unknown
    unlinked?: boolean
  }
  bind_conversation: {
    conversation?: unknown
    target?: unknown
    why?: unknown
  }
  unbind_conversation: {
    conversation?: unknown
    why?: unknown
  }
  list_watches: {
    all?: boolean
  }
  advance: {
    content?: string
    verdict?: string
  }
  extend_phase: {
    reason?: string
    /** Coerced via Number(minutes) || 5 in bridge-dispatch. */
    minutes?: unknown
  }
  report_usage: {
    /** Observer payload: malformed entries are dropped by parseRateLimits, never rejected. */
    rate_limits?: unknown
  }
  report_legibility_gate: {
    tool: string
    audience: string
    layer?: number
    rules_fired: string[]
    hard_rules_fired: string[]
    soft_rules_fired: string[]
    len_before: number
    first_line_before: string
    text_before?: string
    passed: boolean
    len_after?: number
    first_line_after?: string
    text_after?: string
    changed?: boolean
  }
  take_standards: {
    claude_session_id: string
    tool_name: string
  }
}

// Compile-time guard: ToolArgsMap keys must exactly match ToolName.
type _AssertExactToolNames = Exclude<ToolName, keyof ToolArgsMap> | Exclude<keyof ToolArgsMap, ToolName>
const _EXACT_TOOL_NAMES: _AssertExactToolNames extends never ? true : never = true
void _EXACT_TOOL_NAMES

export type ParsedToolCall = { [N in ToolName]: { name: N; args: ToolArgsMap[N] } }[ToolName]

// ---------------------------------------------------------------------------
// Compiler-enforced runtime specs (cannot drift from ToolArgsMap)
// ---------------------------------------------------------------------------

// 'unknown|null': any value, and an explicit null is kept (every other kind reads null as not sent).
type ArgKind = 'string' | 'number' | 'boolean' | 'string[]' | 'boolean|number' | 'unknown' | 'unknown|null'
type FieldRule = ArgKind | { readonly kind: ArgKind; readonly required: true }

type ArgKindFor<T> =
  unknown extends T ? 'unknown' | 'unknown|null'
  : null extends T ? 'unknown|null'
  : [Exclude<T, undefined>] extends [string] ? 'string'
  : [Exclude<T, undefined>] extends [number] ? 'number'
  : [Exclude<T, undefined>] extends [boolean] ? 'boolean'
  : [Exclude<T, undefined>] extends [string[]] ? 'string[]'
  : [Exclude<T, undefined>] extends [boolean | number] ? 'boolean|number'
  : 'unknown'

type FieldRuleFor<T, K extends keyof T> =
  undefined extends T[K]
    ? ArgKindFor<T[K]>
    : { readonly kind: ArgKindFor<T[K]>; readonly required: true }

type ToolArgSpecs = {
  [N in ToolName]: { [K in keyof Required<ToolArgsMap[N]>]: FieldRuleFor<ToolArgsMap[N], K> }
}

const ITEMS_ARGS = { now: 'unknown|null', items: 'unknown|null', plan: 'unknown|null' } as const

const TOOL_ARG_SPECS: ToolArgSpecs = {
  reply: {
    chat_id: { kind: 'string', required: true },
    text: 'string',
    reply_to: 'string',
    files: 'string[]',
    idempotency_key: 'string',
    broadcast: 'boolean',
    progress: 'unknown|null',
    ...ITEMS_ARGS,
  },
  react: {
    chat_id: { kind: 'string', required: true },
    message_id: { kind: 'string', required: true },
    emoji: { kind: 'string', required: true },
    remove: 'boolean',
  },
  edit_message: {
    chat_id: 'string',
    message_id: 'unknown',
    link: 'string',
    text: 'string',
  },
  delete_message: {
    chat_id: 'string',
    message_id: 'unknown',
    link: 'string',
  },
  pin_message: {
    chat_id: { kind: 'string', required: true },
    message_id: { kind: 'string', required: true },
  },
  unpin_message: {
    chat_id: { kind: 'string', required: true },
    message_id: { kind: 'string', required: true },
  },
  download_attachment: {
    chat_id: { kind: 'string', required: true },
    message_id: { kind: 'string', required: true },
  },
  create_thread: {
    chat_id: { kind: 'string', required: true },
    name: { kind: 'string', required: true },
    message_id: 'string',
    text: 'string',
    auto_archive_minutes: 'number',
    files: 'string[]',
  },
  fetch_messages: {
    chat_id: { kind: 'string', required: true },
    limit: 'unknown',
  },
  spawn_session: {
    topic: { kind: 'string', required: true },
    chat_id: 'string',
    message_id: 'string',
    worktree: 'string',
    model: 'string',
    phase_budget: 'string',
    read_thread: 'boolean|number',
    fork_from: 'string',
    read_only: 'boolean',
  },
  list_sessions: {
    include_ended: 'boolean',
    ended_within_days: 'unknown',
  },
  send_to_thread: {
    target: 'string',
    type: 'string',
    text: 'string',
    files: 'string[]',
    visibility: 'string',
    summary: 'string',
    chat_id: 'string',
  },
  peek_session: {
    name: 'string',
    lines: 'number',
  },
  review_session: {
    name: 'string',
    rounds: 'number',
    topic: 'string',
    model: 'string',
    modifiers: 'string[]',
    answer: 'string',
  },
  kill_session: {
    session_id: 'string',
    thread_id: 'string',
    destroy: 'boolean',
    drop_decisions: 'boolean',
  },
  disown_session: {
    name: 'string',
  },
  set_description: {
    session_id: 'string',
    description: 'string',
  },
  set_progress: {
    progress: 'unknown|null',
    ...ITEMS_ARGS,
  },
  decision: {
    kind: 'string',
    question: { kind: 'string', required: true },
    options: { kind: 'string[]', required: true },
    pick: { kind: 'string', required: true },
    case: 'string',
    topic: 'string',
    rule: 'string',
    context: 'string',
    token: 'string',
    expires_in: 'string',
  },
  answer_decision: {
    id: { kind: 'string', required: true },
    choice: { kind: 'string', required: true },
    message_id: { kind: 'string', required: true },
  },
  void_decision: {
    id: { kind: 'string', required: true },
    reason: { kind: 'string', required: true },
  },
  act_and_report: {
    did: { kind: 'string', required: true },
    rule: 'string',
    context: 'string',
    token: 'string',
  },
  handoff: {
    path: 'string',
  },
  ask_predecessor: {
    question: 'string',
  },
  watch_pr: {
    pr_url: 'string',
    chat_id: 'string',
    notify_green: 'boolean',
    wake_on: 'string[]',
  },
  unwatch_pr: {
    pr_url: { kind: 'string', required: true },
  },
  [WAIT_TOOL]: {
    in_minutes: 'number',
    at: 'string',
    why: 'string',
    note: 'string',
    cancel: 'string',
  },
  [HOLD_TOOL]: {
    dont: 'string',
    until: 'string',
    by: 'string',
    key: 'string',
    lift: 'string',
    reason: 'string',
  },
  bind_session: {
    chat_id: { kind: 'string', required: true },
    session: 'string',
    unbind: 'boolean',
  },
  adopt_worktree: {
    path: { kind: 'string', required: true },
  },
  report_linear_ticket: {
    url: { kind: 'string', required: true },
    title: { kind: 'string', required: true },
    status: 'string',
  },
  report_github_post: {
    since: { kind: 'string', required: true },
    done: 'boolean',
    urls: 'string[]',
    pr_numbers: 'unknown',
    unlinked: 'boolean',
  },
  bind_conversation: {
    conversation: 'unknown',
    target: 'unknown',
    why: 'unknown',
  },
  unbind_conversation: {
    conversation: 'unknown',
    why: 'unknown',
  },
  list_watches: {
    all: 'boolean',
  },
  advance: {
    content: 'string',
    verdict: 'string',
  },
  extend_phase: {
    reason: 'string',
    minutes: 'unknown',
  },
  report_usage: {
    rate_limits: 'unknown',
  },
  report_legibility_gate: {
    tool: { kind: 'string', required: true },
    audience: { kind: 'string', required: true },
    layer: 'number',
    rules_fired: { kind: 'string[]', required: true },
    hard_rules_fired: { kind: 'string[]', required: true },
    soft_rules_fired: { kind: 'string[]', required: true },
    len_before: { kind: 'number', required: true },
    first_line_before: { kind: 'string', required: true },
    text_before: 'string',
    passed: { kind: 'boolean', required: true },
    len_after: 'number',
    first_line_after: 'string',
    text_after: 'string',
    changed: 'boolean',
  },
  take_standards: {
    claude_session_id: { kind: 'string', required: true },
    tool_name: { kind: 'string', required: true },
  },
}

function matchesKind(val: unknown, kind: ArgKind): boolean {
  switch (kind) {
    case 'string':
      return typeof val === 'string'
    case 'number':
      return typeof val === 'number' && Number.isFinite(val)
    case 'boolean':
      return typeof val === 'boolean'
    case 'string[]':
      return Array.isArray(val) && val.every(item => typeof item === 'string')
    case 'boolean|number':
      return typeof val === 'boolean' || (typeof val === 'number' && Number.isFinite(val))
    case 'unknown':
    case 'unknown|null':
      return true
  }
}

/** Argument names a tool used to take, by tool: still read, as the current name, until no running session sends them. */
const RENAMED_ARGS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  fetch_messages: { channel: 'chat_id' },
}

/**
 * `args` with each old argument name read as its current one (the current name wins when both are sent; a null current name counts as not sent, as parseToolCall counts it).
 * Pure apart from `onRenamed`; call before any check that reads an argument by name. `onRenamed` is told each old name that was sent, so the caller can log it and see when the row can go.
 */
export function currentArgNames(name: string, args: Record<string, unknown>, onRenamed?: (old: string) => void): Record<string, unknown> {
  const renamed = RENAMED_ARGS[name]
  if (!renamed) return args
  const out = { ...args }
  for (const [old, current] of Object.entries(renamed)) {
    if (!(old in out)) continue
    onRenamed?.(old)
    if (out[current] == null) out[current] = out[old]
    delete out[old]
  }
  return out
}

/** Whether a call speaks by `now` and `items`, not by `progress`. */
export const saysItems = (args: ItemsArgs): boolean => args.now !== undefined || args.items !== undefined || args.plan !== undefined

/** The object `hydra progress` was given, as set_progress's arguments: those themselves, or a bare progress (which may have a `plan` of its own). */
export function progressArgs(raw: unknown): Record<string, unknown> {
  const o = record(raw)
  return o && ('now' in o || 'items' in o || 'progress' in o) ? o : { progress: raw }
}

export type ParseToolCallResult =
  | { ok: true; call: ParsedToolCall }
  | { ok: false; error: string; unknownTool?: true }

/** Validate and narrow a tool invocation's name and argument record once at dispatch. */
export function parseToolCall(name: string, rawArgs: Record<string, unknown>): ParseToolCallResult {
  if (!Object.hasOwn(TOOL_ARG_SPECS, name)) {
    return { ok: false, unknownTool: true, error: `unknown tool: ${name}` }
  }
  const toolName = name as ToolName
  const spec = TOOL_ARG_SPECS[toolName] as Record<string, FieldRule>
  // A null is refused too: the caller sent it. `undefined` is an optional key an object spread carried, never sent over JSON.
  const unknown = Object.keys(rawArgs).filter(key => rawArgs[key] !== undefined && !Object.hasOwn(spec, key))
  if (unknown.length) {
    const allowed = Object.keys(spec).join(', ')
    return { ok: false, error: `unknown argument${unknown.length > 1 ? 's' : ''} ${unknown.map(key => JSON.stringify(key)).join(', ')} for ${toolName}; expected: ${allowed}` }
  }
  if ((toolName === 'reply' || toolName === 'set_progress') && rawArgs.progress !== undefined && saysItems(rawArgs)) {
    return { ok: false, error: `${toolName}: send now and items (and plan), or progress, not both: nothing was done` }
  }
  const out: Record<string, unknown> = {}

  for (const [key, rule] of Object.entries(spec)) {
    const kind = typeof rule === 'string' ? rule : rule.kind
    const required = typeof rule !== 'string' && rule.required
    const val = rawArgs[key]
    if (val === undefined || (val === null && kind !== 'unknown|null')) {
      if (required) return { ok: false, error: `${key} is required` }
      continue
    }
    if (!matchesKind(val, kind)) {
      return { ok: false, error: `invalid argument "${key}": expected ${kind}` }
    }
    out[key] = val
  }

  return { ok: true, call: { name: toolName, args: out } as ParsedToolCall }
}
