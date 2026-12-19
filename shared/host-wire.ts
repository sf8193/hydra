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

/** What `snapshot` says as data: `VitalsSnapshot` without its derived readers (`snapshotFrom` rebuilds them). */
export type WireSnapshot = { procs?: [number, ProcStat][]; roots?: [string, number][]; pressure: SystemPressure }

export const snapshotToWire = (s: VitalsSnapshot): WireSnapshot => ({ procs: s.procs && [...s.procs], roots: s.roots && [...s.roots], pressure: s.pressure })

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

type Field = 'string' | 'number' | 'boolean' | 'array' | 'object'
type Shape = Record<string, Field>
type Check = (v: unknown) => string | undefined
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const IS: Record<Field, (v: unknown) => boolean> = { string: v => typeof v === 'string', number: v => typeof v === 'number', boolean: v => typeof v === 'boolean', array: Array.isArray, object: isObject }
/** The body is an object whose named fields have those types. */
const fields = (shape: Shape): Check => v => {
  if (!isObject(v)) return 'is not an object'
  const bad = Object.keys(shape).find(k => !IS[shape[k]!](v[k]))
  return bad && `${bad} is missing or not a ${shape[bad]}`
}
/** The body's `kind` is one of the closed set, and the fields that kind needs are there. */
const kinded = (shapes: Record<string, Shape>): Check => v => {
  if (!isObject(v)) return 'is not an object'
  const kind = v.kind
  if (typeof kind !== 'string' || !Object.hasOwn(shapes, kind)) return `kind ${String(kind)} is not one of ${Object.keys(shapes).join(', ')}`
  return fields(shapes[kind]!)(v)
}
const oneOf = (...allowed: string[]): Check => v => (typeof v === 'string' && allowed.includes(v) ? undefined : `${JSON.stringify(v)} is not one of ${allowed.join(', ')}`)
const field = (v: unknown, k: string): unknown => (isObject(v) ? v[k] : undefined)

const ACTION = kinded({ keys: { keys: 'array' }, literal: { text: 'string' }, paste: { text: 'string' }, interrupt: {} })
const TASK = kinded({ ask_fork: { claudeSessionId: 'string', cwd: 'string', question: 'string', timeoutMs: 'number' }, detect_pr: { cwd: 'string' }, pre_handoff: { subject: 'object' } })
const TARGET = fields({ tmuxName: 'string' })
const OK = fields({ ok: 'boolean' })

/** Per op, why a request's args are refused, or undefined. Outside input crosses here: a body a handler would throw on is refused before anything runs. */
const ARG_CHECKS: { [K in WireOp]: Check } = {
  snapshot: () => undefined,
  start: fields({ tmuxName: 'string', command: 'string' }),
  stop: TARGET,
  screen: a => fields({ target: 'object', opts: 'object' })(a) ?? TARGET(field(a, 'target')),
  interact: a => fields({ target: 'object', action: 'object' })(a) ?? TARGET(field(a, 'target')) ?? ACTION(field(a, 'action')),
  worktree: kinded({ reattach: { repo: 'string', path: 'string', branch: 'string' }, adopt: { path: 'string' }, unpushed: { repo: 'string', branch: 'string' }, audit: { items: 'array' } }),
  put: kinded({ inbox_batch: { target: 'object', files: 'array' }, text_file: { text: 'string', from: 'string', to: 'string' } }),
  pull: kinded({ confined: { policy: 'object', files: 'array', maxFiles: 'number' } }),
  task: a => TASK(a) ?? (field(a, 'kind') === 'pre_handoff' ? fields({ tmuxName: 'string', sessionId: 'string' })(field(a, 'subject')) : undefined),
}

/** The same for an answer. A worktree answer's shape depends on the request's kind, which the answer does not carry: it is any value but null. */
const VALUE_CHECKS: { [K in WireOp]: Check } = {
  snapshot: v => fields({ pressure: 'object' })(v) ?? (['procs', 'roots'].find(k => field(v, k) !== undefined && !Array.isArray(field(v, k))) ?? undefined),
  start: oneOf('alive', 'dead', 'unreachable'),
  stop: oneOf('stopped', 'unreachable', 'still running'),
  screen: v => (typeof v === 'string' ? undefined : 'is not text'),
  interact: v => (v === null ? undefined : 'is not null'),
  worktree: v => (v === null || v === undefined || typeof v === 'boolean' ? 'is not a worktree answer' : undefined),
  put: OK,
  pull: OK,
  task: OK,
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

/** The answer in the far side's stdout (its last sentinel line), or why there is none. */
export function decodeResponse<K extends WireOp>(op: K, stdout: string): { ok: true; value: WireValue[K] } | Refused {
  const line = stdout.split('\n').findLast(l => l.startsWith(WIRE_SENTINEL))
  if (line === undefined) return { ok: false, reason: 'no answer line' }
  let body: { v?: unknown; ok?: unknown; value?: unknown }
  try { body = JSON.parse(line.slice(WIRE_SENTINEL.length)) } catch { return { ok: false, reason: 'answer is not JSON' } }
  if (typeof body !== 'object' || body === null) return { ok: false, reason: 'answer is not an object' }
  if (body.v !== WIRE_VERSION) return { ok: false, reason: `answer version ${String(body.v)} is not ${WIRE_VERSION}` }
  if (body.ok !== true) return { ok: false, reason: 'answer is not ok' }
  const bad = VALUE_CHECKS[op](body.value)
  if (bad) return { ok: false, reason: `answer of ${op}: ${bad}` }
  try { return { ok: true, value: valueFromJson[op](body.value) } } catch (err) {
    return { ok: false, reason: `answer of ${op} is malformed: ${err instanceof Error ? err.message : String(err)}` }
  }
}
