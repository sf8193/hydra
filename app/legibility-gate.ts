// Handles the hydra mod's `report_legibility_gate` call: checks that `[experiments] legibility_gate`
// is on, resolves the caller's session name, and appends one JSONL line to `<state dir>/legibility-gate.jsonl`.

import { STATE_DIR } from '../infra/config.js'
import { legibilityGateEnabled } from '../infra/hydra-config.js'
import { appendLegibilityLog, type LegibilityAudience, type LegibilityLogEntry } from '../infra/legibility-log.js'
import { registry } from '../sessions/registry.js'
import { nowDate } from '../shared/clock.js'
import type { ToolArgsMap } from '../shared/tool-args.js'

const MAX_FIRST_LINE_CHARS = 200
const clip = (s: string): string => s.length > MAX_FIRST_LINE_CHARS ? `${s.slice(0, MAX_FIRST_LINE_CHARS - 1)}…` : s

export function recordLegibilityGate(
  callerSessionId: string | undefined,
  args: ToolArgsMap['report_legibility_gate'],
  stateDir = STATE_DIR,
): string {
  if (!legibilityGateEnabled()) throw new Error('report_legibility_gate is disabled ([experiments] legibility_gate is off)')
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
  return 'recorded'
}
