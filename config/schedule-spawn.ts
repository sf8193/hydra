import { DEFAULT_IDLE_TTL_MS, engineOfModel, parseIdleTtl, unknownModelMessage } from '../shared/constants.js'
import type { Schedule } from './types.js'

/**
 * A schedule's `spawn = { idle, model }` (each run opens a fresh session, with the schedule's `message` as its first words).
 * `t` is the whole schedule table; a problem goes to `report` with its dotted path. Undefined when `t` has no valid spawn.
 */
export function readSpawn(t: Record<string, unknown>, path: string, message: string, report: (path: string, message: string) => void): Schedule['spawn'] {
  const sp = t.spawn
  if (sp === undefined) return undefined
  if (typeof sp !== 'object' || sp === null || Array.isArray(sp)) return report(`${path}.spawn`, 'must be a table: spawn = { idle = "5m", model = "sonnet" }'), undefined
  const here = `${path}.spawn`
  const t2 = sp as Record<string, unknown>
  for (const k of Object.keys(t2)) if (k !== 'idle' && k !== 'model') report(`${here}.${k}`, `unknown key "${k}"`)
  if (t.target !== undefined) report(here, 'a schedule has a target or a spawn, not both')
  if (message === '') report(`${path}.message`, 'a spawn schedule needs a message: it is the session\'s first words')
  if (t2.model !== undefined && typeof t2.model !== 'string') report(`${here}.model`, 'must be a string')
  else if (typeof t2.model === 'string' && !engineOfModel(t2.model)) report(`${here}.model`, unknownModelMessage(t2.model, { fullIds: true }))
  if (t2.idle !== undefined && typeof t2.idle !== 'string') return report(`${here}.idle`, 'must be a string'), undefined
  const idleMs = t2.idle === undefined ? DEFAULT_IDLE_TTL_MS : parseIdleTtl(t2.idle)
  if (idleMs === null) return report(`${here}.idle`, `"${t2.idle}" must be a duration like 90m, 12h or 4d, at most 7d`), undefined
  return { ...(typeof t2.model === 'string' && { model: t2.model }), idleMs }
}

/** No `target` and no `spawn`: a sensor. It sends nothing, so it needs a check and takes no message. A schedule with both is refused in `readSpawn`. */
export function checkSensor(t: Record<string, unknown>, path: string, check: string | undefined, message: string, report: (path: string, message: string) => void): void {
  if (t.target !== undefined || t.spawn !== undefined) return
  if (check === undefined) report(`${path}.target`, 'is required unless there is a check (a sensor): specialist:<name>, main, or a spawn = { … } table')
  if (message !== '') report(`${path}.message`, 'a schedule with no target sends nothing, so it takes no message')
}
