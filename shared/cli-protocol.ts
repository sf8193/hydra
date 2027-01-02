// Shared wire protocol for CLI ↔ daemon requests over the Unix domain socket.
// Pure Tier-0 module: types and runtime parsers only, no I/O.

import { DELIVER_WORD, type DeliverWord } from './exit-codes.js'
import type { Hold } from './holds.js'
import type { ThreadItem } from './items.js'
import type { Wait } from './waits.js'
import type { AdoptedWorktree, SessionWorktree } from './host-protocol.js'

// ---------------------------------------------------------------------------
// Per-command parameter types
// ---------------------------------------------------------------------------

export type CLISpawnParams = {
  specialist?: string
  prompt?: string
  initiator?: string
  idempotencyKey?: string
  channel?: string
  message?: string
  ephemeral?: boolean
  idleTtl?: string
  forceWorktreeCleanup?: boolean
  quiet?: boolean
  model?: string
  /** Legacy self-reported caller id from older CLIs; preserved so cliCaller fails closed as unverified. */
  callerSessionId?: unknown
}

export type CLIListParams = {
  ended?: boolean
  /** Validated by endedWithinDays() in the daemon to preserve exact range/format error messages. */
  withinDays?: unknown
}

export type CLIStatusParams = {
  name?: string
  attach?: boolean
}

export type CLIKillParams = {
  name?: string
  destroy?: boolean
  /** Destroy even while the thread has decisions waiting on the operator: each is withdrawn and named. */
  dropDecisions?: boolean
  /** End the session and leave its worktrees on disk (`hydra move` hands them to the target). */
  keepWorktree?: boolean
  /** Legacy self-reported caller id from older CLIs; preserved so cliCaller fails closed as unverified. */
  callerSessionId?: unknown
}

/** `hydra move`, on the target daemon: resume a Claude conversation copied from another one (app/import-session.ts). */
export type CLIImportParams = {
  idempotencyKey?: string
  claudeSessionId?: string
  cwd?: string
  name?: string
  description?: string
  topic?: string
  model?: string
  /** A group id, null for none; absent: guessed. */
  group?: string | null
  fromPlatform?: string
  /** The chat ids it has had, the one it is moving from first. */
  formerThreadIds?: string[]
  /** Active thread holds carried over from the source thread (shared/holds.ts). */
  holds?: Hold[]
  /** The source thread's pending waits (shared/waits.ts). */
  waits?: Wait[]
  /** The source thread's items (shared/items.ts). */
  items?: ThreadItem[]
  worktree?: SessionWorktree
  adoptedWorktrees?: AdoptedWorktree[]
  /** Legacy self-reported caller id; preserved so cliCaller fails closed as unverified. */
  callerSessionId?: unknown
}

/** The exit code of an import refused because the target has the conversation, or an import of it still under way. */
export const EX_ALREADY_THERE = 2

/** `hydra move`, on the source daemon: hold the waits of a session's thread still while they are moved, or let them go on (app/waits.ts pauseWaits). */
export type CLIWaitsPauseParams = {
  name?: string
  paused?: boolean
}

export type CLIRelaunchParams = {
  name?: string
  /** Legacy self-reported caller id from older CLIs; preserved so cliCaller fails closed as unverified. */
  callerSessionId?: unknown
}

export type CLIDisownParams = {
  name?: string
  /** Legacy self-reported caller id from older CLIs; preserved so cliCaller fails closed as unverified. */
  callerSessionId?: unknown
}

export type CLIHealthParams = Record<string, never>

export type CLIClearKeyParams = {
  key?: string
}

export type CLICheckKeyParams = {
  key?: string
}

export type CLIDeliverParams = {
  /** A target (`main`, `specialist:<name>`, `thread:<id>`), or a Slack conversation (`slack:[<app>:]<channel>:<thread root ts>`): a keyed post into that thread. */
  to?: string
  conversation?: string
  /** With `conversation`: the name its own session opens under when it has none yet (a schedule's rendered `session_name`). */
  sessionName?: string
  thread?: string
  session?: string
  specialist?: string
  message?: string
  initiator?: string
  idempotencyKey?: string
  idempotencyTtl?: string
  queue?: boolean
  revive?: boolean
  /** To a conversation only: absolute paths of its files: pictures the message shows, any other file uploaded into the thread before it. */
  files?: string[]
  /** To a conversation only: the target the conversation is bound to once the post is in the thread (`operatorBind`). */
  bind?: string
  /** To a conversation only: the post is also sent to the channel (Slack's reply_broadcast). */
  broadcast?: boolean
}

/**
 * `hydra deliver --at`, `--cancel` and `--held`: a held post (connectors/slack/held.ts), as its own command, so a daemon that predates it refuses
 * it (`unknown command`) and never posts a held post at once. `hold`: `to`, `message`, `key`, `at` (ISO, with its zone), `notAfter`; `cancel`:
 * `key`; `list`: nothing.
 */
export type CLIHeldParams = {
  action?: string
  to?: string
  message?: string
  key?: string
  at?: string
  notAfter?: string
}

/**
 * A held post as the `held` command shows it, the fields a caller builds on (#1071): `state` is the caller's view (hydra's own in-between states
 * show as `scheduled`); `held_by` is who holds it until its time (`slack`: Slack does, so it posts while hydra is down); `post_at` in ISO; `ts`
 * once posted; `late_by` in whole minutes when hydra posted it late; `reason` when it expired, failed, or was cancelled unread.
 */
export type HeldEntry = {
  key: string
  state: 'scheduled' | 'posted' | 'cancelled' | 'expired' | 'failed'
  held_by: 'slack'
  channel: string
  thread_ts: string
  post_at: string
  ts?: string
  late_by?: number
  reason?: string
}

export type CLISpecialistParams = {
  action?: string
  name?: string
  thread?: string
  channel?: string
  kickoff?: string
  kickoffFile?: string
  model?: string
  idle?: string
}

export type CLIConversationsParams = {
  action?: string
  conversation?: string
  to?: string
  why?: string
}

/**
 * What `hydra deliver --to <conversation>` answers in `data` (connectors/slack/post-once.ts): the message in the
 * thread, its link, and whether it was found by its key (posted earlier) rather than posted now. `bound`: what `--bind` did.
 */
/** `broadcast`: the post is also in the channel (the CLI prints "also sent to the channel"); a CLI that asked for --broadcast and gets none fails. */
export type CLIConversationPost = { ts: string; permalink: string; reused: boolean; broadcast?: true; bound?: string }

/** What `hydra route` asks. The app lists are comma-separated apps, each `app:<id>`. */
export type CLIRouteParams = {
  person?: string
  place?: string
  bound?: string
  app?: string
  heardBy?: string
  mentioned?: string
  boundApp?: string
}

export type CLIWorktreesParams = Record<string, never>

export type CLIJobsRunParams = {
  name?: string
}

export type CLIJobsMarkDoneParams = {
  name?: string
}

export type CLIJobsSyncParams = Record<string, never>

/** `hydra config propose`: the whole proposed hydra.toml, and what it is for. */
export type CLIConfigProposeParams = {
  text?: string
  why?: string
  /** One of hydra.toml's `[operator_rules]` files, absolute: the file the text replaces. Absent: hydra.toml. */
  file?: string
  /** Comma-separated ids of the decision misses the edit answers; only with `file`. */
  cites?: string
  /** One of the caller's own waiting proposals, voided once this one reaches the operator. */
  replaces?: string
}

/** `hydra config void`: the id of a proposal the calling session made and the operator has not yet decided. */
export type CLIConfigVoidParams = { id?: string }

/** `hydra progress`: the caller session's own progress, as set_progress takes it. `sessionId` is the HYDRA_SESSION_ID the caller's environment holds: it must be the session its token proves, so no flag can name another. */
export type CLIProgressParams = {
  sessionId?: string
  progress?: unknown
}

export type CLICommandMap = {
  spawn: CLISpawnParams
  list: CLIListParams
  status: CLIStatusParams
  kill: CLIKillParams
  disown: CLIDisownParams
  import: CLIImportParams
  'waits-pause': CLIWaitsPauseParams
  relaunch: CLIRelaunchParams
  health: CLIHealthParams
  'clear-key': CLIClearKeyParams
  'check-key': CLICheckKeyParams
  deliver: CLIDeliverParams
  held: CLIHeldParams
  specialist: CLISpecialistParams
  conversations: CLIConversationsParams
  route: CLIRouteParams
  worktrees: CLIWorktreesParams
  'jobs-run': CLIJobsRunParams
  'jobs-mark-done': CLIJobsMarkDoneParams
  'jobs-sync': CLIJobsSyncParams
  'config-propose': CLIConfigProposeParams
  'config-void': CLIConfigVoidParams
  progress: CLIProgressParams
}

export type CLICommand = keyof CLICommandMap

export type CLIRequestFor<C extends CLICommand> = {
  type: 'cli'
  command: C
  id: string
  params: CLICommandMap[C]
  /** Who is calling, as the CLI says (shared/caller.ts); read by cliCaller, never believed as given. */
  caller?: unknown
}

export type CLIRequest = { [C in CLICommand]: CLIRequestFor<C> }[CLICommand]

// ---------------------------------------------------------------------------
// Response types
// ---------------------------------------------------------------------------

export type CLIResponse<T = unknown> = {
  type: 'cli-response'
  command: string
  id: string
  ok: boolean
  data?: T
  error?: string
  exitCode?: number
  /** deliver and held only: the one word the outcome means (shared/exit-codes.ts). */
  result?: DeliverWord
}

/** Minimal response shape accepted by output formatters and CLI test doubles. */
export type CLIResponseView = Pick<CLIResponse, 'ok' | 'data' | 'error' | 'exitCode' | 'result'> & {
  type?: 'cli-response'
  command?: string
  id?: string
}

// ---------------------------------------------------------------------------
// Runtime validation helpers
// ---------------------------------------------------------------------------

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

type FieldKind = 'string' | 'boolean' | 'unknown'
type FieldSpec = Record<string, FieldKind>

type FieldKindFor<T> =
  [Exclude<T, undefined>] extends [string] ? 'string'
  : [Exclude<T, undefined>] extends [boolean] ? 'boolean'
  : 'unknown'

type CommandSpecs = {
  [C in CLICommand]: { [K in keyof Required<CLICommandMap[C]>]: FieldKindFor<CLICommandMap[C][K]> }
}

function parseParams(raw: Record<string, unknown>, spec: FieldSpec): { ok: true; params: Record<string, unknown> } | { ok: false; error: string } {
  const out: Record<string, unknown> = {}
  for (const [key, kind] of Object.entries(spec)) {
    const val = raw[key]
    if (val === undefined) continue
    if (kind === 'string') {
      if (typeof val !== 'string') return { ok: false, error: `invalid param "${key}": expected string` }
      out[key] = val
    } else if (kind === 'boolean') {
      if (typeof val !== 'boolean') return { ok: false, error: `invalid param "${key}": expected boolean` }
      out[key] = val
    } else {
      out[key] = val
    }
  }
  return { ok: true, params: out }
}

const COMMAND_SPECS: CommandSpecs = {
  spawn: {
    specialist: 'string',
    prompt: 'string',
    initiator: 'string',
    idempotencyKey: 'string',
    channel: 'string',
    message: 'string',
    ephemeral: 'boolean',
    idleTtl: 'string',
    forceWorktreeCleanup: 'boolean',
    quiet: 'boolean',
    model: 'string',
    callerSessionId: 'unknown',
  },
  list: {
    ended: 'boolean',
    withinDays: 'unknown',
  },
  status: {
    name: 'string',
    attach: 'boolean',
  },
  kill: {
    name: 'string',
    destroy: 'boolean',
    dropDecisions: 'boolean',
    keepWorktree: 'boolean',
    callerSessionId: 'unknown',
  },
  import: {
    idempotencyKey: 'string',
    claudeSessionId: 'string',
    cwd: 'string',
    name: 'string',
    description: 'string',
    topic: 'string',
    model: 'string',
    group: 'unknown',
    fromPlatform: 'string',
    formerThreadIds: 'unknown',
    holds: 'unknown',
    waits: 'unknown',
    items: 'unknown',
    worktree: 'unknown',
    adoptedWorktrees: 'unknown',
    callerSessionId: 'unknown',
  },
  'waits-pause': {
    name: 'string',
    paused: 'boolean',
  },
  disown: {
    name: 'string',
    callerSessionId: 'unknown',
  },
  relaunch: {
    name: 'string',
    callerSessionId: 'unknown',
  },
  health: {},
  'clear-key': { key: 'string' },
  'check-key': { key: 'string' },
  deliver: {
    to: 'string',
    conversation: 'string',
    sessionName: 'string',
    thread: 'string',
    session: 'string',
    specialist: 'string',
    message: 'string',
    initiator: 'string',
    idempotencyKey: 'string',
    idempotencyTtl: 'string',
    queue: 'boolean',
    revive: 'boolean',
    files: 'unknown',
    bind: 'string',
    broadcast: 'boolean',
  },
  held: {
    action: 'string',
    to: 'string',
    message: 'string',
    key: 'string',
    at: 'string',
    notAfter: 'string',
  },
  specialist: {
    action: 'string',
    name: 'string',
    thread: 'string',
    channel: 'string',
    kickoff: 'string',
    kickoffFile: 'string',
    model: 'string',
    idle: 'string',
  },
  conversations: {
    action: 'string',
    conversation: 'string',
    to: 'string',
    why: 'string',
  },
  route: {
    person: 'string',
    place: 'string',
    bound: 'string',
    app: 'string',
    heardBy: 'string',
    mentioned: 'string',
    boundApp: 'string',
  },
  worktrees: {},
  'jobs-run': { name: 'string' },
  'jobs-mark-done': { name: 'string' },
  'jobs-sync': {},
  'config-propose': { text: 'string', why: 'string', file: 'string', cites: 'string', replaces: 'string' },
  'config-void': { id: 'string' },
  progress: { sessionId: 'string', progress: 'unknown' },
}

const isWorktree = (v: unknown): boolean => isRecord(v) && [v.repo, v.path, v.branch].every(f => typeof f === 'string' && f !== '')

/** `import`'s params that are neither strings nor booleans. */
function importShapeError({ group, formerThreadIds, worktree, adoptedWorktrees }: Record<string, unknown>): string | undefined {
  if (group !== undefined && group !== null && typeof group !== 'string') return 'invalid param "group": expected string or null'
  if (formerThreadIds !== undefined && !(Array.isArray(formerThreadIds) && formerThreadIds.every(id => typeof id === 'string'))) return 'invalid param "formerThreadIds": expected a list of strings'
  if (worktree !== undefined && !isWorktree(worktree)) return 'invalid param "worktree": expected { repo, path, branch }'
  if (adoptedWorktrees !== undefined && !(Array.isArray(adoptedWorktrees) && adoptedWorktrees.every(w => isWorktree(w) && Number.isFinite((w as Record<string, unknown>).birthtimeMs)))) return 'invalid param "adoptedWorktrees": expected a list of { repo, path, branch, birthtimeMs }'
  return undefined
}

export type ParseCLIRequestResult =
  | { ok: true; request: CLIRequest }
  | { ok: false; command: string; id: string; error: string }

/**
 * Validate and narrow an untrusted CLI wire message into a discriminated CLIRequest.
 * Preserves exact existing error messages for missing/invalid params and unknown commands.
 */
export function parseCLIRequest(raw: unknown): ParseCLIRequestResult {
  if (!isRecord(raw)) {
    return { ok: false, command: '', id: '', error: 'request must be an object' }
  }
  const command = typeof raw.command === 'string' ? raw.command : ''
  const id = typeof raw.id === 'string' ? raw.id : ''
  if (raw.type !== 'cli') {
    return { ok: false, command, id, error: 'request type must be "cli"' }
  }
  if (!isRecord(raw.params)) {
    return { ok: false, command, id, error: 'params must be an object' }
  }
  if (!Object.hasOwn(COMMAND_SPECS, command)) {
    return { ok: false, command, id, error: `unknown command: ${command}` }
  }
  const cmd = command as CLICommand
  const parsed = parseParams(raw.params, COMMAND_SPECS[cmd])
  if (!parsed.ok) {
    return { ok: false, command: cmd, id, error: parsed.error }
  }
  const shape = cmd === 'import' ? importShapeError(parsed.params) : undefined
  if (shape) return { ok: false, command: cmd, id, error: shape }
  const request = {
    type: 'cli',
    command: cmd,
    id,
    params: parsed.params,
    ...(raw.caller !== undefined ? { caller: raw.caller } : {}),
  } as CLIRequest
  return { ok: true, request }
}

export type ParseCLIResponseResult =
  | { ok: true; response: CLIResponse }
  | { ok: false; error: string }

const DELIVER_WORDS: ReadonlySet<string> = new Set<string>(Object.values(DELIVER_WORD))

/** Validate an untrusted JSON object arriving at the CLI from the daemon socket. */
export function parseCLIResponse(raw: unknown): ParseCLIResponseResult {
  if (!isRecord(raw)) {
    return { ok: false, error: 'response must be an object' }
  }
  if (raw.type !== undefined && raw.type !== 'cli-response') {
    return { ok: false, error: 'response type must be "cli-response"' }
  }
  if (typeof raw.ok !== 'boolean') {
    return { ok: false, error: 'response ok must be a boolean' }
  }
  if (raw.command !== undefined && typeof raw.command !== 'string') {
    return { ok: false, error: 'response command must be a string' }
  }
  if (raw.id !== undefined && typeof raw.id !== 'string') {
    return { ok: false, error: 'response id must be a string' }
  }
  if (raw.error !== undefined && typeof raw.error !== 'string') {
    return { ok: false, error: 'response error must be a string' }
  }
  if (raw.exitCode !== undefined && (typeof raw.exitCode !== 'number' || !Number.isInteger(raw.exitCode))) {
    return { ok: false, error: 'response exitCode must be an integer' }
  }
  const result = typeof raw.result === 'string' && DELIVER_WORDS.has(raw.result)
    ? (raw.result as DeliverWord)
    : undefined
  return {
    ok: true,
    response: {
      type: 'cli-response',
      command: raw.command ?? '',
      id: raw.id ?? '',
      ok: raw.ok,
      ...(raw.data !== undefined ? { data: raw.data } : {}),
      ...(raw.error !== undefined ? { error: raw.error } : {}),
      ...(raw.exitCode !== undefined ? { exitCode: raw.exitCode } : {}),
      ...(result !== undefined ? { result } : {}),
    },
  }
}
