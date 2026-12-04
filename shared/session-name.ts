// A schedule's `session_name`: the name its run's session takes, and with it the thread title's suffix. Shared by the
// hydra.toml loader (which checks it), the run (which renders it) and the daemon (which takes the first free form of it).

import { wallClock } from './cron-local.js'
import { RESERVED_ADDRESSES } from './specialist-name.js'

/** The longest name a schedule's session takes, its collision suffix (`-2` … `-99`) included. */
export const SESSION_NAME_MAX = 24
/** Room kept for that suffix: a template renders to at most this. */
export const SESSION_NAME_RENDERED_MAX = SESSION_NAME_MAX - 3
/** A rendered name: a lowercase letter, then lowercase letters and digits, single dashes between them. No `_`, so it is never read as `<specialist>_<conversation>`. */
export const SESSION_NAME_RE = /^[a-z](?:-?[a-z0-9])*$/

/** The placeholders and what each renders, at the run's instant in the schedule's zone. `{isoweek}`: the ISO-8601 week, `w01` … `w53`. */
const PLACEHOLDERS: Readonly<Record<string, (wall: Date) => string>> = {
  isoweek: wall => `w${String(isoWeek(wall)).padStart(2, '0')}`,
}
/** The widest any placeholder renders, for the length check at load. */
const WIDEST: Readonly<Record<string, number>> = { isoweek: 3 }

/** The ISO-8601 week of a wall-clock date read through its UTC fields: the week with the year's first Thursday is week 1. */
function isoWeek(wall: Date): number {
  const d = new Date(Date.UTC(wall.getUTCFullYear(), wall.getUTCMonth(), wall.getUTCDate()))
  const day = d.getUTCDay() || 7
  d.setUTCDate(d.getUTCDate() + 4 - day)   // that week's Thursday decides its year
  const jan1 = Date.UTC(d.getUTCFullYear(), 0, 1)
  return Math.ceil(((d.getTime() - jan1) / 86_400_000 + 1) / 7)
}

/** Why `template` cannot be a `session_name`, or undefined. */
export function sessionNameProblem(template: string): string | undefined {
  const unknown = [...template.matchAll(/\{([^{}]*)\}/g)].map(m => m[1]).filter(k => !(k in PLACEHOLDERS))
  if (unknown.length) return `unknown placeholder ${unknown.map(k => `{${k}}`).join(', ')} (known: ${Object.keys(PLACEHOLDERS).map(k => `{${k}}`).join(', ')})`
  const widest = template.replace(/\{([^{}]*)\}/g, (_, k: string) => 'a'.repeat(WIDEST[k]!))
  if (!SESSION_NAME_RE.test(widest)) return `"${template}" must start with a lowercase letter and hold only lowercase letters, digits, single dashes between them, and {isoweek}`
  if (RESERVED_ADDRESSES.includes(template)) return `"${template}" is a reserved address`
  if (widest.length > SESSION_NAME_RENDERED_MAX) return `"${template}" renders up to ${widest.length} characters; at most ${SESSION_NAME_RENDERED_MAX}, so with a collision's "-2" … "-99" it stays within ${SESSION_NAME_MAX}`
  return undefined
}

/** Why `name` cannot be a rendered session name a caller asks for (`deliver --session-name`), or undefined: the rules a template's render keeps. */
export function renderedNameProblem(name: string): string | undefined {
  if (!SESSION_NAME_RE.test(name)) return `"${name}" must start with a lowercase letter and hold only lowercase letters, digits and single dashes between them`
  if (RESERVED_ADDRESSES.includes(name)) return `"${name}" is a reserved address`
  if (name.length > SESSION_NAME_RENDERED_MAX) return `"${name}" is ${name.length} characters; at most ${SESSION_NAME_RENDERED_MAX}, so with a collision's "-2" … "-99" it stays within ${SESSION_NAME_MAX}`
  return undefined
}

/** The name `template` gives a run at `at`, in `zone` (the host's when absent). The template is one sessionNameProblem passed. */
export function renderSessionName(template: string, at: Date, zone?: string): string {
  const wall = wallClock(at, zone)
  return template.replace(/\{([^{}]*)\}/g, (_, k: string) => PLACEHOLDERS[k]!(wall))
}

/** The forms a name takes, first free wins: itself, then `-2` … `-99`. */
export const sessionNameForms = (name: string): string[] => [name, ...Array.from({ length: 98 }, (_, i) => `${name}-${i + 2}`)]
