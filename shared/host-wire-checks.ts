// Shape checks for the host wire (shared/host-wire.ts): each says why a value from outside is refused, or undefined when it is taken. Pure.

type Field = 'string' | 'number' | 'boolean' | 'array' | 'object' | 'strings' | 'files'
export type Shape = Record<string, Field>
export type Check = (v: unknown, kind?: string) => string | undefined
export const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const IS: Record<Field, (v: unknown) => boolean> = {
  string: v => typeof v === 'string',
  number: v => typeof v === 'number' && Number.isFinite(v),
  boolean: v => typeof v === 'boolean',
  array: Array.isArray,
  object: isObject,
  strings: v => Array.isArray(v) && v.every(x => typeof x === 'string'),
  files: v => Array.isArray(v) && v.every(f => isObject(f) && typeof f.name === 'string' && typeof f.data === 'string'),
}
export const fields = (shape: Shape, mode: readonly string[] | 'open' = []): Check => v => {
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
export const kinded = (shapes: Record<string, Shape>): Check => v => {
  if (!isObject(v)) return 'is not an object'
  const kind = v.kind
  if (typeof kind !== 'string' || !Object.hasOwn(shapes, kind)) return `kind ${String(kind)} is not one of ${Object.keys(shapes).join(', ')}`
  return fields(shapes[kind]!, ['kind'])(v)
}
export const byKind = (checks: Record<string, Check>): Check => (v, kind) =>
  kind !== undefined && Object.hasOwn(checks, kind) ? checks[kind]!(v) : `has no check for kind ${String(kind)}`
export const oneOf = (...allowed: string[]): Check => v => (typeof v === 'string' && allowed.includes(v) ? undefined : `${JSON.stringify(v)} is not one of ${allowed.join(', ')}`)
export const field = (v: unknown, k: string): unknown => (isObject(v) ? v[k] : undefined)
export const okOrRefused = (shape: Shape): Check => v =>
  field(v, 'ok') === true ? fields({ ok: 'boolean', ...shape }, 'open')(v) : field(v, 'ok') === false ? fields({ ok: 'boolean', reason: 'string' }, 'open')(v) : 'ok is not a boolean'

export const isNonEmptyStr = (v: unknown): boolean => typeof v === 'string' && v.trim().length > 0
export const isRootTuples = (v: unknown): boolean =>
  Array.isArray(v) && v.every(e => Array.isArray(e) && e.length === 2 && typeof e[0] === 'string' && typeof e[1] === 'number' && Number.isFinite(e[1]))
export const isProcTuples = (v: unknown): boolean =>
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

export const checkClaudeStatusMap = (v: unknown): string | undefined => {
  if (v === undefined) return undefined
  if (!isObject(v)) return 'claudeStatus is not an object'
  for (const [name, entry] of Object.entries(v)) {
    const err = REMOTE_CLAUDE_STATUS(entry)
    if (err) return `claudeStatus.${name}: ${err}`
  }
  return undefined
}
