#!/usr/bin/env bun
// codex's hook (registered in per-session CODEX_HOME/hooks.json): records what codex says about its own session
// in the file HYDRA_CODEX_STATE names, where the daemon reads it (engines/codex-session.ts). Mirrors engines/agy-hook.ts:
// answers `{}` first so codex is never left waiting, keeps only `{ pid, threadId, transcriptPath, live, model }` (the rollout
// owns completion, timestamps, answers, and tokens), and ignores child `codex` runs inheriting HYDRA_CODEX_STATE.
import { readFileSync, renameSync, writeFileSync } from 'fs'
import { isCodexHookEvent } from './codex-events.js'

const event = process.argv[2]
const file = process.env.HYDRA_CODEX_STATE
const homeName = process.env.HYDRA_CODEX_HOME_NAME
process.stdout.write('{}')   // first: nothing below may leave codex unanswered
if (!file || !isCodexHookEvent(event)) process.exit(0)

let input: { session_id?: unknown; transcript_path?: unknown; model?: unknown; agent_id?: unknown; source?: unknown }
try { input = JSON.parse(readFileSync(0, 'utf8')) } catch { process.exit(0) }
// Subagent hooks run in the parent's pid with agent_id and the child's transcript_path; drop them like agy-hook.ts.
if (typeof input.agent_id === 'string' && input.agent_id) process.exit(0)
// Compaction fires SessionStart mid-turn while the rollout's task_started is still open; never flip live to idle.
if (event === 'SessionStart' && input.source === 'compact') process.exit(0)
let owner: number | undefined
try { owner = JSON.parse(readFileSync(file, 'utf8')).pid } catch {}
if (owner !== undefined && owner !== process.ppid) process.exit(0)
if (typeof input.session_id !== 'string' || !input.session_id || typeof input.transcript_path !== 'string' || !input.transcript_path) process.exit(0)

const state = {
  pid: process.ppid,
  threadId: input.session_id,
  transcriptPath: input.transcript_path,
  live: event === 'Stop' || event === 'SessionStart' ? 'idle' : 'working',
  ...(homeName ? { homeName } : {}),
  ...(typeof input.model === 'string' && input.model ? { model: input.model } : {}),
}
const temp = `${file}.${process.pid}.tmp`
writeFileSync(temp, JSON.stringify(state))
renameSync(temp, file)
