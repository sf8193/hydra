// A session's checklist of its work, which the web app shows as "3 of 6". The session sends it in its progress; hydra keeps it on the thread.

import { firstChars } from './text.js'

export const PLAN_MAX = 20
const STEP_MAX = 80
export const STATES = ['done', 'now', 'left'] as const
export type PlanStep = { step: string; state: typeof STATES[number] }
/** `at`: when the session last sent it, ms. */
export type Plan = { steps: PlanStep[]; at: number }

/** The list a session sent, or why it is not one. */
export function readPlan(raw: unknown): { steps: PlanStep[] } | { why: string } {
  if (!Array.isArray(raw) || raw.length > PLAN_MAX) return { why: `plan is a list of at most ${PLAN_MAX} steps` }
  const steps: PlanStep[] = []
  for (const item of raw as { step?: unknown; state?: unknown }[]) {
    const step = typeof item?.step === 'string' ? item.step.trim() : ''
    const state = STATES.find(s => s === item?.state)
    if (!step || !state) return { why: `each plan step has a "step" and a "state": ${STATES.join(', ')}` }
    steps.push({ step: Array.from(step).length > STEP_MAX ? `${firstChars(step, STEP_MAX - 1)}…` : step, state })
  }
  return { steps }
}

/** A guest's thread is its host's, and so is its list. */
export const hasOwnPlan = (info: { sessionType?: string }): boolean => info.sessionType !== 'thread_guest'

/** With nothing under way (`rest`), no step is. */
export const atRest = (steps: readonly PlanStep[], rest: boolean): PlanStep[] => steps.map(s => rest && s.state === 'now' ? { ...s, state: 'left' } : s)

export const planCount = (steps: readonly PlanStep[]): string => `${steps.filter(s => s.state === 'done').length} of ${steps.length}`

/** For a successor's first prompt: without the list it would send one of only what is left, and the done steps would be gone. */
export const withPlanNotice = (prompt: string, plan: Plan | undefined): string => plan
  ? `${prompt}\n\nThe checklist your thread shows (progress.plan), which you go on keeping:\n${plan.steps.map(s => `- [${s.state}] ${s.step}`).join('\n')}`
  : prompt
