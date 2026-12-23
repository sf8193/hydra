/**
 * The board's holder groups as cases, for a layout that draws them small (HomeBoard.size): the needs of one case gathered into a block, its head over
 * its steps, as a small hand-off feed draws a case (shared/feed.ts handoffTree). Pure: the gateway draws the blocks.
 */
import { caseOf, type StepHolder } from './feed.js'
import { chipOfNeed, oldestFirst, type BoardChip, type BoardNeed } from './home-board.js'
import type { Phase } from './phases.js'

/** A block's head: the case's key as its steps write it, its name, page and phase or label, and the builder on it, each the case's own step's, else the first step's that has one. A keyless need has no key. */
export type CaseBlockHead = { key?: string; name?: string; url?: string; label?: string; phase?: Phase[]; chip?: BoardChip }
/**
 * A case on the small board: its head and its steps, oldest first. A need with no key (a session's line, a card) is a block of its own, one step.
 * `id` is the case and the session it rolls up to, so a case drawn under two people counts once; a keyless block has none.
 */
export type CaseBlock = { id?: string; head: CaseBlockHead; steps: BoardNeed[] }

/** The key of a case a Slack tag opened, `TAG-<message ts>`: a timestamp, not a name. */
const SLACK_ASK_KEY = /^TAG-\d+(?:\.\d+)?$/i
/** What a block's head calls a case: its key, or "Slack ask" for a case a Slack tag opened (its name says which). */
export const caseWords = (key: string): string => SLACK_ASK_KEY.test(key) ? 'Slack ask' : key

/** The case a keyed need is a step of, in the session it rolls up to: two sessions with the same key are two cases, as heldOf keeps them two items. */
const caseId = (n: BoardNeed): string | undefined => n.key ? `${n.session?.name.toLowerCase() ?? ''}\n${caseOf(n.key).toLowerCase()}` : undefined

/** `needs` as case blocks: by caseOf of their key in the session each rolls up to, the blocks in the order of their oldest step. */
export function caseBlocks(needs: readonly BoardNeed[]): CaseBlock[] {
  const byCase = new Map<string, BoardNeed[]>()
  for (const [n, need] of oldestFirst(needs).entries()) {
    const k = caseId(need) ?? `\0need\n${n}`
    byCase.set(k, [...byCase.get(k) ?? [], need])
  }
  return [...byCase.values()].map(steps => ({ ...(caseId(steps[0]!) ? { id: caseId(steps[0]!)! } : {}), head: headOf(steps), steps }))
}

/** How many cases `blocks` hold: a case drawn under two people once, each keyless block once. */
export const caseCount = (blocks: readonly CaseBlock[]): number => new Set(blocks.flatMap(b => b.id ? [b.id] : [])).size + blocks.filter(b => !b.id).length

function headOf(steps: readonly BoardNeed[]): CaseBlockHead {
  const first = steps[0]!
  if (!first.key) return { ...(chipOfNeed(first) ? { chip: chipOfNeed(first)! } : {}) }
  const key = caseOf(first.key)
  const own = steps.find(s => s.key!.toLowerCase() === key.toLowerCase())
  const pick = <K extends 'name' | 'url' | 'label' | 'phase'>(f: K): BoardNeed[K] => (own?.[f] !== undefined ? own : steps.find(s => s[f] !== undefined))?.[f]
  const chip = chipOfNeed(own ?? first)
  const [name, url, label, phase] = [pick('name'), pick('url'), pick('label'), pick('phase')]
  return { key, ...(name ? { name } : {}), ...(url ? { url } : {}), ...(label ? { label } : {}), ...(phase ? { phase } : {}), ...(chip ? { chip } : {}) }
}

/** On others by whom each step waits on: each person, a live session or someone outside hydra, with their cases, in the order of their oldest step. */
export function byHolder(needs: readonly BoardNeed[]): { holder: StepHolder; blocks: CaseBlock[] }[] {
  const out = new Map<string, { holder: StepHolder; needs: BoardNeed[] }>()
  for (const n of oldestFirst(needs)) {
    const name = n.holder!
    const holder: StepHolder = n.holderSession ? { session: name } : { outside: name }
    const k = JSON.stringify(holder).toLowerCase()
    out.set(k, { holder: out.get(k)?.holder ?? holder, needs: [...out.get(k)?.needs ?? [], n] })
  }
  return [...out.values()].map(g => ({ holder: g.holder, blocks: caseBlocks(g.needs) }))
}
