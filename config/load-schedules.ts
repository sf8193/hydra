import { isAbsolute, join } from 'path'
import { isZone, parseCron } from '../shared/cron-local.js'
import { checkSensor, readSpawn } from './schedule-spawn.js'
import { sessionNameProblem } from '../shared/session-name.js'
import { type Schedule, type Specialist, MAX_ALERT_AFTER_MS, NEEDS, RUNNERS, type Need } from './types.js'
import type { makeTargetOf } from './load-values.js'
import { ID_RE, type Table, type Readers } from './readers.js'

// Reads [schedules]: when each runs and what it sends or spawns.

export function readSchedules(doc: Table, r: Readers, targetOf: ReturnType<typeof makeTargetOf>, specialists: Record<string, Specialist>) {
  const { error, unknownKeys, table, str, strList, bool, oneOf, duration, expand } = r
  // --- schedules (checked now, run by a later step) ------------------------------------------------------------------

  const schedules: Record<string, Schedule> = {}
  for (const [id, raw] of Object.entries(table(doc.schedules, 'schedules') ?? {})) {
    const path = `schedules.${id}`
    if (!ID_RE.test(id)) error(path, 'a schedule\'s id must be lowercase letters, digits and dashes')
    const t = table(raw, path)
    if (!t) continue
    unknownKeys(t, ['cron', 'target', 'spawn', 'message', 'check', 'workdir', 'env_file', 'runner', 'needs', 'alert_after', 'paused', 'timezone', 'session_name'], path)
    const cron = str(t, 'cron', path)
    if (t.cron === undefined) error(`${path}.cron`, 'is required: 5 fields, in local time (or the schedule\'s `timezone`)')
    else if (cron !== undefined) {
      try { parseCron(cron) } catch (e) { error(`${path}.cron`, (e as Error).message) }
    }
    const targetRaw = str(t, 'target', path)
    const target = targetRaw === undefined ? undefined : targetOf(targetRaw, `${path}.target`, 'schedule')
    const message = t.message === '' ? '' : str(t, 'message', path) ?? ''
    // The name each run's session takes: only a per-conversation specialist starts a session per run (shared/session-name.ts).
    const sessionName = str(t, 'session_name', path)
    if (sessionName !== undefined) {
      const problem = sessionNameProblem(sessionName)
      if (problem) error(`${path}.session_name`, `${problem}: write it like "review-{isoweek}"`)
      else if (target !== undefined && specialists[target]?.sessions !== 'per-conversation') error(`${path}.session_name`, `names the session a run opens, and only a specialist with sessions = "per-conversation" opens one per run; ${target === 'main' ? 'main is one session' : `${target} has sessions = "shared"`}: remove session_name, or target a per-conversation specialist`)
      else if (targetRaw === undefined) error(`${path}.session_name`, `names the session a run opens, and ${t.spawn !== undefined ? 'a spawn run\'s session is named from the catalog' : 'a sensor opens none'}: remove session_name, or target a per-conversation specialist`)
    }
    const check = str(t, 'check', path)
    checkSensor(t, path, check, message, error)
    const workdirRaw = str(t, 'workdir', path)
    const workdir = workdirRaw === undefined ? undefined : expand(workdirRaw)
    if (workdir !== undefined && !isAbsolute(workdir)) error(`${path}.workdir`, `"${workdirRaw}" must be an absolute path or start with ~`)
    // Relative to the schedule's workdir, as kickoff_file and env_file are to a specialist's workdir.
    const envFileRaw = str(t, 'env_file', path)
    const envFile = envFileRaw === undefined ? undefined : isAbsolute(expand(envFileRaw)) ? expand(envFileRaw) : workdir && isAbsolute(workdir) ? join(workdir, envFileRaw) : undefined
    if (envFileRaw !== undefined && envFile === undefined) error(`${path}.env_file`, `"${envFileRaw}" is relative, so it needs an absolute workdir`)
    const runner = oneOf(t, 'runner', path, RUNNERS) ?? 'launchd'
    // A daemon schedule is retried until done; launchd fires once. needs and alert_after only mean something retried.
    const needs = strList(t, 'needs', path)
    for (const [i, n] of (needs ?? []).entries()) if (!(NEEDS as readonly string[]).includes(n)) error(`${path}.needs[${i}]`, `unknown precondition "${n}" (known: ${NEEDS.join(', ')})`)
    const alertAfterMs = duration(t, 'alert_after', path, MAX_ALERT_AFTER_MS)
    for (const k of ['needs', 'alert_after']) if (t[k] !== undefined && runner !== 'daemon') error(`${path}.${k}`, 'needs runner = "daemon"')
    const paused = bool(t, 'paused', path)
    const timezone = str(t, 'timezone', path)
    if (timezone !== undefined && !isZone(timezone)) error(`${path}.timezone`, `"${timezone}" is not a time zone name (an IANA name such as Asia/Dubai)`)
    // A launchd calendar entry fires in the host's zone, and re-registering it at every daylight-saving change is not what launchd is for.
    else if (timezone !== undefined && runner !== 'daemon') error(`${path}.timezone`, 'needs runner = "daemon": a launchd entry fires in the host\'s time zone')
    schedules[id] = {
      id, cron: cron ?? '', message, runner,
      ...(paused && { paused: true as const }),
      ...(timezone !== undefined && { timezone }),
      ...(target !== undefined && { target }),
      ...(sessionName !== undefined && { sessionName }),
      ...(t.spawn !== undefined && { spawn: readSpawn(t, path, message, error) }),
      ...(needs?.length && { needs: [...new Set(needs)] as Need[] }),
      ...(alertAfterMs !== undefined && { alertAfterMs }),
      ...(check !== undefined && { check }),
      ...(workdir !== undefined && { workdir }),
      ...(envFile !== undefined && { envFile }),
    }
  }
  return schedules
}
