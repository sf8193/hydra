/**
 * Where a case stands (`phase`): a closed set of phases, each with the dot a board line draws before its tag. A case on two tracks (its cause and its impact)
 * sends two (`["fixed", "deciding"]`): the tag reads both, and the dot is the one of the phase further behind, since the case is as far along as its slower track.
 * The one place the phases are told. Pure.
 */

/** Every phase in the order a case moves through them, with its dot. */
export const PHASES = [
  { phase: 'investigating', dot: '🔴' },
  { phase: 'deciding', dot: '🟠' },
  { phase: 'fixing', dot: '🟡' },
  { phase: 'remediating', dot: '🔵' },
  { phase: 'fixed', dot: '🟢' },
  { phase: 'complete', dot: '🟢' },
] as const
export type Phase = (typeof PHASES)[number]['phase']
export const PHASE_NAMES: readonly Phase[] = PHASES.map(p => p.phase)
/** The most phases one item sends: one per track. */
export const PHASE_TRACKS = 2

const rank = (p: Phase): number => PHASE_NAMES.indexOf(p)

/** Whether every track of `phase` is `complete`: `fixed` still leaves room for verification on `"me"`, and a two-track case with an unfinished track (`["complete", "deciding"]`) is not complete. */
export const isCompletePhase = (phase?: readonly Phase[]): boolean => Array.isArray(phase) && !!phase.length && phase.every(p => p === 'complete')

/** A sent `phase` read: absent when not sent, one or two phases when it is a phase or a list of one or two, else why not. */
export function readPhase(raw: unknown): { phase?: Phase[] } | { why: string } {
  if (raw === undefined || raw === null) return {}
  const list = Array.isArray(raw) ? raw : [raw]
  const ok = list.length >= 1 && list.length <= PHASE_TRACKS && list.every(p => PHASE_NAMES.includes(p as Phase))
  return ok ? { phase: list as Phase[] } : { why: `phase must be one of ${PHASE_NAMES.join(', ')}, or a list of ${PHASE_TRACKS} of them (one per track: ["fixed", "deciding"])` }
}

/**
 * The tag a line draws after an item's name, and the dot before it: the label as sent (or a trouble hydra put there), then the phases joined by ` · `; the dot is
 * the phase's, the one further behind of two. An item with no phase has no dot, and its tag is its label alone, as it always was. A stored phase this build does
 * not know (a sessions file a later build wrote, read after a rollback) is skipped.
 */
export function tagOf(i: { label?: string; phase?: readonly Phase[] }): { dot?: string; text?: string } {
  const known = Array.isArray(i.phase) ? i.phase.filter(p => PHASE_NAMES.includes(p)) : []
  const words = known.length ? known.join(' · ') : undefined
  const text = [i.label, words].filter(Boolean).join(' · ') || undefined
  if (!known.length) return text ? { text } : {}
  const behind = [...known].sort((a, b) => rank(a) - rank(b))[0]!
  return { dot: PHASES[rank(behind)]!.dot, ...(text ? { text } : {}) }
}
