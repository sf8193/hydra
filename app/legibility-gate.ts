// Experimental two-layer legibility gate on the daemon side:
// 1. `recordLegibilityGate`: handles the hydra mod's `report_legibility_gate` call for engines with `runsHydraMod: true`.
// 2. `withDaemonLegibilityGate`: runs the same shared rules (`shared/legibility.ts`) at tool dispatch (`app/bridge-dispatch.ts`)
//    for engines without mod hooks (`runsHydraMod: false`, e.g. agy, Codex, omp), failing open on any internal error.

import { STATE_DIR } from '../infra/config.js'
import { legibilityGateEnabled } from '../infra/hydra-config.js'
import { appendLegibilityLog, type LegibilityAudience, type LegibilityLogEntry } from '../infra/legibility-log.js'
import { registry } from '../sessions/registry.js'
import { nowDate, nowMs } from '../shared/clock.js'
import { engineProfile } from '../shared/engines/index.js'
import {
  checkSkipRules,
  createLegibilityState,
  evaluateLegibility,
  hasActiveDeny,
  matchGatedTool,
  targetKeyOf,
  type LegibilityReportArgs,
  type LegibilityState,
} from '../shared/legibility.js'
import type { ToolArgsMap } from '../shared/tool-args.js'

const MAX_FIRST_LINE_CHARS = 200
const clip = (s: string): string => s.length > MAX_FIRST_LINE_CHARS ? `${s.slice(0, MAX_FIRST_LINE_CHARS - 1)}…` : s

type GateableResult = { content: Array<{ type: string; text: string }>; isError?: boolean; sentIds?: string[] }

function writeLegibilityEntry(
  callerSessionId: string | undefined,
  args: ToolArgsMap['report_legibility_gate'] | LegibilityReportArgs,
  stateDir = STATE_DIR,
): void {
  const session = (callerSessionId && registry.get(callerSessionId)?.tmuxName) || callerSessionId || 'main'
  const audience: LegibilityAudience = args.audience === 'others' ? 'others' : 'operator'
  const layer: 1 | 2 | null = args.layer === 1 || args.layer === 2 ? args.layer : null
  const logFullText = !args.passed || args.changed !== undefined
  const entry: LegibilityLogEntry = {
    ts: nowDate().toISOString(),
    session,
    tool: args.tool,
    audience,
    layer,
    rules_fired: args.rules_fired,
    hard_rules_fired: args.hard_rules_fired,
    soft_rules_fired: args.soft_rules_fired,
    len_before: args.len_before,
    first_line_before: clip(args.first_line_before),
    ...(logFullText && args.text_before !== undefined ? { text_before: args.text_before } : {}),
    passed: args.passed,
    ...(args.len_after !== undefined ? { len_after: args.len_after } : {}),
    ...(args.first_line_after !== undefined ? { first_line_after: clip(args.first_line_after) } : {}),
    ...(logFullText && args.text_after !== undefined ? { text_after: args.text_after } : {}),
    ...(args.changed !== undefined ? { changed: args.changed } : {}),
  }
  appendLegibilityLog(entry, stateDir)
}

export function recordLegibilityGate(
  callerSessionId: string | undefined,
  args: ToolArgsMap['report_legibility_gate'],
  stateDir = STATE_DIR,
): string {
  if (!legibilityGateEnabled()) throw new Error('report_legibility_gate is disabled ([experiments] legibility_gate is off)')
  writeLegibilityEntry(callerSessionId, args, stateDir)
  return 'recorded'
}

// Per-session gate state for engines without mod hooks (`runsHydraMod: false`).
const daemonStates = new Map<string, LegibilityState>()

function stateFor(sessionId: string): LegibilityState {
  let state = daemonStates.get(sessionId)
  if (!state) {
    // Prune sessions gone from the registry opportunistically so long-running daemons never accumulate stale state.
    for (const id of daemonStates.keys()) {
      const info = registry.get(id)
      if (!info) daemonStates.delete(id)
    }
    state = createLegibilityState()
    daemonStates.set(sessionId, state)
  }
  return state
}

/** Test seam: clears daemon-side legibility gate state for one session or all sessions. */
export function _resetDaemonLegibilityState(sessionId?: string): void {
  if (sessionId === undefined) daemonStates.clear()
  else daemonStates.delete(sessionId)
}

function appendSoftNote<T extends GateableResult>(result: T, softNote: string): T {
  const firstTextIdx = result.content.findIndex(c => c.type === 'text')
  const content = firstTextIdx >= 0
    ? result.content.map((c, i) => i === firstTextIdx ? { ...c, text: c.text ? `${c.text}\n\n${softNote}` : softNote } : c)
    : [...result.content, { type: 'text', text: softNote }]
  return { ...result, content }
}

/**
 * Runs the experimental legibility gate around a parsed Hydra tool call for sessions whose engine
 * does not load hydra's mod (`runsHydraMod: false`). Fails open on any internal gate error.
 */
export async function withDaemonLegibilityGate<T extends GateableResult>(
  callerSessionId: string | undefined,
  toolName: string,
  args: Record<string, unknown>,
  run: () => Promise<T>,
  stateDir = STATE_DIR,
): Promise<T> {
  if (!callerSessionId || !legibilityGateEnabled()) return run()

  let softNote: string | undefined
  try {
    const info = registry.get(callerSessionId)
    const gated = !engineProfile(info?.engine).runsHydraMod ? matchGatedTool(toolName) : undefined
    if (gated) {
      const now = nowMs()
      const state = stateFor(callerSessionId)
      const targetKey = targetKeyOf(gated, args)
      const target = checkSkipRules(gated, args, { hasPendingDeny: hasActiveDeny(state, targetKey, now) })
      if (!target.skip) {
        const decision = evaluateLegibility(state, gated, target.audience, target.targetKey, target.text, now)
        writeLegibilityEntry(callerSessionId, decision.logEntry, stateDir)
        decision.commit()
        if (decision.action === 'deny') {
          return { content: [{ type: 'text', text: decision.denyReason }], isError: true } as T
        }
        softNote = decision.softNote
      }
    }
  } catch (err) {
    // Fail open: a message must never be lost to a gate error.
    process.stderr.write(`daemon: legibility-gate error (allowed): ${err instanceof Error ? err.message : String(err)}\n`)
  }

  const result = await run()
  if (softNote && !result.isError) return appendSoftNote(result, softNote)
  return result
}
