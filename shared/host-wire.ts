// How a `Host` call crosses a machine: one JSON request on the far side's stdin, one sentinel line of JSON on its stdout (`hydra host <op>`, cli/host-cli.ts, and
// `SshHost`, infra/host/ssh-host.ts). Everything here is data and pure functions; the two ends only run what these tables name. A request holds secrets
// (a launch command carries tokens), so it travels on stdin and never in argv.

import type {
  HostTask, HostTaskAnswer, InteractAction, PaneTarget, PullAnswer, PullRequest, PutAnswer, PutRequest, Refused, ScreenOpts, SessionLiveness, StartSpec, StopOutcome,
  WorktreeAnswer, WorktreeOp,
} from './host-protocol.js'
import type { ProcStat, SystemPressure, VitalsSnapshot } from './vitals-types.js'

export const WIRE_VERSION = 1
/** The line the answer starts with: anything else the far side prints (a login banner) is ignored. */
export const WIRE_SENTINEL = '__HYDRA_HOST_JSON__:'

/** Which machine and state dir answered a snapshot: a login that reaches another tmux server answers a valid snapshot without our sessions. */
export type HostIdentity = { hostname: string; stateDir: string }

/** What `snapshot` says as data: `VitalsSnapshot` without its derived readers (`snapshotFrom` rebuilds them), and who answered. */
export type WireSnapshot = HostIdentity & { procs?: [number, ProcStat][]; roots?: [string, number][]; pressure: SystemPressure }

export const snapshotToWire = (s: VitalsSnapshot, who: HostIdentity): WireSnapshot => ({ ...who, procs: s.procs && [...s.procs], roots: s.roots && [...s.roots], pressure: s.pressure })

/** The arguments of each op. `put` carries bytes in memory; they are base64 on the wire (`encodeBytes`). */
export type WireArgs = {
  snapshot: Record<string, never>
  start: StartSpec
  stop: { tmuxName: string }
  screen: { target: PaneTarget; opts: ScreenOpts }
  interact: { target: PaneTarget; action: InteractAction }
  worktree: WorktreeOp
  put: PutRequest
  pull: PullRequest
  task: HostTask
}

export type WireOp = keyof WireArgs

/** The answer of each op, as the host method gives it. `interact` has none (null). */
export type WireValue = {
  snapshot: WireSnapshot
  start: SessionLiveness
  stop: StopOutcome
  screen: string
  interact: null
  worktree: WorktreeAnswer[WorktreeOp['kind']]
  put: PutAnswer[PutRequest['kind']]
  pull: PullAnswer[PullRequest['kind']]
  task: HostTaskAnswer[HostTask['kind']]
}

/** The closed set of ops: a name outside it is refused before anything runs. */
const OPS: { [K in WireOp]: true } = { snapshot: true, start: true, stop: true, screen: true, interact: true, worktree: true, put: true, pull: true, task: true }
export const isWireOp = (s: string): s is WireOp => Object.hasOwn(OPS, s)

export const encodeBytes = (b: Uint8Array): string => Buffer.from(b).toString('base64')
export const decodeBytes = (s: string): Uint8Array => new Uint8Array(Buffer.from(s, 'base64'))

type WireFile = { name: string; data: string }
const filesToWire = (files: readonly { name: string; data: Uint8Array }[]): WireFile[] => files.map(f => ({ name: f.name, data: encodeBytes(f.data) }))
const filesFromWire = (files: readonly WireFile[]) => files.map(f => ({ name: f.name, data: decodeBytes(f.data) }))

const asIs = <T>() => (j: unknown): T => j as T
const identity = (v: unknown): unknown => v

/**
 * Converting between memory and JSON. The shape of a body is checked before these run (`ARG_CHECKS`, `VALUE_CHECKS`), not inside them.
 */
const argsToJson: { [K in WireOp]: (a: WireArgs[K]) => unknown } = {
  snapshot: identity, start: identity, stop: identity, screen: identity, interact: identity, worktree: identity, pull: identity, task: identity,
  put: a => (a.kind === 'inbox_batch' ? { ...a, files: filesToWire(a.files) } : a),
}
const argsFromJson: { [K in WireOp]: (j: unknown) => WireArgs[K] } = {
  snapshot: asIs(), start: asIs(), stop: asIs(), screen: asIs(), interact: asIs(), worktree: asIs(), pull: asIs(), task: asIs(),
  put: j => {
    const a = j as { kind: PutRequest['kind'] } & Record<string, unknown>
    return (a.kind === 'inbox_batch' ? { ...a, files: filesFromWire(a.files as WireFile[]) } : a) as unknown as PutRequest
  },
}
const valueToJson: { [K in WireOp]: (v: WireValue[K]) => unknown } = {
  snapshot: identity, start: identity, stop: identity, screen: identity, interact: identity, worktree: identity, put: identity, task: identity,
  pull: v => (v.ok ? { ...v, files: filesToWire(v.files) } : v),
}
const valueFromJson: { [K in WireOp]: (j: unknown) => WireValue[K] } = {
  snapshot: asIs(), start: asIs(), stop: asIs(), screen: asIs(), interact: asIs(), worktree: asIs(), put: asIs(), task: asIs(),
  pull: j => {
    const v = j as { ok: true; files: WireFile[] } | Refused
    return v.ok ? { ...v, files: filesFromWire(v.files) } : v
  },
}

type Field = 'string' | 'number' | 'boolean' | 'array' | 'object' | 'strings' | 'files'
/** A field's name and type; a name ending in `?` is optional (absent is fine, a wrong type is not). */
type Shape = Record<string, Field>
type Check = (v: unknown, kind?: string) => string | undefined
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const IS: Record<Field, (v: unknown) => boolean> = {
  string: v => typeof v === 'string', number: v => typeof v === 'number', boolean: v => typeof v === 'boolean', array: Array.isArray, object: isObject,
  strings: v => Array.isArray(v) && v.every(x => typeof x === 'string'),
  files: v => Array.isArray(v) && v.every(f => isObject(f) && typeof f.name === 'string' && typeof f.data === 'string'),
}
/**
 * The body is an object whose named fields have those types. A request is closed: a key the shape does not name (nor `extra`) is refused, so nothing the type
 * cannot carry (`pinned`) crosses. An answer is `open`: a newer far side may add keys.
 */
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
/** The body's `kind` is one of the closed set, and its fields are those that kind names. */
const kinded = (shapes: Record<string, Shape>): Check => v => {
  if (!isObject(v)) return 'is not an object'
  const kind = v.kind
  if (typeof kind !== 'string' || !Object.hasOwn(shapes, kind)) return `kind ${String(kind)} is not one of ${Object.keys(shapes).join(', ')}`
  return fields(shapes[kind]!, ['kind'])(v)
}
/** The check of an answer whose shape depends on the request's kind, which the answer does not carry. */
const byKind = (checks: Record<string, Check>): Check => (v, kind) =>
  kind !== undefined && Object.hasOwn(checks, kind) ? checks[kind]!(v) : `has no check for kind ${String(kind)}`
const oneOf = (...allowed: string[]): Check => v => (typeof v === 'string' && allowed.includes(v) ? undefined : `${JSON.stringify(v)} is not one of ${allowed.join(', ')}`)
const field = (v: unknown, k: string): unknown => (isObject(v) ? v[k] : undefined)
/** `{ ok: true, ...shape }` or the refusal `{ ok: false, reason }`. */
const okOrRefused = (shape: Shape): Check => v =>
  field(v, 'ok') === true ? fields({ ok: 'boolean', ...shape }, 'open')(v) : field(v, 'ok') === false ? fields({ ok: 'boolean', reason: 'string' }, 'open')(v) : 'ok is not a boolean'

const TARGET = fields({ tmuxName: 'string', 'window?': 'string', 'exact?': 'boolean' })
const ACTION = kinded({ keys: { keys: 'strings' }, literal: { text: 'string', 'trailingKey?': 'string' }, paste: { text: 'string' }, interrupt: {} })
const SUBJECT = fields({
  tmuxName: 'string', sessionId: 'string', 'threadId?': 'string', 'engine?': 'string', 'claudeSessionId?': 'string', 'codexHomeName?': 'string',
  'sessionType?': 'string', 'policy?': 'object', 'worktree?': 'object', 'sessionMetadata?': 'object',
})
const SCREEN_OPTS = fields({ 'lines?': 'number', 'ansi?': 'boolean', 'joinWrapped?': 'boolean' })
/** Each field of a body checked by its own check, after the body's own shape. */
const nested = (shape: Shape, checks: Record<string, Check>): Check => v => fields(shape)(v) ?? Object.keys(checks).map(k => checks[k]!(field(v, k))).find(r => r !== undefined)
const TASK = kinded({
  ask_fork: { claudeSessionId: 'string', cwd: 'string', question: 'string', 'model?': 'string', timeoutMs: 'number' },
  detect_pr: { cwd: 'string' },
  pre_handoff: { subject: 'object', 'letter?': 'string' },
})

/** Per op, why a request's args are refused, or undefined. Outside input crosses here: a body a handler would throw on is refused before anything runs. */
const ARG_CHECKS: { [K in WireOp]: Check } = {
  snapshot: () => undefined,
  start: fields({ tmuxName: 'string', command: 'string' }),
  stop: fields({ tmuxName: 'string' }),
  screen: nested({ target: 'object', opts: 'object' }, { target: TARGET, opts: SCREEN_OPTS }),
  interact: nested({ target: 'object', action: 'object' }, { target: TARGET, action: ACTION }),
  worktree: kinded({ reattach: { repo: 'string', path: 'string', branch: 'string' }, adopt: { path: 'string' }, unpushed: { repo: 'string', branch: 'string' }, audit: { items: 'array' } }),
  put: kinded({ inbox_batch: { target: 'object', files: 'files' }, text_file: { text: 'string', from: 'string', to: 'string' } }),
  pull: kinded({ confined: { policy: 'object', files: 'array', maxFiles: 'number' } }),
  task: v => TASK(v) ?? (field(v, 'kind') === 'pre_handoff' ? SUBJECT(field(v, 'subject')) : undefined),
}

/** The same for an answer: what a caller reads is there, whatever the far side says. */
const VALUE_CHECKS: { [K in WireOp]: Check } = {
  snapshot: v => fields({ hostname: 'string', stateDir: 'string', pressure: 'object', 'procs?': 'array', 'roots?': 'array' }, 'open')(v),
  start: oneOf('alive', 'dead', 'unreachable'),
  stop: oneOf('stopped', 'unreachable', 'still running'),
  screen: v => (typeof v === 'string' ? undefined : 'is not text'),
  interact: v => (v === null ? undefined : 'is not null'),
  worktree: byKind({
    reattach: oneOf('present', 'attached', 'branch-gone', 'failed'),
    adopt: okOrRefused({ worktree: 'object' }),
    unpushed: v => (typeof v === 'number' ? undefined : 'is not a number'),
    audit: v => (Array.isArray(v) && v.every(x => x === null || typeof x === 'string') ? undefined : 'is not a list of text or null'),
  }),
  put: byKind({ inbox_batch: okOrRefused({ paths: 'strings' }), text_file: okOrRefused({ text: 'string', 'path?': 'string' }) }),
  pull: byKind({ confined: okOrRefused({ files: 'files' }) }),
  task: byKind({
    ask_fork: okOrRefused({ text: 'string' }),
    detect_pr: okOrRefused({ url: 'string' }),
    pre_handoff: v => field(v, 'ok') === true ? fields({ path: 'string' }, 'open')(v)
      : field(v, 'kind') === 'letter' ? fields({ 'path?': 'string' }, 'open')(v)
        : field(v, 'kind') === 'hook' ? fields({ output: 'string' }, 'open')(v) : 'is not a pre-handoff answer',
  }),
}

export type WireRequest = { [K in WireOp]: { op: K; args: WireArgs[K] } }[WireOp]

export const encodeRequest = <K extends WireOp>(op: K, args: WireArgs[K]): string =>
  JSON.stringify({ v: WIRE_VERSION, op, args: (argsToJson[op] as (a: WireArgs[K]) => unknown)(args) })

/** The request on stdin, or why it is refused (not JSON, wrong version, an op outside the set, no `args`). */
export function decodeRequest(text: string): { ok: true; request: WireRequest } | Refused {
  let body: { v?: unknown; op?: unknown; args?: unknown }
  try { body = JSON.parse(text) } catch { return { ok: false, reason: 'request is not JSON' } }
  if (typeof body !== 'object' || body === null) return { ok: false, reason: 'request is not an object' }
  if (body.v !== WIRE_VERSION) return { ok: false, reason: `request version ${String(body.v)} is not ${WIRE_VERSION}` }
  if (typeof body.op !== 'string' || !isWireOp(body.op)) return { ok: false, reason: `unknown op ${String(body.op)}` }
  if (typeof body.args !== 'object' || body.args === null) return { ok: false, reason: 'request has no args' }
  const bad = ARG_CHECKS[body.op](body.args)
  if (bad) return { ok: false, reason: `args of ${body.op}: ${bad}` }
  try { return { ok: true, request: { op: body.op, args: argsFromJson[body.op](body.args) } as WireRequest } } catch (err) {
    return { ok: false, reason: `args of ${body.op} are malformed: ${err instanceof Error ? err.message : String(err)}` }
  }
}

/** The answer line: the sentinel and one JSON object. */
export const encodeResponse = <K extends WireOp>(op: K, value: WireValue[K]): string =>
  `${WIRE_SENTINEL}${JSON.stringify({ v: WIRE_VERSION, ok: true, value: (valueToJson[op] as (v: WireValue[K]) => unknown)(value) })}`

/** The answer in the far side's stdout (its last sentinel line), or why there is none. `kind`: the request's, for the ops whose answer depends on it. */
export function decodeResponse<K extends WireOp>(op: K, stdout: string, kind?: string): { ok: true; value: WireValue[K] } | Refused {
  const line = stdout.split('\n').findLast(l => l.startsWith(WIRE_SENTINEL))
  if (line === undefined) return { ok: false, reason: 'no answer line' }
  let body: { v?: unknown; ok?: unknown; value?: unknown }
  try { body = JSON.parse(line.slice(WIRE_SENTINEL.length)) } catch { return { ok: false, reason: 'answer is not JSON' } }
  if (typeof body !== 'object' || body === null) return { ok: false, reason: 'answer is not an object' }
  if (body.v !== WIRE_VERSION) return { ok: false, reason: `answer version ${String(body.v)} is not ${WIRE_VERSION}` }
  if (body.ok !== true) return { ok: false, reason: 'answer is not ok' }
  const bad = VALUE_CHECKS[op](body.value, kind)
  if (bad) return { ok: false, reason: `answer of ${op}: ${bad}` }
  try { return { ok: true, value: valueFromJson[op](body.value) } } catch (err) {
    return { ok: false, reason: `answer of ${op} is malformed: ${err instanceof Error ? err.message : String(err)}` }
  }
}
