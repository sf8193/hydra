// Per-tmux Claude status, activity, context %, and running model computed on the owning host.
// No infra/config.ts import so remote `hydra host connect` runs without Discord/Slack tokens.

import { join } from 'path'
import { readClaudeStatus, withOneStatusRead } from '../../engines/claude-status.js'
import { contextWindowOf } from '../../shared/constants.js'
import { parseContextFooter, resolveClaudeContext } from '../../shared/context-footer.js'
import type { RemoteClaudeStatus } from '../../shared/vitals-types.js'
import { lastContextTurn, transcriptPathFor } from '../usage.js'
import { vitalsExec } from '../vitals-snapshot.js'

const WINDOW_ACTIVITY_FORMAT = '#{window_active} #{window_activity} #{session_name}'

/** Parse `tmux list-windows -a -F WINDOW_ACTIVITY_FORMAT` into session -> epoch seconds for active windows. */
export function parseWindowActivities(out: string): Map<string, number> {
  const bySession = new Map<string, number>()
  for (const line of out.split('\n')) {
    const m = line.match(/^(\d) (\d+) (.+)$/)
    if (!m || m[1] !== '1') continue
    const epoch = Number(m[2])
    if (Number.isFinite(epoch) && epoch > 0) bySession.set(m[3]!, epoch)
  }
  return bySession
}

export async function readWindowActivities(): Promise<Map<string, number> | null> {
  let out: string
  try {
    out = await vitalsExec('tmux', ['list-windows', '-a', '-F', WINDOW_ACTIVITY_FORMAT])
  } catch (err) {
    // No server running is genuinely empty (zero sessions), not a failed read.
    if (/no server running|error connecting to/.test(String((err as { stderr?: unknown }).stderr))) return new Map()
    return null
  }
  return parseWindowActivities(out)
}

/**
 * Collect per-tmux `RemoteClaudeStatus` for all active sessions on this machine in one batched
 * tmux call plus one shared status-folder scan (`withOneStatusRead`).
 * - Returns `undefined` when `roots === undefined` (failed `tmux list-panes`), so callers preserve cache.
 * - Returns `{}` when `roots` succeeded with zero entries (collected empty).
 * - Preserves `prev[tmuxName].windowActivitySec` when `readWindowActivities()` returns `null`.
 */
export async function collectClaudeStatus(
  roots: Map<string, number> | undefined,
  configDir: string,
  capturePane?: (tmuxName: string) => Promise<string>,
  prev?: Record<string, RemoteClaudeStatus>,
  prevActivities?: ReadonlyMap<string, number>,
): Promise<Record<string, RemoteClaudeStatus> | undefined> {
  if (!roots) return undefined
  if (roots.size === 0) return {}
  const activities = await readWindowActivities()
  const sessionsDir = join(configDir, 'sessions')
  const projectsDir = join(configDir, 'projects')

  const entries: Array<[string, RemoteClaudeStatus]> = []
  const turns = new Map<string, { tokens: number; model: string }>()

  withOneStatusRead(() => {
    for (const tmuxName of roots.keys()) {
      const entry: RemoteClaudeStatus = {}
      const act = activities ? activities.get(tmuxName) : (prevActivities?.get(tmuxName) ?? prev?.[tmuxName]?.windowActivitySec)
      if (act !== undefined) entry.windowActivitySec = act
      const status = readClaudeStatus(tmuxName, sessionsDir)
      if (status) {
        entry.claudeSessionId = status.sessionId
        entry.status = status
        const path = transcriptPathFor(status.sessionId, projectsDir)
        const turn = path ? lastContextTurn(path) : null
        if (turn) {
          turns.set(tmuxName, turn)
          entry.runningModel = turn.model
          entry.contextTokens = turn.tokens
        }
      }
      if (entry.windowActivitySec !== undefined || entry.status !== undefined) entries.push([tmuxName, entry])
    }
  })

  const claudeEntries = entries.filter(([, e]) => e.status !== undefined)
  if (capturePane && claudeEntries.length > 0) {
    await Promise.all(claudeEntries.map(async ([name, entry]) => {
      try {
        const footer = parseContextFooter(await capturePane(name))
        if (footer) entry.contextFooter = footer
      } catch {}
    }))
  }

  for (const [name, entry] of claudeEntries) {
    const turn = turns.get(name) ?? null
    const resolved = resolveClaudeContext(turn?.model, turn, entry.contextFooter ?? null, contextWindowOf)
    if (resolved) entry.contextPct = resolved.percent
  }

  return Object.fromEntries(entries)
}
