// Whether a review is converging. Each critique ends with a line `Structural: <n> · Bounded: <m>`: the findings
// still open, by severity. hydra reads the counts off the critic's recorded verdicts, so the trend is derived
// from the record, never kept beside it.

import { verdicts } from './protocol-types.js'

export type FindingCounts = { structural: number; bounded: number }
type Decision = { phase: string; role: string; value: string; because: string }

/** How many critiques back the structural count is compared with: a critique no lower than that one has stalled. */
export const STALL_ROUNDS = 3

// The final line: an optional markdown lead (heading, bullet, `1.`, emphasis; not a quote), then the counts, nothing after.
const COUNTS_LINE = /^[ \t*_`#-]*(?:\d+\.[ \t]*)?[*_`]*structural[ \t:*_`]*(\d+)[ \t*_`]*[·•,;|/-]?[ \t*_`]*bounded[ \t:*_`]*(\d+)[ \t*_`.]*$/i
// A line of its own: an optional markdown lead (heading, quote, bullet, `1.`, emphasis), then the label.
const LEAD = String.raw`^[ \t>*_\x60#-]*(?:\d+\.[ \t]*)?[*_\x60]*`
const STUCK_LINE = new RegExp(LEAD + String.raw`stuck[*_\x60]*[ \t]*:[*_\x60]*[ \t]*\S`, 'im')
const STAGE_3_CLEAN = new RegExp(LEAD + String.raw`stage 3[*_\x60]*[ \t]*:[*_\x60]*[ \t]*clean\b`, 'im')

/** The counts a critique declares on its final non-empty line, or undefined when that line is not a counts line. */
export function findingCounts(text: string): FindingCounts | undefined {
  const last = text.trimEnd().split('\n').at(-1) ?? ''
  const m = COUNTS_LINE.exec(last)
  return m ? { structural: Number(m[1]), bounded: Number(m[2]) } : undefined
}

/** Whether a critique says in a line of its own why it is stuck (`Stuck: <why>`). */
export function saysStuck(text: string): boolean {
  return STUCK_LINE.test(text)
}

/** Whether a critique reports stage 3's pass clean (`Stage 3: clean`): the staged loop's last stage, nothing structural. */
export function stage3Clean(text: string): boolean {
  return STAGE_3_CLEAN.test(text)
}

/** The critic's verdicts, oldest first: its advance() records in critic_turn, never its extend_phase() requests. */
export const criticVerdicts = <D extends Decision>(decisions: readonly D[]): D[] => verdicts(decisions).filter(d => d.role === 'critic' && d.phase === 'critic_turn')

/** The counts of each critique so far, oldest first, read off the critic's recorded verdicts. */
export function countsByRound(decisions: readonly Decision[]): FindingCounts[] {
  return criticVerdicts(decisions).map(d => findingCounts(d.because)).filter((c): c is FindingCounts => c !== undefined)
}

/**
 * The structural count the next critique must go below: the count STALL_ROUNDS critiques back from it. Undefined
 * before there are that many, or when that count was 0 (new structural findings after none is not a stall).
 */
export function stallBar(trail: readonly FindingCounts[]): number | undefined {
  const then = trail.at(-STALL_ROUNDS)?.structural
  return then ? then : undefined
}

/** Whether a critique with `now`'s counts, after `trail`, has stalled: structural findings open, no fewer than the bar. */
export function stalled(trail: readonly FindingCounts[], now: FindingCounts): boolean {
  const bar = stallBar(trail)
  return bar !== undefined && now.structural >= bar
}

/** A non-approval that has stalled and says why it is stuck. */
function stuckVerdict(trail: readonly FindingCounts[], d: Decision): boolean {
  const now = findingCounts(d.because)
  return d.value !== 'approve' && !!now && stalled(trail, now) && saysStuck(d.because)
}

/** Whether this critique is a stalled `Stuck:` non-approval straight after another: the review cannot move, so it ends. */
export function stuckTwice(decisions: readonly Decision[], now: Decision): boolean {
  const trail = countsByRound(decisions)
  const prev = criticVerdicts(decisions).at(-1)
  return !!prev && stuckVerdict(trail, now) && stuckVerdict(trail.slice(0, -1), prev)
}

/** The findings still open at the critic's approval, when its last verdict approved. */
export function openAtApproval(decisions: readonly Decision[]): FindingCounts | undefined {
  const last = criticVerdicts(decisions).at(-1)
  return last?.value === 'approve' ? findingCounts(last.because) : undefined
}

/** The `Stuck:` line of the critic's last verdict, when it has one. */
export function stuckReason(decisions: readonly Decision[]): string | undefined {
  const last = criticVerdicts(decisions).at(-1)?.because ?? ''
  return last.split('\n').find(l => STUCK_LINE.test(l))?.replace(/^[ \t>*_`#-]*(?:\d+\.[ \t]*)?[*_`]*stuck[*_`]*[ \t]*:[*_`]*[ \t]*/i, '').trim()
}

/** `5s·9b → 2s·9b → 0s·3b` (s structural, b bounded), the last `max` rounds; earlier ones fold into `… →`. */
export function formatTrend(trail: readonly FindingCounts[], max = 5): string {
  const shown = trail.slice(-max).map(c => `${c.structural}s·${c.bounded}b`)
  return (trail.length > max ? '… → ' : '') + shown.join(' → ')
}
