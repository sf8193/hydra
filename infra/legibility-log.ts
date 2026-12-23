// JSONL log for the experimental legibility gate hook: one line per gated outgoing chat call,
// appended atomically under <state dir>/legibility-gate.jsonl. Never throws — logging must
// never drop a message or fail a gate.

import { appendFileSync, mkdirSync } from 'fs'
import { dirname, join } from 'path'
import { STATE_DIR } from './config.js'

export const LEGIBILITY_LOG_FILE = 'legibility-gate.jsonl'

export const legibilityLogPath = (stateDir = STATE_DIR): string => join(stateDir, LEGIBILITY_LOG_FILE)

export type LegibilityAudience = 'operator' | 'others'

export type LegibilityLogEntry = {
  ts: string
  session: string
  tool: string
  audience: LegibilityAudience
  layer: 1 | 2 | null
  rules_fired: string[]
  hard_rules_fired: string[]
  soft_rules_fired: string[]
  len_before: number
  first_line_before: string
  text_before?: string
  passed: boolean
  len_after?: number
  first_line_after?: string
  text_after?: string
  changed?: boolean
}

export function appendLegibilityLog(entry: LegibilityLogEntry, stateDir = STATE_DIR): void {
  const path = legibilityLogPath(stateDir)
  try {
    mkdirSync(dirname(path), { recursive: true })
    appendFileSync(path, JSON.stringify(entry) + '\n')
  } catch (err) {
    process.stderr.write(`daemon: legibility-gate log write failed (${path}): ${err instanceof Error ? err.message : err}\n`)
  }
}
