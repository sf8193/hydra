// The readers every section of hydra.toml shares: each checks one key's type, reports a wrong one at its path, and returns undefined.
import { join } from 'path'
import { formatMs, parseDurationMs } from './duration.js'
import type { LoadEnv, ConfigIssue } from './types.js'

export type Table = Record<string, unknown>
export const has = (t: object, k: string) => Object.hasOwn(t, k)
export const isTable = (v: unknown): v is Table => typeof v === 'object' && v !== null && !Array.isArray(v) && !(v instanceof Date)
export const join2 = (path: string, key: string) => path ? `${path}.${key}` : key
export const ID_RE = /^[a-z0-9][a-z0-9-]*$/
export const MAX_DAY_MS = 86_400_000
const RENAMED_KEYS: Record<string, string> = { handoff_at: 'handoff_at_pct' }

export function makeReaders(env: LoadEnv, errors: ConfigIssue[], warnings: ConfigIssue[]) {
  const error = (path: string, message: string) => { errors.push({ path, message }) }
  const warn = (path: string, message: string) => { warnings.push({ path, message }) }

  const unknownKeys = (t: Table, known: readonly string[], path: string) => {
    for (const k of Object.keys(t)) if (!known.includes(k)) error(join2(path, k), Object.hasOwn(RENAMED_KEYS, k) ? `${k} is now ${RENAMED_KEYS[k]}: rename it` : `unknown key "${k}"`)
  }
  const table = (v: unknown, path: string): Table | undefined => {
    if (v === undefined) return undefined
    if (isTable(v)) return v
    error(path, 'must be a table')
    return undefined
  }
  const str = (t: Table, k: string, path: string): string | undefined => {
    const v = t[k]
    if (v === undefined) return undefined
    if (typeof v === 'string' && v.trim() !== '') return v
    error(join2(path, k), 'must be a non-empty string')
    return undefined
  }
  const strList = (t: Table, k: string, path: string): string[] | undefined => {
    const v = t[k]
    if (v === undefined) return undefined
    if (Array.isArray(v) && v.every(x => typeof x === 'string')) return v as string[]
    error(join2(path, k), 'must be a list of strings')
    return undefined
  }
  const bool = (t: Table, k: string, path: string): boolean | undefined => {
    const v = t[k]
    if (v === undefined || typeof v === 'boolean') return v
    error(join2(path, k), 'must be true or false')
    return undefined
  }
  // true, false, or "single" (at most one preview per post).
  const linkPreviews = (t: Table, path: string): boolean | 'single' | undefined => {
    const v = t.link_previews
    if (v === undefined || typeof v === 'boolean' || v === 'single') return v
    error(join2(path, 'link_previews'), `must be true, false or "single" (at most one preview per post), not ${JSON.stringify(v)}`)
    return undefined
  }
  const oneOf = <T extends string>(t: Table, k: string, path: string, options: readonly T[]): T | undefined => {
    const v = t[k]
    if (v === undefined) return undefined
    if (typeof v === 'string' && (options as readonly string[]).includes(v)) return v as T
    error(join2(path, k), `must be one of ${options.map(o => `"${o}"`).join(', ')}`)
    return undefined
  }
  const duration = (t: Table, k: string, path: string, maxMs: number): number | undefined => {
    const v = str(t, k, path)
    if (v === undefined) return undefined
    const ms = parseDurationMs(v)
    if (ms !== null && ms <= maxMs) return ms
    error(join2(path, k), `"${v}" must be a duration like 90s, 5m or 2h, at most ${formatMs(maxMs)}`)
    return undefined
  }
  const expand = (p: string) => p === '~' ? env.home : p.startsWith('~/') ? join(env.home, p.slice(2)) : p
  // A percentage (past 100 is no threshold at all).
  function positiveUpTo100(t: Table, k: string, path: string): number | undefined {
    const v = t[k]
    if (v === undefined) return undefined
    if (typeof v === 'number' && v > 0 && v <= 100) return v
    error(join2(path, k), 'must be a number above 0, at most 100')
    return undefined
  }

  // A ratio, like the load per core: no ceiling, only 0 and the values that are no number (`inf`, `nan`) mean nothing.
  function positiveFinite(t: Table, k: string, path: string): number | undefined {
    const v = t[k]
    if (v === undefined) return undefined
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v
    error(join2(path, k), 'must be a finite number above 0')
    return undefined
  }

  function positiveInt(t: Table, k: string, path: string): number | undefined {
    const v = t[k]
    if (v === undefined) return undefined
    if (typeof v === 'number' && Number.isSafeInteger(v) && v > 0) return v
    error(join2(path, k), 'must be a whole number above 0')
    return undefined
  }

  return { errors, error, warn, unknownKeys, table, str, strList, bool, linkPreviews, oneOf, duration, expand, positiveInt, positiveUpTo100, positiveFinite }
}
export type Readers = ReturnType<typeof makeReaders>
