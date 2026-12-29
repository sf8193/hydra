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

type StatusFile = { pid: number; status: ClaudeLiveStatus }

// One parsed read of a sessions folder, by tmux name. A pass over every session asks once per session, so each lookup reading
// the whole folder read it N times over on the daemon's one thread. A read is kept until the current synchronous run ends (the
// next microtask), so code that awaits never gets an answer from before its await, and no time-to-live is needed.
const folders = new Map<string, Map<string, StatusFile[]>>()

function folderOf(dir: string): Map<string, StatusFile[]> {
  const kept = folders.get(dir)
  if (kept) return kept
  const byTmux = new Map<string, StatusFile[]>()
  folders.set(dir, byTmux)
  queueMicrotask(() => folders.delete(dir))
  let names: string[]
  try { names = readdirSync(dir) } catch { return byTmux }
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    let raw: unknown
    try { raw = JSON.parse(readFileSync(join(dir, name), 'utf8')) } catch { continue }
    if (!raw || typeof raw !== 'object') continue
    const d = raw as Record<string, unknown>
    if (typeof d.tmux !== 'string') continue
    if (typeof d.sessionId !== 'string' || typeof d.status !== 'string') continue
    if (typeof d.pid !== 'number' || !Number.isInteger(d.pid)) continue
    const tmux = d.tmux.split(':')[0]
    const status: ClaudeLiveStatus = { sessionId: d.sessionId, status: d.status, statusUpdatedAt: typeof d.statusUpdatedAt === 'number' ? d.statusUpdatedAt : undefined, waitingFor: typeof d.waitingFor === 'string' ? d.waitingFor : undefined, cwd: typeof d.cwd === 'string' ? d.cwd : undefined }
    byTmux.set(tmux, [...byTmux.get(tmux) ?? [], { pid: d.pid, status }])
  }
  return byTmux
}

/** Every live claude running under that tmux name. The pid is checked at each lookup, not when the folder was read. */
export function liveClaudeStatuses(tmuxName: string, dir: string = join(claudeConfigDir(), 'sessions')): ClaudeLiveStatus[] {
  return (folderOf(dir).get(tmuxName) ?? []).filter(f => pidAlive(f.pid)).map(f => ({ ...f.status }))
}

export function readClaudeStatus(tmuxName: string, dir?: string): ClaudeLiveStatus | null {
  const live = liveClaudeStatuses(tmuxName, dir)
  // Two live claudes under one tmux name (split pane, manual claude): can't tell which is ours.
  return live.length === 1 ? live[0] : null
}
