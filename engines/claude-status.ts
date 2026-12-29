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
import { unchangedRead } from '../infra/unchanged-read.js'
import { metered } from '../shared/loop-watch.js'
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

type StatusFile = { pid: number; tmux: string; status: ClaudeLiveStatus }

/** What a status file says; null when it names no session. */
const readStatusFile = unchangedRead((path): StatusFile | null => {
  const raw: unknown = JSON.parse(readFileSync(path, 'utf8'))
  if (!raw || typeof raw !== 'object') return null
  const d = raw as Record<string, unknown>
  if (typeof d.tmux !== 'string') return null
  if (typeof d.sessionId !== 'string' || typeof d.status !== 'string') return null
  if (typeof d.pid !== 'number' || !Number.isInteger(d.pid)) return null
  const status: ClaudeLiveStatus = { sessionId: d.sessionId, status: d.status, statusUpdatedAt: typeof d.statusUpdatedAt === 'number' ? d.statusUpdatedAt : undefined, waitingFor: typeof d.waitingFor === 'string' ? d.waitingFor : undefined, cwd: typeof d.cwd === 'string' ? d.cwd : undefined }
  return { pid: d.pid, tmux: d.tmux.split(':')[0], status }
})

/** Every status file in the folder that names a session, by tmux name, its pid not yet checked. */
const readFolder = (dir: string): Map<string, StatusFile[]> => metered('claude status files', () => {
  const byTmux = new Map<string, StatusFile[]>()
  let names: string[]
  try { names = readdirSync(dir) } catch { return byTmux }
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    let file: StatusFile | null
    try { file = readStatusFile(join(dir, name)) } catch { continue }
    if (file) byTmux.set(file.tmux, [...byTmux.get(file.tmux) ?? [], file])
  }
  return byTmux
})

// The folders read once for the pass now running (withOneStatusRead), by folder; undefined outside one.
let shared: Map<string, Map<string, StatusFile[]>> | undefined

/**
 * Runs `fn` with one read of each status folder for every lookup inside it, dropped when `fn` returns or throws. For a pass that
 * only reports, over every session: each lookup checking the whole folder costs N x N checks on the daemon's one thread. A check made
 * before acting on a session (ending, restarting, typing into it) reads afresh: it stays outside.
 */
export function withOneStatusRead<T>(fn: () => T): T {
  if (shared) return fn()
  shared = new Map()
  try { return fn() } finally { shared = undefined }
}

function folder(dir: string): Map<string, StatusFile[]> {
  if (!shared) return readFolder(dir)
  let kept = shared.get(dir)
  if (!kept) shared.set(dir, kept = readFolder(dir))
  return kept
}

/** Every live claude running under that tmux name. The pid is checked at each lookup, inside a shared read too. */
export function liveClaudeStatuses(tmuxName: string, dir: string = join(claudeConfigDir(), 'sessions')): ClaudeLiveStatus[] {
  return (folder(dir).get(tmuxName) ?? []).filter(f => pidAlive(f.pid)).map(f => ({ ...f.status }))
}

export function readClaudeStatus(tmuxName: string, dir?: string): ClaudeLiveStatus | null {
  const live = liveClaudeStatuses(tmuxName, dir)
  // Two live claudes under one tmux name (split pane, manual claude): can't tell which is ours.
  return live.length === 1 ? live[0] : null
}
