// decisions.json: one record per decision a session asked the operator, keyed by id, with its state. The record is written once its
// card has posted; only app/decisions.ts writes it.
import { readFileSync } from 'fs'
import { join } from 'path'
import { atomicWriteFileSync } from './atomic-write.js'

export const DECISIONS_FILE = 'decisions.json'
/** Options are lettered a-d: four buttons fit one row on every platform. */
export const LETTERS = ['a', 'b', 'c', 'd'] as const
export type Letter = typeof LETTERS[number]
/** One answer; the latest counts. `by` says how it came: the hit rate is reported for each. */
export type Answer = { choice: Letter; by: 'tap' | 'typed'; userId: string; at: string }
export type DecisionState = 'open' | 'answered'
/** `pick`: the session's guess at what the operator would choose. `rule`: the rule of the operator's it relied on, never shown on the card. */
export type Decision = {
  id: string; session: string; thread: string
  question: string; context?: string; options: string[]; pick: Letter; rule?: string
  askedAt: string; state: DecisionState; answers: Answer[]
}
export type Decisions = Record<string, Decision>

/** No file yet is no decisions. A file that can't be read or parsed throws: reading it as empty would let the next write erase it. */
export function readDecisions(stateDir: string): Decisions {
  let text: string
  try { text = readFileSync(join(stateDir, DECISIONS_FILE), 'utf8') } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw e
  }
  return JSON.parse(text) as Decisions
}

export const writeDecisions = (stateDir: string, all: Decisions) => atomicWriteFileSync(join(stateDir, DECISIONS_FILE), JSON.stringify(all, null, 1), 0o600)

export const latest = (d: Decision): Answer | undefined => d.answers.at(-1)
export const optionOf = (d: Decision, choice: Letter): string => d.options[LETTERS.indexOf(choice)]

/** Decisions still waiting on the operator, oldest first. */
export function openDecisions(stateDir: string): Decision[] {
  return Object.values(readDecisions(stateDir)).filter(d => d.state === 'open').sort((a, b) => a.askedAt.localeCompare(b.askedAt))
}

/** How often the session's pick, its guess at what the operator would choose, was what the operator chose: by tap and by typed reply. */
export function pickHits(stateDir: string): Record<Answer['by'], { hits: number; answered: number }> {
  const out = { tap: { hits: 0, answered: 0 }, typed: { hits: 0, answered: 0 } }
  for (const d of Object.values(readDecisions(stateDir))) {
    const a = latest(d)
    if (!a) continue
    out[a.by].answered++
    if (a.choice === d.pick) out[a.by].hits++
  }
  return out
}
