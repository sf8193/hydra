// engines/claude-status.ts
//
// Claude Code writes <config>/sessions/<pid>.json per running process: live `status`
// (busy / idle / waiting), sessionId, and its tmux pane. Hydra's pane_pid is a wrapper
// shell, so match the file's `tmux` field ("<name>:@<window>.%<pane>"), and require the pid
// alive (kill -9 leaves the file). More than one live match is ambiguous: unknown.

import { readdirSync, readFileSync } from 'fs'
import { join } from 'path'
import { claudeConfigDir } from '../shared/constants.js'
import { pidAlive } from '../infra/bridge-life-file.js'
import type { LiveState } from './engine-adapter.js'

// Claude's status vocabulary: busy = a turn is running, idle, waiting. shell (idle with a background shell
// running) and anything else map to null, so tmux pane activity decides.
export function liveStateOf(status: string): LiveState | null {
  return status === 'busy' ? 'working' : status === 'idle' ? 'idle' : status === 'waiting' ? 'blocked' : null
}

export type ClaudeLiveStatus = { sessionId: string; status: string; statusUpdatedAt?: number; waitingFor?: string; cwd?: string }

// Why Claude says it is stuck, exactly as it says it (no hardcoded list, so a new state shows up by itself),
// cleaned for a chat message. null when it is not waiting, or the status is unreadable.
export function blockedReason(status: ClaudeLiveStatus | null): string | null {
  if (status?.status !== 'waiting') return null
  // Control/format chars (newlines, ANSI, bidi) and backticks out; callers wrap the result in inline code so @mentions and markdown stay inert.
  return Array.from((status.waitingFor ?? 'waiting').replace(/[\p{C}`]+/gu, ' ').trim()).slice(0, 120).join('') || 'waiting'
}

/** Every live claude running under that tmux name. */
export function liveClaudeStatuses(tmuxName: string, dir: string = join(claudeConfigDir(), 'sessions')): ClaudeLiveStatus[] {
  const live: ClaudeLiveStatus[] = []
  let names: string[]
  try { names = readdirSync(dir) } catch { return [] }
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    let raw: unknown
    try { raw = JSON.parse(readFileSync(join(dir, name), 'utf8')) } catch { continue }
    if (!raw || typeof raw !== 'object') continue
    const d = raw as Record<string, unknown>
    if (typeof d.tmux !== 'string' || d.tmux.split(':')[0] !== tmuxName) continue
    if (typeof d.sessionId !== 'string' || typeof d.status !== 'string') continue
    if (typeof d.pid !== 'number' || !Number.isInteger(d.pid) || !pidAlive(d.pid)) continue
    live.push({ sessionId: d.sessionId, status: d.status, statusUpdatedAt: typeof d.statusUpdatedAt === 'number' ? d.statusUpdatedAt : undefined, waitingFor: typeof d.waitingFor === 'string' ? d.waitingFor : undefined, cwd: typeof d.cwd === 'string' ? d.cwd : undefined })
  }
  return live
}

export function readClaudeStatus(tmuxName: string, dir?: string): ClaudeLiveStatus | null {
  const live = liveClaudeStatuses(tmuxName, dir)
  // Two live claudes under one tmux name (split pane, manual claude): can't tell which is ours.
  return live.length === 1 ? live[0] : null
}
