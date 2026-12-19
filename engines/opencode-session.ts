// engines/opencode-session.ts
//
// Reads OpenCode's own record of a session: its SQLite store (opencode.db), which OpenCode writes as the turn runs. Each turn appends rows to
// `session_message`: the user's message, one `assistant` row per model request (its `tokens`), then an `idle` row when the turn is over. The
// assistant's text is in `session_part`. hydra names each session's OpenCode id itself (`ses_hydra_<hydra id>`) and keeps it in a file per
// hydra session, because a resumed session continues its predecessor's OpenCode session under its own hydra id.

import { Database } from 'bun:sqlite'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'
import { STATE_DIR } from '../infra/config.js'

const idDir = (): string => join(STATE_DIR, 'opencode-sessions')

/** The OpenCode session id hydra gives a fresh session: OpenCode takes any id that starts `ses`. */
export const freshOpencodeId = (sessionId: string): string => `ses_hydra_${sessionId.replace(/-/g, '')}`

/** The OpenCode session a hydra session runs: the one its launch recorded. Null before its launch. */
export function opencodeIdOf(sessionId: string): string | null {
  try { return readFileSync(join(idDir(), sessionId), 'utf8').trim() || null } catch { return null }
}

/** Record which OpenCode session a hydra session runs. */
export function recordOpencodeId(sessionId: string, opencodeId: string): void {
  mkdirSync(idDir(), { recursive: true, mode: 0o700 })
  writeFileSync(join(idDir(), sessionId), opencodeId + '\n', { mode: 0o600 })
}

/** Where OpenCode keeps its store: OPENCODE_DB when set, else its data folder (XDG_DATA_HOME, else ~/.local/share). Read per call, as OpenCode reads it per launch. */
export function opencodeDbPath(): string {
  return process.env.OPENCODE_DB || join(process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'opencode', 'opencode.db')
}

let open: { path: string; db: Database } | null = null
function db(): Database | null {
  const path = opencodeDbPath()
  if (open?.path === path) return open.db
  if (!existsSync(path)) return null
  try { open = { path, db: new Database(path, { readonly: true }) } } catch { return null }
  return open.db
}

type Row = { id: string; type: string; data: string }

function lastRows(opencodeId: string, limit: number): Row[] {
  try { return (db()?.query('select id, type, data from session_message where session_id = ? order by seq desc limit ?').all(opencodeId, limit) as Row[] | undefined) ?? [] } catch { return [] }
}

/** The JSON fields hydra reads from a message or part row; OpenCode writes more. */
type RowData = { time?: { created?: number }; text?: string; tokens?: { input?: number; cache?: { read?: number; write?: number } } }
const parse = (s: string): RowData => { try { const v: unknown = JSON.parse(s); return v && typeof v === 'object' ? v as RowData : {} } catch { return {} } }

/**
 * Whether the turn that answers a message delivered at sinceMs is over, and its answer: the session's last row is `idle`, written at or after
 * sinceMs, and the answer is the text of the assistant row before it.
 */
export function opencodeTurn(sessionId: string, sinceMs: number): { complete: boolean; text: string | null } {
  const ocId = opencodeIdOf(sessionId)
  if (!ocId) return { complete: false, text: null }
  const rows = lastRows(ocId, 50)
  const last = rows[0]
  if (last?.type !== 'idle' || (parse(last.data).time?.created ?? 0) < sinceMs) return { complete: false, text: null }
  const answer = rows.find(r => r.type === 'assistant')
  if (!answer) return { complete: true, text: null }
  let parts: Array<{ data: string }> = []
  try { parts = db()!.query("select data from session_part where message_id = ? and type = 'text' order by ordinal").all(answer.id) as Array<{ data: string }> } catch {}
  return { complete: true, text: parts.map(p => parse(p.data).text ?? '').join('') }
}

/** Tokens in context after the last request: its input plus both cache counters (as for Claude, infra/usage.ts). Null before the first request. */
export function opencodeContextTokens(sessionId: string): number | null {
  const ocId = opencodeIdOf(sessionId)
  if (!ocId) return null
  for (const r of lastRows(ocId, 50)) {
    if (r.type !== 'assistant') continue
    const t = parse(r.data).tokens
    if (t) return (t.input ?? 0) + (t.cache?.read ?? 0) + (t.cache?.write ?? 0)
  }
  return null
}
