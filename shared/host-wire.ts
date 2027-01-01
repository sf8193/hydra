// Versioned multiplexed WSS wire protocol between the daemon's `WsHostHub` (infra/host/ws-host.ts) and a far-side worker (`hydra host connect`, cli/host-connect.ts).
// Pure Tier-0 module: data types, validation tables, and non-throwing JSON encode/decode only (zero I/O).

import {
  MAX_CITED_RESOLVE_PATHS,
  type ClaudeLaunchAnswer, type ClaudeLaunchSpec, type HostTask, type HostTaskAnswer, type InteractAction, type PaneTarget, type PullAnswer, type PullRequest, type PutAnswer, type PutRequest, type Refused, type ScreenOpts, type SessionLiveness, type StartSpec, type StopOutcome,
  type WorktreeAnswer, type WorktreeOp,
} from './host-protocol.js'
import { MAX_ATTACHMENT_BYTES } from './constants.js'
import { GATEWAY_PLATFORMS } from './gateways/index.js'
import { isSafeClaudeSessionId, isValidBase64, isValidTranscriptGen, MAX_TRANSCRIPT_B64_CHARS, MAX_TRANSCRIPT_CHUNK_BYTES, type TranscriptCursor } from './transcript-wire.js'
export { CLAUDE_SESSION_ID_RE, DEFAULT_TRANSCRIPT_PULL_BYTES, isSafeClaudeSessionId, isValidBase64, MAX_TRANSCRIPT_B64_CHARS, MAX_TRANSCRIPT_CHUNK_BYTES, transcriptGenOf, type TranscriptCursor } from './transcript-wire.js'
import type { ProcStat, RemoteClaudeStatus, SystemPressure, VitalsSnapshot } from './vitals-types.js'

export const WIRE_VERSION = 1

/** Maximum WebSocket frame payload (36 MiB): accommodates a single 25 MiB attachment base64-encoded (~33.3 MiB) plus envelope overhead. */
export const MAX_WS_PAYLOAD_BYTES = 36 * 1024 * 1024
/** UTF-16 code-unit chunk size when splitting an oversized RPC frame (at most 30 MiB UTF-8, guaranteeing < 36 MiB frame ceiling). */
export const RPC_CHUNK_BYTES = 10 * 1024 * 1024
/** Maximum total reassembled RPC size: 10 × 25 MiB base64-encoded + 1 MiB envelope margin (matches prior `SSH_STDOUT_CAP`). */
export const MAX_RPC_REASSEMBLED_BYTES = Math.ceil(10 * MAX_ATTACHMENT_BYTES * 4 / 3) + 1024 * 1024

/** Pattern for daemon IDs embedded in remote Unix socket paths (`<farStateDir>/bridge-<daemonId>.sock`). */
export const DAEMON_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/

/** Application WebSocket close codes shared between `WsHostHub` and `hydra host connect`. */
export const WS_CLOSE_CODE = {
  UNAUTHORIZED: 4001,
  PROTOCOL_ERROR: 4002,
  IDENTITY_MISMATCH: 4003,
  OVERSIZED: 4008,
  SUPERSEDED: 4009,
} as const

/** Which machine and state dir answered, plus optional worker metadata reported at `hello`. */
export type HostIdentity = {
  hostname: string
  stateDir: string
  spawnCwd?: string
  claudeConfigDir?: string
  platform?: string
  hasOwnAuth?: boolean
}

/** What `snapshot` says as data: `VitalsSnapshot` without its derived readers (`snapshotFrom` rebuilds them), and who answered. */
export type WireSnapshot = HostIdentity & {
  procs?: [number, ProcStat][]
  roots?: [string, number][]
  pressure: SystemPressure
  claudeStatus?: Record<string, RemoteClaudeStatus>
}

export const snapshotToWire = (s: VitalsSnapshot, who: HostIdentity): WireSnapshot => ({
  ...who,
  procs: s.procs && [...s.procs],
  roots: s.roots && [...s.roots],
  pressure: s.pressure,
  // Never emit carried-over claudeStatus when roots failed; receiver owns cache preservation.
  ...(s.roots !== undefined && s.claudeStatus !== undefined && { claudeStatus: s.claudeStatus }),
})

/** The arguments of each op. `put` carries bytes in memory; they are base64 on the wire (`encodeBytes`). */
export type WireArgs = {
  snapshot: Record<string, never>
  start: StartSpec
  launch: ClaudeLaunchSpec
  stop: { tmuxName: string }
  clean_launch_files: { tmuxName: string; sessionId: string }
  screen: { target: PaneTarget; opts: ScreenOpts }
  interact: { target: PaneTarget; action: InteractAction }
  worktree: WorktreeOp
  put: PutRequest
  pull: PullRequest
  task: HostTask
}

export type WireOp = keyof WireArgs

/** The answer of each op, as the host method gives it. `interact` and `clean_launch_files` have none (null). */
export type WireValue = {
  snapshot: WireSnapshot
  start: SessionLiveness
  launch: ClaudeLaunchAnswer
  stop: StopOutcome
  clean_launch_files: null
  screen: string
  interact: null
  worktree: WorktreeAnswer[WorktreeOp['kind']]
  put: PutAnswer[PutRequest['kind']]
  pull: PullAnswer[PullRequest['kind']]
  task: HostTaskAnswer[HostTask['kind']]
}

/** The closed set of ops: a name outside it is refused before anything runs. */
const OPS: { [K in WireOp]: true } = { snapshot: true, start: true, launch: true, stop: true, clean_launch_files: true, screen: true, interact: true, worktree: true, put: true, pull: true, task: true }
export const isWireOp = (s: string): s is WireOp => Object.hasOwn(OPS, s)

export const encodeBytes = (b: Uint8Array): string => Buffer.from(b).toString('base64')
export const decodeBytes = (s: string): Uint8Array => new Uint8Array(Buffer.from(s, 'base64'))

type WireFile = { name: string; data: string }
const fileToWire = (f: { name: string; data: Uint8Array }): WireFile => ({ name: f.name, data: encodeBytes(f.data) })
const fileFromWire = (f: WireFile) => ({ name: f.name, data: decodeBytes(f.data) })
const filesToWire = (files: readonly { name: string; data: Uint8Array }[]): WireFile[] => files.map(fileToWire)
const filesFromWire = (files: readonly WireFile[]) => files.map(fileFromWire)

const asIs = <T>() => (j: unknown): T => j as T
const identity = (v: unknown): unknown => v

/** Converting between memory and JSON. Shape validation runs before these (`ARG_CHECKS`, `VALUE_CHECKS`). */
const argsToJson: { [K in WireOp]: (a: WireArgs[K]) => unknown } = {
  snapshot: identity, start: identity, launch: identity, stop: identity, clean_launch_files: identity, screen: identity, interact: identity, worktree: identity, pull: identity, task: identity,
  put: a => (a.kind === 'inbox_batch' ? { ...a, files: filesToWire(a.files) } : a),
}
const argsFromJson: { [K in WireOp]: (j: unknown) => WireArgs[K] } = {
  snapshot: asIs(), start: asIs(), launch: asIs(), stop: asIs(), clean_launch_files: asIs(), screen: asIs(), interact: asIs(), worktree: asIs(), pull: asIs(), task: asIs(),
  put: j => {
    const a = j as { kind: PutRequest['kind'] } & Record<string, unknown>
    return (a.kind === 'inbox_batch' ? { ...a, files: filesFromWire(a.files as WireFile[]) } : a) as unknown as PutRequest
  },
}
const valueToJson: { [K in WireOp]: (v: WireValue[K], kind?: string) => unknown } = {
  snapshot: identity, start: identity, launch: identity, stop: identity, clean_launch_files: identity, screen: identity, interact: identity, worktree: identity, put: identity, task: identity,
  pull: (v, kind) => {
    switch (kind) {
      case 'confined': return v.ok && 'files' in v ? { ...v, files: filesToWire(v.files) } : v
      case 'file': return v.ok && 'file' in v ? { ...v, file: fileToWire(v.file) } : v
      case 'transcript': return v.ok && 'bytes' in v ? { ok: true, offset: v.offset, nextOffset: v.nextOffset, bytes: encodeBytes(v.bytes), ...(v.gen !== undefined && { gen: v.gen }), ...(v.reset !== undefined && { reset: v.reset }), eof: v.eof } : v
      case 'cited_resolve':
      case 'cited_read':
      case 'diagnostics': return v
      default: throw new Error(`unknown pull kind: ${String(kind)}`)
    }
  },
}
const valueFromJson: { [K in WireOp]: (j: unknown, kind?: string) => WireValue[K] } = {
  snapshot: asIs(), start: asIs(), launch: asIs(), stop: asIs(), clean_launch_files: asIs(), screen: asIs(), interact: asIs(), worktree: asIs(), put: asIs(), task: asIs(),
  pull: (j, kind) => {
    switch (kind) {
      case 'confined': {
        const v = j as { ok: true; files: WireFile[] } | Refused
        return v.ok ? { ...v, files: filesFromWire(v.files) } : v
      }
      case 'file': {
        const v = j as { ok: true; file: WireFile } | Refused
        return v.ok ? { ...v, file: fileFromWire(v.file) } : v
      }
      case 'transcript': {
        const v = j as { ok: true; offset: number; nextOffset: number; bytes: string; gen?: string; reset?: boolean; eof: boolean } | Refused
        return v.ok ? { ok: true, offset: v.offset, nextOffset: v.nextOffset, bytes: decodeBytes(v.bytes), ...(v.gen !== undefined && { gen: v.gen }), ...(v.reset !== undefined && { reset: v.reset }), eof: v.eof } : v
      }
      case 'cited_resolve': return j as PullAnswer['cited_resolve']
      case 'cited_read': return j as PullAnswer['cited_read']
      case 'diagnostics': return j as PullAnswer['diagnostics']
      default: throw new Error(`unknown pull kind: ${String(kind)}`)
    }
  },
}

type Field = 'string' | 'number' | 'boolean' | 'array' | 'object' | 'strings' | 'files'
type Shape = Record<string, Field>
type Check = (v: unknown, kind?: string) => string | undefined
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const IS: Record<Field, (v: unknown) => boolean> = {
  string: v => typeof v === 'string',
  number: v => typeof v === 'number' && Number.isFinite(v),
  boolean: v => typeof v === 'boolean',
  array: Array.isArray,
  object: isObject,
  strings: v => Array.isArray(v) && v.every(x => typeof x === 'string'),
  files: v => Array.isArray(v) && v.every(f => isObject(f) && typeof f.name === 'string' && typeof f.data === 'string'),
}
const fields = (shape: Shape, mode: readonly string[] | 'open' = []): Check => v => {
  if (!isObject(v)) return 'is not an object'
  const named = new Set(Object.keys(shape).map(k => k.replace(/\?$/, '')))
  for (const k of Object.keys(shape)) {
    const name = k.replace(/\?$/, '')
    if (v[name] === undefined && k.endsWith('?')) continue
    if (!IS[shape[k]!](v[name])) return `${name} is ${k.endsWith('?') ? 'not' : 'missing or not'} a ${shape[k]}`
  }
  if (mode === 'open') return undefined
  const unknown = Object.keys(v).find(k => !named.has(k) && !mode.includes(k))
  return unknown && `${unknown} is not a field here`
}
const kinded = (shapes: Record<string, Shape>): Check => v => {
  if (!isObject(v)) return 'is not an object'
  const kind = v.kind
  if (typeof kind !== 'string' || !Object.hasOwn(shapes, kind)) return `kind ${String(kind)} is not one of ${Object.keys(shapes).join(', ')}`
  return fields(shapes[kind]!, ['kind'])(v)
}
const byKind = (checks: Record<string, Check>): Check => (v, kind) =>
  kind !== undefined && Object.hasOwn(checks, kind) ? checks[kind]!(v) : `has no check for kind ${String(kind)}`
const oneOf = (...allowed: string[]): Check => v => (typeof v === 'string' && allowed.includes(v) ? undefined : `${JSON.stringify(v)} is not one of ${allowed.join(', ')}`)
const field = (v: unknown, k: string): unknown => (isObject(v) ? v[k] : undefined)
const okOrRefused = (shape: Shape): Check => v =>
  field(v, 'ok') === true ? fields({ ok: 'boolean', ...shape }, 'open')(v) : field(v, 'ok') === false ? fields({ ok: 'boolean', reason: 'string' }, 'open')(v) : 'ok is not a boolean'

const isNonEmptyStr = (v: unknown): boolean => typeof v === 'string' && v.trim().length > 0
const isRootTuples = (v: unknown): boolean =>
  Array.isArray(v) && v.every(e => Array.isArray(e) && e.length === 2 && typeof e[0] === 'string' && typeof e[1] === 'number' && Number.isFinite(e[1]))
const isProcTuples = (v: unknown): boolean =>
  Array.isArray(v) && v.every(e => Array.isArray(e) && e.length === 2 && typeof e[0] === 'number' && Number.isFinite(e[0]) && isObject(e[1]))

const CLAUDE_LIVE_STATUS = fields({
  sessionId: 'string',
  status: 'string',
  'statusUpdatedAt?': 'number',
  'waitingFor?': 'string',
  'cwd?': 'string',
})

const CONTEXT_FOOTER = fields({ percent: 'number', shape: 'string' })
const REMOTE_CLAUDE_STATUS: Check = v => {
  const bad = fields({
    'claudeSessionId?': 'string',
    'status?': 'object',
    'windowActivitySec?': 'number',
    'contextPct?': 'number',
    'contextTokens?': 'number',
    'contextFooter?': 'object',
    'runningModel?': 'string',
  })(v)
  if (bad) return bad
  const st = field(v, 'status')
  if (st !== undefined) { const err = CLAUDE_LIVE_STATUS(st); if (err) return err }
  const ft = field(v, 'contextFooter')
  if (ft !== undefined) {
    const err = CONTEXT_FOOTER(ft) ?? oneOf('ctx', 'bar')(field(ft, 'shape'))
    if (err) return `contextFooter: ${err}`
  }
  return undefined
}

const checkClaudeStatusMap = (v: unknown): string | undefined => {
  if (v === undefined) return undefined
  if (!isObject(v)) return 'claudeStatus is not an object'
  for (const [name, entry] of Object.entries(v)) {
    const err = REMOTE_CLAUDE_STATUS(entry)
    if (err) return `claudeStatus.${name}: ${err}`
  }
  return undefined
}

const IDENTITY_CHECK: Check = v =>
  fields({
    hostname: 'string',
    stateDir: 'string',
    'spawnCwd?': 'string',
    'claudeConfigDir?': 'string',
    'platform?': 'string',
    'hasOwnAuth?': 'boolean',
  }, 'open')(v)
  ?? (!isNonEmptyStr(field(v, 'hostname')) ? 'hostname is empty'
    : !isNonEmptyStr(field(v, 'stateDir')) ? 'stateDir is empty'
      : undefined)

const SNAPSHOT_CHECK: Check = v =>
  fields({
    hostname: 'string',
    stateDir: 'string',
    pressure: 'object',
    'procs?': 'array',
    'roots?': 'array',
    'claudeStatus?': 'object',
  }, 'open')(v)
  ?? (!isNonEmptyStr(field(v, 'hostname')) ? 'hostname is empty'
    : !isNonEmptyStr(field(v, 'stateDir')) ? 'stateDir is empty'
      : (field(v, 'roots') !== undefined && !isRootTuples(field(v, 'roots'))) ? 'roots must be [string, number] tuples'
        : (field(v, 'procs') !== undefined && !isProcTuples(field(v, 'procs'))) ? 'procs must be [number, object] tuples'
          : checkClaudeStatusMap(field(v, 'claudeStatus')))

const TARGET = fields({ tmuxName: 'string', 'window?': 'string', 'exact?': 'boolean' })
const ACTION = kinded({ keys: { keys: 'strings' }, literal: { text: 'string', 'trailingKey?': 'string' }, paste: { text: 'string' }, interrupt: {} })
const SUBJECT = fields({
  tmuxName: 'string', sessionId: 'string', 'threadId?': 'string', 'engine?': 'string', 'claudeSessionId?': 'string', 'codexHomeName?': 'string',
  'sessionType?': 'string', 'policy?': 'object', 'worktree?': 'object', 'sessionMetadata?': 'object',
})
const SCREEN_OPTS = fields({ 'lines?': 'number', 'ansi?': 'boolean', 'joinWrapped?': 'boolean' })
const nested = (shape: Shape, checks: Record<string, Check>): Check => v => fields(shape)(v) ?? Object.keys(checks).map(k => checks[k]!(field(v, k))).find(r => r !== undefined)
const TASK = kinded({
  ask_fork: { claudeSessionId: 'string', cwd: 'string', question: 'string', 'model?': 'string', timeoutMs: 'number' },
  detect_pr: { cwd: 'string' },
  pre_handoff: { subject: 'object', 'letter?': 'string' },
  inspect_fork: { claudeSessionId: 'string', 'cwd?': 'string' },
  cut_fork: { from: 'string', at: 'string', cwd: 'string', 'model?': 'string' },
  drop_cut: { id: 'string' },
  stat: { path: 'string' },
})

const SAFE_FILE_PART_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/
/** True when `s` is safe as a single filename segment (no path separators, `..`, NUL, or leading dot/dash). */
export const isSafeFilePart = (s: unknown): s is string => typeof s === 'string' && SAFE_FILE_PART_RE.test(s) && !s.includes('..')

const isPositiveInt = (v: unknown): boolean => typeof v === 'number' && Number.isSafeInteger(v) && v > 0
const isNonNegativeInt = (v: unknown): boolean => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0
const CITED_FOLDERS = fields({ worktrees: 'strings', launches: 'strings' })
const WIRE_FILE = fields({ name: 'string', data: 'string' })
const isStringOrNullArray = (v: unknown): boolean => Array.isArray(v) && v.every(x => x === null || typeof x === 'string')
const BRIDGE_LIFE_EVENT = kinded({
  start: { ts: 'number', pid: 'number', ppid: 'number', sessionId: 'string' },
  wake: { ts: 'number', gapMs: 'number' },
  stdin: { ts: 'number', ppid: 'number', detail: 'string' },
  signal: { ts: 'number', ppid: 'number', detail: 'string' },
  error: { ts: 'number', detail: 'string' },
  exit: { ts: 'number', code: 'number' },
})
// `kinded` reads `.kind`; bridge-life events discriminate on `.ev`.
const checkBridgeLifeEvent: Check = v => {
  if (!isObject(v) || typeof v.ev !== 'string') return 'is not a bridge-life event'
  const { ev, ...rest } = v
  return BRIDGE_LIFE_EVENT({ ...rest, kind: ev })
}

const checkEach = (v: unknown, label: string, check: Check): string | undefined => {
  if (v === undefined) return undefined
  for (const item of v as unknown[]) {
    const err = check(item)
    if (err) return `${label} item ${err}`
  }
  return undefined
}
const SESSION_WORKTREE = fields({ repo: 'string', path: 'string', branch: 'string' })
const ADOPTED_WORKTREE = fields({ repo: 'string', path: 'string', branch: 'string', birthtimeMs: 'number' })
const WORKTREE_CLAIM: Check = v =>
  fields({ sessionName: 'string', 'ownPath?': 'string', 'cwd?': 'string', 'adopted?': 'array' })(v)
  ?? checkEach(field(v, 'adopted'), 'adopted', ADOPTED_WORKTREE)
const stringOrNull: Check = v => (v === null || typeof v === 'string' ? undefined : 'is not text or null')
const isKeptList = (v: unknown): boolean => Array.isArray(v) && v.every(e => isObject(e) && typeof e.path === 'string' && typeof e.reason === 'string')

const WORKTREE_OP = kinded({
  reattach: { repo: 'string', path: 'string', branch: 'string' },
  adopt: { path: 'string' },
  unpushed: { repo: 'string', branch: 'string' },
  audit: { items: 'array' },
  create: { repoName: 'string', 'spawnCwd?': 'string', branchName: 'string', dirSuffix: 'string', 'claims?': 'array' },
  destroy: { repo: 'string', path: 'string', branch: 'string', 'force?': 'boolean', 'keepBranch?': 'boolean' },
  remove_adopted: { worktree: 'object', usedBy: 'strings', 'force?': 'boolean' },
  clean_scratch: { claudeSessionIds: 'strings', 'force?': 'boolean', 'skipAdopted?': 'array' },
})
const WORKTREE_CHECK: Check = v => {
  const bad = WORKTREE_OP(v)
  if (bad) return bad
  const kind = field(v, 'kind')
  if (kind === 'create') return checkEach(field(v, 'claims'), 'claims', WORKTREE_CLAIM)
  if (kind === 'remove_adopted') return ADOPTED_WORKTREE(field(v, 'worktree'))
  // Each id is joined into a scratchpad path that is then cleaned.
  if (kind === 'clean_scratch') return checkEach(field(v, 'claudeSessionIds'), 'claudeSessionIds', id => (isSafeFilePart(id) ? undefined : 'must be a safe filename segment'))
    ?? checkEach(field(v, 'skipAdopted'), 'skipAdopted', ADOPTED_WORKTREE)
  return undefined
}

const checkFileKey: Check = v =>
  !isSafeFilePart(field(v, 'tmuxName')) ? 'tmuxName must be a safe filename segment'
    : !isSafeFilePart(field(v, 'sessionId')) ? 'sessionId must be a safe filename segment'
      : undefined

const LAUNCH_MODE = kinded({
  fresh: { 'assignedClaudeSessionId?': 'string', prompt: 'string' },
  fork: { forkFromClaudeSessionId: 'string', prompt: 'string' },
  resume: { resumeClaudeSessionId: 'string' },
})

const LAUNCH_SPEC: Check = v =>
  fields({
    tmuxName: 'string',
    sessionId: 'string',
    model: 'string',
    platform: 'string',
    mode: 'object',
    'threadId?': 'string',
    'sessionType?': 'string',
    'cwd?': 'string',
    'worktreePath?': 'string',
    'sessionToken?': 'string',
    'fallbackOAuthToken?': 'string',
    'decisionsEnabled?': 'boolean',
    'continued?': 'boolean',
    'ownTimers?': 'boolean',
    'disallowedTools?': 'strings',
    'tools?': 'strings',
  })(v) ?? checkFileKey(v) ?? oneOf(...GATEWAY_PLATFORMS)(field(v, 'platform')) ?? LAUNCH_MODE(field(v, 'mode'))

const LAUNCH_OK = okOrRefused({
  liveness: 'string',
  launchCwd: 'string',
  'spawnLogPath?': 'string',
  exitFilePath: 'string',
  stderrLogPath: 'string',
  debugLogPath: 'string',
  'claudeSessionId?': 'string',
  'signInVia?': 'string',
  'channelNote?': 'string',
})

/** Per op, why a request's args are refused, or undefined. Outside input crosses here before anything runs. */
const ARG_CHECKS: { [K in WireOp]: Check } = {
  snapshot: () => undefined,
  start: fields({ tmuxName: 'string', command: 'string' }),
  launch: LAUNCH_SPEC,
  stop: fields({ tmuxName: 'string' }),
  clean_launch_files: v => fields({ tmuxName: 'string', sessionId: 'string' })(v) ?? checkFileKey(v),
  screen: nested({ target: 'object', opts: 'object' }, { target: TARGET, opts: SCREEN_OPTS }),
  interact: nested({ target: 'object', action: 'object' }, { target: TARGET, action: ACTION }),
  worktree: WORKTREE_CHECK,
  put: kinded({ inbox_batch: { target: 'object', files: 'files' }, text_file: { text: 'string', from: 'string', to: 'string' } }),
  pull: v => {
    const bad = kinded({
      confined: { policy: 'object', files: 'array', maxFiles: 'number' },
      file: { path: 'string', maxBytes: 'number' },
      cited_resolve: { folders: 'object', paths: 'strings' },
      cited_read: { folders: 'object', path: 'string' },
      transcript: { claudeSessionId: 'string', offset: 'number', 'expectedGen?': 'string', 'maxBytes?': 'number' },
      diagnostics: {
        sessionId: 'string',
        'pid?': 'number',
        'unlinkDeadBridgeLife?': 'boolean',
        'spawnLogPath?': 'string',
        'exitFilePath?': 'string',
        'stderrLogPath?': 'string',
        'debugLogPath?': 'string',
      },
    })(v)
    if (bad) return bad
    const kind = field(v, 'kind')
    if (kind === 'file') {
      if (!isNonEmptyStr(field(v, 'path'))) return 'path is empty'
      if (!isPositiveInt(field(v, 'maxBytes'))) return 'maxBytes must be a positive integer'
    } else if (kind === 'cited_resolve' || kind === 'cited_read') {
      const folderErr = CITED_FOLDERS(field(v, 'folders'))
      if (folderErr) return `folders: ${folderErr}`
      if (kind === 'cited_resolve' && (field(v, 'paths') as string[]).length > MAX_CITED_RESOLVE_PATHS) return `paths exceeds ${MAX_CITED_RESOLVE_PATHS}`
    } else if (kind === 'transcript') {
      if (!isSafeClaudeSessionId(field(v, 'claudeSessionId'))) return 'claudeSessionId is invalid'
      if (!isNonNegativeInt(field(v, 'offset'))) return 'offset must be a non-negative integer'
      const expectedGen = field(v, 'expectedGen')
      if (expectedGen !== undefined && !isValidTranscriptGen(expectedGen)) return 'expectedGen is invalid'
      const maxBytes = field(v, 'maxBytes')
      if (maxBytes !== undefined && (!isPositiveInt(maxBytes) || (maxBytes as number) > MAX_TRANSCRIPT_CHUNK_BYTES)) return `maxBytes must be 1..${MAX_TRANSCRIPT_CHUNK_BYTES}`
    } else if (kind === 'diagnostics') {
      const pid = field(v, 'pid')
      if (pid !== undefined && !isPositiveInt(pid)) return 'pid must be a positive integer'
    }
    return undefined
  },
  task: v => TASK(v) ?? (field(v, 'kind') === 'pre_handoff' ? SUBJECT(field(v, 'subject')) : undefined),
}

/** Per op, why an answer value is refused, or undefined. */
const VALUE_CHECKS: { [K in WireOp]: Check } = {
  snapshot: SNAPSHOT_CHECK,
  start: oneOf('alive', 'dead', 'unreachable'),
  launch: v => {
    const bad = LAUNCH_OK(v)
    if (bad || field(v, 'ok') !== true) return bad
    const liv = oneOf('alive', 'dead', 'unreachable')(field(v, 'liveness'))
    if (liv) return `liveness ${liv}`
    const via = field(v, 'signInVia')
    return via !== undefined ? oneOf('login', 'fallback', 'api-key')(via) : undefined
  },
  stop: oneOf('stopped', 'unreachable', 'still running'),
  clean_launch_files: v => (v === null ? undefined : 'is not null'),
  screen: v => (typeof v === 'string' ? undefined : 'is not text'),
  interact: v => (v === null ? undefined : 'is not null'),
  worktree: byKind({
    reattach: oneOf('present', 'attached', 'branch-gone', 'failed'),
    adopt: okOrRefused({ worktree: 'object' }),
    unpushed: v => (typeof v === 'number' && Number.isFinite(v) ? undefined : 'is not a number'),
    audit: v => (isStringOrNullArray(v) ? undefined : 'is not a list of text or null'),
    create: v => {
      const bad = okOrRefused({ worktree: 'object' })(v)
      return bad || field(v, 'ok') !== true ? bad : SESSION_WORKTREE(field(v, 'worktree'))
    },
    destroy: stringOrNull,
    remove_adopted: stringOrNull,
    clean_scratch: v => {
      const bad = fields({ removed: 'strings', kept: 'array' }, 'open')(v)
      return bad ?? (!isKeptList(field(v, 'kept')) ? 'kept must be {path, reason} entries' : undefined)
    },
  }),
  put: byKind({ inbox_batch: okOrRefused({ paths: 'strings' }), text_file: okOrRefused({ text: 'string', 'path?': 'string' }) }),
  pull: byKind({
    confined: okOrRefused({ files: 'files' }),
    file: v => {
      const bad = okOrRefused({ file: 'object' })(v)
      return bad || field(v, 'ok') !== true ? bad : WIRE_FILE(field(v, 'file'))
    },
    cited_resolve: v => {
      const bad = okOrRefused({ resolved: 'array' })(v)
      return bad || field(v, 'ok') !== true ? bad : isStringOrNullArray(field(v, 'resolved')) ? undefined : 'resolved must be a list of text or null'
    },
    cited_read: v => okOrRefused({ name: 'string', text: 'string', path: 'string' })(v)
      ?? (field(v, 'ok') === false ? oneOf('not_found', 'refused')(field(v, 'kind')) : undefined),
    transcript: v => {
      const bad = okOrRefused({ offset: 'number', nextOffset: 'number', bytes: 'string', 'gen?': 'string', 'reset?': 'boolean', eof: 'boolean' })(v)
      if (bad || field(v, 'ok') !== true) return bad
      if (!isNonNegativeInt(field(v, 'offset')) || !isNonNegativeInt(field(v, 'nextOffset'))) return 'offset/nextOffset must be non-negative integers'
      const b64 = field(v, 'bytes')
      if (typeof b64 !== 'string' || b64.length > MAX_TRANSCRIPT_B64_CHARS || !isValidBase64(b64)) return 'bytes must be valid base64 within chunk limit'
      const gen = field(v, 'gen')
      return gen !== undefined && !isValidTranscriptGen(gen) ? 'gen is invalid' : undefined
    },
    diagnostics: v => {
      if (field(v, 'ok') === false) return fields({ ok: 'boolean', reason: 'string' })(v)
      if (field(v, 'ok') !== true) return 'ok is not a boolean'
      const bad = fields({
        ok: 'boolean',
        tail: 'strings',
        'exitFileExists?': 'boolean',
        'exitFileLines?': 'strings',
        'stderrTail?': 'strings',
        'debugTail?': 'strings',
        'bridgeLife?': 'array',
        'pidAlive?': 'boolean',
        'bridgeLifePath?': 'string',
      })(v)
      if (bad) return bad
      const lifeErr = checkEach(field(v, 'bridgeLife'), 'bridgeLife', checkBridgeLifeEvent)
      return lifeErr
    },
  }),
  task: byKind({
    ask_fork: okOrRefused({ text: 'string' }),
    detect_pr: okOrRefused({ url: 'string' }),
    pre_handoff: v => field(v, 'ok') === true ? fields({ path: 'string' }, 'open')(v)
      : field(v, 'kind') === 'letter' ? fields({ 'path?': 'string' }, 'open')(v)
        : field(v, 'kind') === 'hook' ? fields({ output: 'string' }, 'open')(v) : 'is not a pre-handoff answer',
    inspect_fork: v => field(v, 'ok') === true
      ? fields({ ok: 'boolean', cwd: 'string', trusted: 'boolean', claudeConfigDir: 'string' }, 'open')(v)
      : field(v, 'ok') === false
        ? fields({ ok: 'boolean', kind: 'string', reason: 'string' }, 'open')(v) ?? oneOf('no_transcript', 'no_cwd', 'cwd_missing')(field(v, 'kind'))
        : 'ok is not a boolean',
    cut_fork: okOrRefused({ id: 'string', at: 'string' }),
    drop_cut: v => (field(v, 'ok') === true ? undefined : 'ok is not true'),
    stat: okOrRefused({ exists: 'boolean', size: 'number', isFile: 'boolean' }),
  }),
}

export type WireRequest = { [K in WireOp]: { op: K; args: WireArgs[K] } }[WireOp]

export const encodeRpcArgs = <K extends WireOp>(op: K, args: WireArgs[K]): unknown =>
  (argsToJson[op] as (a: WireArgs[K]) => unknown)(args)

export function decodeRpcRequest(op: unknown, args: unknown): { ok: true; request: WireRequest } | Refused {
  if (typeof op !== 'string' || !isWireOp(op)) return { ok: false, reason: `unknown op ${String(op)}` }
  if (!isObject(args)) return { ok: false, reason: 'request has no args' }
  const bad = ARG_CHECKS[op](args)
  if (bad) return { ok: false, reason: `args of ${op}: ${bad}` }
  try {
    return { ok: true, request: { op, args: argsFromJson[op](args) } as WireRequest }
  } catch (err) {
    return { ok: false, reason: `args of ${op} are malformed: ${err instanceof Error ? err.message : String(err)}` }
  }
}

export const encodeRpcValue = <K extends WireOp>(op: K, value: WireValue[K], kind?: string): unknown =>
  (valueToJson[op] as (v: WireValue[K], k?: string) => unknown)(value, kind)

export function decodeRpcValue<K extends WireOp>(op: K, value: unknown, kind?: string): { ok: true; value: WireValue[K] } | Refused {
  const bad = VALUE_CHECKS[op](value, kind)
  if (bad) return { ok: false, reason: `answer of ${op}: ${bad}` }
  try {
    return { ok: true, value: valueFromJson[op](value, kind) }
  } catch (err) {
    return { ok: false, reason: `answer of ${op} is malformed: ${err instanceof Error ? err.message : String(err)}` }
  }
}

export type RpcErrorKind = 'protocol' | 'unreachable'

export type RpcChunkFrame = { v: typeof WIRE_VERSION; type: 'rpc_chunk'; id: string; seq: number; total: number; data: string }

export type HostToDaemonFrame =
  | { v: typeof WIRE_VERSION; type: 'hello'; identity: HostIdentity; snapshot: WireSnapshot }
  | { v: typeof WIRE_VERSION; type: 'rpc_res'; id: string; ok: true; value: unknown }
  | { v: typeof WIRE_VERSION; type: 'rpc_res'; id: string; ok: false; error: string; kind?: RpcErrorKind }
  | RpcChunkFrame
  | { v: typeof WIRE_VERSION; type: 'bridge_open'; connId: number }
  | { v: typeof WIRE_VERSION; type: 'bridge_msg'; connId: number; line: string }
  | { v: typeof WIRE_VERSION; type: 'bridge_close'; connId: number; reason?: string }
  | { v: typeof WIRE_VERSION; type: 'push_status'; snapshot: WireSnapshot }
  | { v: typeof WIRE_VERSION; type: 'push_activity'; seq: number; activities: Record<string, number> }
  | { v: typeof WIRE_VERSION; type: 'push_transcript'; claudeSessionId: string; offset: number; bytesB64: string; gen?: string; reset?: boolean; tmuxName?: string }
  | { v: typeof WIRE_VERSION; type: 'ping'; seq: number }
  | { v: typeof WIRE_VERSION; type: 'pong'; seq: number }

export type DaemonToHostFrame =
  | { v: typeof WIRE_VERSION; type: 'hello_ack'; daemonId: string; transcriptOffsets?: Record<string, TranscriptCursor> }
  | { v: typeof WIRE_VERSION; type: 'rpc_req'; id: string; op: WireOp; args: unknown }
  | RpcChunkFrame
  | { v: typeof WIRE_VERSION; type: 'bridge_msg'; connId: number; line: string }
  | { v: typeof WIRE_VERSION; type: 'bridge_close'; connId: number; reason?: string }
  | { v: typeof WIRE_VERSION; type: 'ping'; seq: number }
  | { v: typeof WIRE_VERSION; type: 'pong'; seq: number }

export const encodeFrame = (frame: HostToDaemonFrame | DaemonToHostFrame): string => JSON.stringify(frame)

/** Splits an oversized encoded RPC JSON frame into `rpc_chunk` frames; returns `[encoded]` unchanged when it fits in one frame. */
export function encodeRpcFrames(id: string, encoded: string, maxFrameBytes = MAX_WS_PAYLOAD_BYTES, chunkBytes = RPC_CHUNK_BYTES): string[] {
  if (Buffer.byteLength(encoded, 'utf8') <= maxFrameBytes) return [encoded]
  const parts: string[] = []
  let offset = 0
  while (offset < encoded.length) {
    let end = Math.min(offset + chunkBytes, encoded.length)
    // Avoid splitting a UTF-16 surrogate pair across chunk boundaries.
    if (end < encoded.length && encoded.charCodeAt(end - 1) >= 0xd800 && encoded.charCodeAt(end - 1) <= 0xdbff) end--
    parts.push(encoded.slice(offset, end))
    offset = end
  }
  return parts.map((data, seq) => encodeFrame({ v: WIRE_VERSION, type: 'rpc_chunk', id, seq, total: parts.length, data }))
}

const MAX_CHUNK_COUNT = Math.ceil(MAX_RPC_REASSEMBLED_BYTES / RPC_CHUNK_BYTES) + 2
const MAX_INCOMPLETE_CHUNKS = 8

/** Accumulates incoming `rpc_chunk` frames in sequence order, rejecting out-of-order, mismatched, or oversized payloads. */
export class RpcChunkAssembler {
  private readonly pending = new Map<string, { parts: string[]; total: number; bytes: number }>()

  push(frame: RpcChunkFrame): { ok: true; raw: string | undefined } | Refused {
    if (frame.total < 1 || frame.total > MAX_CHUNK_COUNT || frame.seq < 0 || frame.seq >= frame.total) {
      this.pending.delete(frame.id)
      return { ok: false, reason: 'rpc_chunk seq/total out of range' }
    }
    const existing = this.pending.get(frame.id)
    if (!existing && this.pending.size >= MAX_INCOMPLETE_CHUNKS) {
      return { ok: false, reason: `too many concurrent incomplete chunked RPCs (${MAX_INCOMPLETE_CHUNKS})` }
    }
    const cur = existing ?? { parts: [], total: frame.total, bytes: 0 }
    if (cur.total !== frame.total || frame.seq !== cur.parts.length) {
      this.pending.delete(frame.id)
      return { ok: false, reason: 'rpc_chunk out of order or mismatched total' }
    }
    const nextBytes = cur.bytes + Buffer.byteLength(frame.data, 'utf8')
    if (nextBytes > MAX_RPC_REASSEMBLED_BYTES) {
      this.pending.delete(frame.id)
      return { ok: false, reason: `reassembled RPC exceeds ${MAX_RPC_REASSEMBLED_BYTES} bytes` }
    }
    cur.parts.push(frame.data)
    cur.bytes = nextBytes
    if (cur.parts.length === cur.total) {
      this.pending.delete(frame.id)
      return { ok: true, raw: cur.parts.join('') }
    }
    this.pending.set(frame.id, cur)
    return { ok: true, raw: undefined }
  }

  /** A chunked frame has started to arrive and is not complete. */
  get receiving(): boolean { return this.pending.size > 0 }

  clear(): void {
    this.pending.clear()
  }
}

const isConnId = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0

function checkRpcChunk(b: Record<string, unknown>): string | undefined {
  if (typeof b.id !== 'string' || b.id.length === 0) return 'rpc_chunk id missing or empty'
  if (typeof b.seq !== 'number' || !Number.isSafeInteger(b.seq) || b.seq < 0) return 'rpc_chunk seq invalid'
  if (typeof b.total !== 'number' || !Number.isSafeInteger(b.total) || b.total < 1) return 'rpc_chunk total invalid'
  if (typeof b.data !== 'string') return 'rpc_chunk data invalid'
  return undefined
}

function parseEnvelope(raw: string): { ok: true; body: Record<string, unknown> } | Refused {
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch { return { ok: false, reason: 'frame is not JSON' } }
  if (!isObject(parsed)) return { ok: false, reason: 'frame is not an object' }
  if (parsed.v !== WIRE_VERSION) return { ok: false, reason: `frame version ${String(parsed.v)} is not ${WIRE_VERSION}` }
  if (typeof parsed.type !== 'string') return { ok: false, reason: 'frame has no type' }
  return { ok: true, body: parsed }
}

type SharedFrame =
  | RpcChunkFrame
  | { v: typeof WIRE_VERSION; type: 'bridge_msg'; connId: number; line: string }
  | { v: typeof WIRE_VERSION; type: 'bridge_close'; connId: number; reason?: string }
  | { v: typeof WIRE_VERSION; type: 'ping'; seq: number }
  | { v: typeof WIRE_VERSION; type: 'pong'; seq: number }

function parseSharedFrame(b: Record<string, unknown>): { ok: true; frame: SharedFrame } | Refused | undefined {
  switch (b.type) {
    case 'rpc_chunk': {
      const bad = checkRpcChunk(b)
      return bad ? { ok: false, reason: bad } : { ok: true, frame: b as RpcChunkFrame }
    }
    case 'bridge_msg':
      return !isConnId(b.connId) || typeof b.line !== 'string'
        ? { ok: false, reason: 'bridge_msg invalid' }
        : { ok: true, frame: b as SharedFrame }
    case 'bridge_close':
      return !isConnId(b.connId) || (b.reason !== undefined && typeof b.reason !== 'string')
        ? { ok: false, reason: 'bridge_close invalid' }
        : { ok: true, frame: b as SharedFrame }
    case 'ping':
    case 'pong':
      return typeof b.seq !== 'number' || !Number.isSafeInteger(b.seq)
        ? { ok: false, reason: `${b.type} seq invalid` }
        : { ok: true, frame: b as SharedFrame }
    default:
      return undefined
  }
}

/** Strict non-throwing parser for frames arriving at the daemon from a remote host worker. */
export function parseHostFrame(raw: string): { ok: true; frame: HostToDaemonFrame } | Refused {
  const env = parseEnvelope(raw)
  if (!env.ok) return env
  const b = env.body
  const shared = parseSharedFrame(b)
  if (shared) return shared
  switch (b.type) {
    case 'hello': {
      const idBad = IDENTITY_CHECK(b.identity)
      if (idBad) return { ok: false, reason: `hello identity: ${idBad}` }
      const snapBad = SNAPSHOT_CHECK(b.snapshot)
      if (snapBad) return { ok: false, reason: `hello snapshot: ${snapBad}` }
      return { ok: true, frame: b as HostToDaemonFrame }
    }
    case 'rpc_res': {
      if (typeof b.id !== 'string' || b.id.length === 0) return { ok: false, reason: 'rpc_res id missing or empty' }
      if (b.ok === true) {
        if (!Object.hasOwn(b, 'value')) return { ok: false, reason: 'rpc_res missing value' }
        return { ok: true, frame: b as HostToDaemonFrame }
      }
      if (b.ok === false) {
        if (typeof b.error !== 'string') return { ok: false, reason: 'rpc_res error is not a string' }
        if (b.kind !== undefined && b.kind !== 'protocol' && b.kind !== 'unreachable') {
          return { ok: false, reason: `rpc_res kind ${String(b.kind)} is invalid` }
        }
        return { ok: true, frame: b as HostToDaemonFrame }
      }
      return { ok: false, reason: 'rpc_res ok is not a boolean' }
    }
    case 'bridge_open':
      if (!isConnId(b.connId)) return { ok: false, reason: 'bridge_open connId invalid' }
      return { ok: true, frame: b as HostToDaemonFrame }
    case 'push_status': {
      const snapBad = SNAPSHOT_CHECK(b.snapshot)
      if (snapBad) return { ok: false, reason: `push_status snapshot: ${snapBad}` }
      return { ok: true, frame: b as HostToDaemonFrame }
    }
    case 'push_activity': {
      if (typeof b.seq !== 'number' || !Number.isSafeInteger(b.seq) || b.seq < 0 || !isObject(b.activities)) return { ok: false, reason: 'push_activity invalid' }
      for (const [k, val] of Object.entries(b.activities)) {
        if (typeof val !== 'number' || !Number.isFinite(val) || val < 0) return { ok: false, reason: `push_activity.${k} must be a non-negative number` }
      }
      return { ok: true, frame: b as HostToDaemonFrame }
    }
    case 'push_transcript':
      if (!isSafeClaudeSessionId(b.claudeSessionId) || !isNonNegativeInt(b.offset) || typeof b.bytesB64 !== 'string'
        || b.bytesB64.length > MAX_TRANSCRIPT_B64_CHARS || !isValidBase64(b.bytesB64) || (b.gen !== undefined && !isValidTranscriptGen(b.gen))
        || (b.reset !== undefined && typeof b.reset !== 'boolean') || (b.tmuxName !== undefined && !isSafeFilePart(b.tmuxName))) return { ok: false, reason: 'push_transcript invalid' }
      return { ok: true, frame: b as HostToDaemonFrame }
    default:
      return { ok: false, reason: `unknown host frame type ${b.type}` }
  }
}

/** Strict non-throwing parser for frames arriving at a remote host worker from the daemon. */
export function parseDaemonFrame(raw: string): { ok: true; frame: DaemonToHostFrame } | Refused {
  const env = parseEnvelope(raw)
  if (!env.ok) return env
  const b = env.body
  const shared = parseSharedFrame(b)
  if (shared) return shared
  switch (b.type) {
    case 'hello_ack':
      if (typeof b.daemonId !== 'string' || !DAEMON_ID_RE.test(b.daemonId)) return { ok: false, reason: 'hello_ack daemonId invalid' }
      if (b.transcriptOffsets !== undefined) {
        if (!isObject(b.transcriptOffsets)) return { ok: false, reason: 'hello_ack transcriptOffsets invalid' }
        for (const [id, cur] of Object.entries(b.transcriptOffsets)) {
          if (!isSafeClaudeSessionId(id) || !isObject(cur) || !isNonNegativeInt(cur.offset) || (cur.gen !== undefined && !isValidTranscriptGen(cur.gen))) {
            return { ok: false, reason: `hello_ack transcriptOffsets.${id} invalid` }
          }
        }
      }
      return { ok: true, frame: b as DaemonToHostFrame }
    case 'rpc_req':
      if (typeof b.id !== 'string' || b.id.length === 0) return { ok: false, reason: 'rpc_req id missing or empty' }
      if (typeof b.op !== 'string' || !isWireOp(b.op)) return { ok: false, reason: `unknown op ${String(b.op)}` }
      if (!isObject(b.args)) return { ok: false, reason: 'rpc_req args is not an object' }
      return { ok: true, frame: b as DaemonToHostFrame }
    default:
      return { ok: false, reason: `unknown daemon frame type ${b.type}` }
  }
}
