/**
 * The board's holder groups as cases, for a layout that draws them small (HomeBoard.size): the needs of one case gathered into a block, its head over
 * its steps, as a small hand-off feed draws a case (shared/feed.ts handoffTree). Pure: the gateway draws the blocks.
 */
import { caseOf, type StepHolder } from './feed.js'
import { chipOfNeed, oldestFirst, type BoardChip, type BoardNeed } from './home-board.js'
import { dedupeHolds, type BoardHold } from './holds.js'
import type { Phase } from './phases.js'

/**
 * A block's head: the emoji of the session whose case it is, the case's key as its steps write it, its name, page and phase or label, and the builder on it,
 * each the case's own step's, else the first step's that has one. A keyless need has no key; the block of cards with no case is `decisions`.
 */
export type CaseBlockHead = { emoji?: string; key?: string; name?: string; url?: string; label?: string; phase?: Phase[]; chip?: BoardChip; holds?: BoardHold[]; notStarted?: true; decisions?: true }
/**
 * A case on the small board: its head and its steps, oldest first. A need with no key that is not a card (a session's line) is a block of its own, one step.
 * `id` is the case and the session it rolls up to, so a case drawn under two people counts once; a keyless block has none.
 */
export type CaseBlock = { id?: string; head: CaseBlockHead; steps: BoardNeed[] }

/** The key of a case a Slack tag opened, `TAG-<message ts>`: a timestamp, not a name. */
const SLACK_ASK_KEY = /^TAG-\d+(?:\.\d+)?$/i
/** What a block's head calls a case: its key, or "Slack ask" for a case a Slack tag opened (its name says which). */
export const caseWords = (key: string): string => SLACK_ASK_KEY.test(key) ? 'Slack ask' : key

/** The case a need is a step of: its key's, or a card's own case. */
const caseKey = (n: BoardNeed): string | undefined => n.key ? caseOf(n.key) : n.decision && n.case ? caseOf(n.case) : undefined
/**
 * The case a need is a step of, in the session it rolls up to: the one whose chip ends its line (its builder, else the session that sent it). A parent's item
 * that follows a builder and that builder's own step of the case are one case; two sessions that use the same key apart are two, as heldOf keeps them two items.
 */
const caseId = (n: BoardNeed): string | undefined => { const k = caseKey(n); return k ? `${chipOfNeed(n)?.name.toLowerCase() ?? ''}\n${k.toLowerCase()}` : undefined }
/** The block the cards with no case go in, last. */
const DECISIONS = '\0decisions'

/**
 * `needs` as case blocks, in the order of their oldest step: by case in the session each rolls up to (caseId), a card under its case's block, and the cards with
 * no case in one block at the end (head `decisions`). A step whose move another step of the block already says is drawn once (the one that says more).
 * `elsewhere`: the needs of the board's other groups, where a case none of `needs` names (only a card is on it here) finds its name and page.
 */
export function caseBlocks(needs: readonly BoardNeed[], elsewhere: readonly BoardNeed[] = []): CaseBlock[] {
  const byCase = new Map<string, BoardNeed[]>()
  for (const [n, need] of oldestFirst(needs).entries()) {
    const k = caseId(need) ?? (need.decision ? DECISIONS : `\0need\n${n}`)
    byCase.set(k, [...byCase.get(k) ?? [], need])
  }
  const blocks = [...byCase.entries()].filter(([k]) => k !== DECISIONS).map(([k, steps]): CaseBlock => {
    const once = onceEach(ownWords(steps))
    return { ...(caseId(once[0]!) ? { id: k } : {}), head: headOf(steps, elsewhere.filter(e => caseId(e) === k)), steps: once }
  })
  const cards = byCase.get(DECISIONS)
  return cards ? [...blocks, { head: { decisions: true }, steps: cards }] : blocks
}

/**
 * A parent's step that follows a builder (its chip is the builder, not the session that sent it) says the builder's turn in the parent's words: where the builder's
 * own steps of the case are in the block, they say it: the parent's is not drawn again, and the builder's items of its key that it stood for (`folded`) are drawn
 * in its place. The parent's item still names the case (headOf reads every step).
 */
function ownWords(steps: readonly BoardNeed[]): BoardNeed[] {
  const followed = (n: BoardNeed) => !!n.chip && n.chip.name.toLowerCase() !== n.session?.name.toLowerCase()
  const builders = new Set(steps.filter(n => n.session && !followed(n)).map(n => n.session!.name.toLowerCase()))
  const droppedWaits: BoardNeed[] = []
  const kept = steps.flatMap(n => {
    if (followed(n) && builders.has(n.chip!.name.toLowerCase())) {
      if (n.waitLine || n.meanwhile) droppedWaits.push(n)
      return n.folded ?? []
    }
    return [n]
  })
  // Carry wait status / meanwhile from a dropped parent restatement onto the builder's own matching step (or first step) so turn waits never vanish when a builder also sends its own overview items.
  for (const w of droppedWaits) {
    const builder = w.chip!.name.toLowerCase()
    const own = kept.filter(s => s.session?.name.toLowerCase() === builder)
    const target = own.find(s => s.text.trim().toLowerCase() === w.text.trim().toLowerCase()) ?? own[0]
    if (!target) continue
    const idx = kept.indexOf(target)
    kept[idx] = {
      ...target,
      ...(!target.waitLine && w.waitLine ? { waitLine: w.waitLine } : {}),
      ...(!target.meanwhile && w.meanwhile ? { meanwhile: w.meanwhile } : {}),
    }
  }
  return kept
}

/** The steps with each move once: of two that say the same move, the one with more to draw (where it is done, its act, its wait), in the place and wait of the first. */
function onceEach(steps: readonly BoardNeed[]): BoardNeed[] {
  const out = new Map<string, BoardNeed>()
  const weight = (n: BoardNeed) => Number(!!n.direct) + Number(!!n.act) + Number(!!n.waitLine) + Number(!!n.meanwhile)
  for (const s of steps) {
    const k = s.text.trim().toLowerCase()
    const had = out.get(k)
    if (!had) out.set(k, s)
    else {
      const win = weight(s) > weight(had) ? s : had
      const lose = win === s ? had : s
      const mergedHolds = dedupeHolds([...(win.holds ?? []), ...(lose.holds ?? [])])
      out.set(k, {
        ...win,
        since: had.since,
        ...(had.wait ? { wait: had.wait } : {}),
        ...(!win.waitLine && lose.waitLine ? { waitLine: lose.waitLine } : {}),
        ...(!win.meanwhile && lose.meanwhile ? { meanwhile: lose.meanwhile } : {}),
        ...(mergedHolds.length ? { holds: mergedHolds } : {}),
      })
    }
  }
  return [...out.values()]
}

function headOf(steps: readonly BoardNeed[], elsewhere: readonly BoardNeed[]): CaseBlockHead {
  const first = steps[0]!
  const chip = chipOfNeed(first)
  const emoji = steps.find(s => s.emoji)?.emoji
  const notStarted = steps.some(s => s.notStarted) ? true as const : undefined
  const holds = dedupeHolds(steps.flatMap(s => s.holds ?? []))
  const key = caseKey(first)
  if (!key) return { ...(emoji ? { emoji } : {}), ...(first.label ? { label: first.label } : {}), ...(first.phase ? { phase: first.phase } : {}), ...(chip ? { chip } : {}), ...(holds.length ? { holds } : {}), ...(notStarted ? { notStarted } : {}) }
  const all = [...steps, ...elsewhere].filter(s => s.key)
  const own = all.find(s => s.key!.toLowerCase() === key.toLowerCase())
  const pick = <K extends 'name' | 'url' | 'label' | 'phase'>(f: K): BoardNeed[K] => (own?.[f] !== undefined ? own : all.find(s => s[f] !== undefined))?.[f]
  const [name, url, label, phase] = [pick('name'), pick('url'), pick('label'), pick('phase')]
  return { ...(emoji ? { emoji } : {}), key, ...(name ? { name } : {}), ...(url ? { url } : {}), ...(label ? { label } : {}), ...(phase ? { phase } : {}), ...(chip ? { chip } : {}), ...(holds.length ? { holds } : {}), ...(notStarted ? { notStarted } : {}) }
}

/** How many cases `blocks` hold: a case drawn under two people once, each keyless block once. */
export const caseCount = (blocks: readonly CaseBlock[]): number => new Set(blocks.flatMap(b => b.id ? [b.id] : [])).size + blocks.filter(b => !b.id).length

/** On others by whom each step waits on: each person, a live session or someone outside hydra, with their cases, in the order of their oldest step. */
export function byHolder(needs: readonly BoardNeed[], elsewhere: readonly BoardNeed[] = []): { holder: StepHolder; blocks: CaseBlock[] }[] {
  const out = new Map<string, { holder: StepHolder; needs: BoardNeed[] }>()
  for (const n of oldestFirst(needs)) {
    const name = n.holder!
    const holder: StepHolder = n.holderSession ? { session: name } : { outside: name }
    const k = JSON.stringify(holder).toLowerCase()
    out.set(k, { holder: out.get(k)?.holder ?? holder, needs: [...out.get(k)?.needs ?? [], n] })
  }
  return [...out.values()].map(g => ({ holder: g.holder, blocks: caseBlocks(g.needs, [...needs, ...elsewhere]) }))
}
