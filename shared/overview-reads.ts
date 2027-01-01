/**
 * Whether an overview's items read as acts to someone who was not there (pattern 25, "A need reads as an act"): each item is a **name** (2 to 4 words), an
 * **act** (the `move`: what the holder does, verb first, one ask) and a **link** (`move_url`) where the operator does it. The schema text teaches this; this is the
 * check on what was sent. `readNotes` and `turnNotes` warn: the item is drawn as sent, and the result says how to fix each one. `deadAsk` refuses. Pure: no I/O.
 *
 * Only clear cases warn. A false warning teaches agents to ignore the true ones, so a miss is better than a misfire: there is no list of verbs (a verb the list lacks, or
 * another language, would misfire).
 */
import type { SentItem } from './home-board.js'
import { ACT_PAIRS, isCardAct } from './acts.js'
import { isCompletePhase } from './phases.js'

/** A move that starts with a word that plainly is not an act: a wait, a possessive, an article, a conjunction. */
const NOT_AN_ACT = /^(?:waiting|wait\s+(?:for|on)|pending|your|my|the|a|an|if|when|once|after|still|then|and|or)\b/i
/** Two asks in one move: a `;`, or a sequence joined by "then". A bare "and" is not one: "approve the names and picks" is one ask. */
const twoAsks = (move: string): boolean => /;\s*\S/.test(move) || /\s(?:and\s+)?then\s/i.test(move)
/** Words only the agent can read: its own "I'm", "I'll" or "my", and a condition on what someone else says. */
const AGENT_ONLY = /\b(?:I'm|I'll|I've|my|mine)\b|\bif\s+\S+(?:\s+\S+){0,2}\s+(?:says|said|agrees|confirms|approves|replies)\b/
const PR = /\bPR\s*#?(\d+)\b|(?<![\w&])#(\d{3,})\b/g
const TICKET = /\b([A-Z][A-Z0-9]+)-(\d+)\b/g
/** Whether an item or turn is a wait that expects `meanwhile`: a scheduled check (`waitUntil`), or held by someone outside (`{ external }`). */
const isWaiting = (x: { holder?: unknown; waitUntil?: number }): boolean => x.waitUntil !== undefined || (typeof x.holder === 'object' && x.holder !== null)

/** What reads badly in one item, each with how to fix it. */
function problems(i: SentItem): string[] {
  const out: string[] = []
  const move = i.move.trim()
  const linked = [i.url, i.moveUrl, ...(i.links ?? [])].filter((x): x is string => !!x)
  if (i.holder === 'you') {
    // With an act its bold label is the verb ("**Send Slack** to Ops: the wire cancel answer"): the move is the act's object.
    if (!i.act && NOT_AN_ACT.test(move)) out.push('the move is not an act for the operator: start it with the verb the operator does ("approve the refund")')
    if (twoAsks(move)) out.push('the move holds two asks: one item per ask')
    if (!i.moveUrl && !i.url && !i.links?.length) out.push('no move_url: link where the operator does it (the PR to merge, the form, your thread)')
    if (!i.name) out.push('no name: add 2 to 4 words that say what it is')
    if (!i.act) out.push(`no act: say what kind of act it is, act: { verb, via }, one of ${ACT_PAIRS}`)
  }
  if (i.holder === 'me' && isCompletePhase(i.phase)) out.push(`complete (${i.phase!.join(' · ')}) while still held by "me": remove the item if done, or move holder to who has the next step`)
  if (!i.meanwhile && isWaiting(i)) out.push('waiting with no meanwhile: say what is happening meanwhile (e.g. "idle, nothing else to do")')
  if (AGENT_ONLY.test(`${i.name ?? ''} ${move}`)) out.push('it says what only you know ("I\'m", "my", or a condition on someone\'s answer): write it so a reader who was not there understands it')
  const text = `${i.name ?? ''} ${move}`
  for (const m of text.matchAll(PR)) {
    const n = m[1] ?? m[2]
    if (!linked.some(l => new RegExp(`/pull/${n}\\b`).test(l))) out.push(`PR ${n} is named but not linked: put its URL in move_url or links`)
  }
  // A ticket counts only when it is of the item's own tracker (its key's prefix): "UTF-8" and "SHA-256" are not tickets.
  const tracker = /^([A-Z][A-Z0-9]+)-\d+$/.exec(i.key)?.[1]
  for (const [k, prefix] of text.matchAll(TICKET)) if (prefix === tracker && i.key !== k && !linked.some(l => l.includes(k))) out.push(`${k} is named but not linked: put its URL in url or links`)
  return [...new Set(out)]
}

/** What backs an item: `card`, an open decision card of its thread filed under its key; `reply`, a link to the reply that carried it; `decisions`, whether the decision tool is on. */
export type Backing = { card: () => boolean; reply: boolean; decisions: boolean }

/** Why an item held by "you" gives the operator nothing to tap, or undefined when it does: an answer on a card that is not open, or an approval with no place to give it. */
export function deadAsk(i: Pick<SentItem, 'holder' | 'act' | 'moveUrl' | 'url'>, { card, reply, decisions }: Backing): string | undefined {
  if (i.holder !== 'you' || !i.act) return undefined
  if (isCardAct(i.act)) return card() ? undefined : decisions
    ? 'decide/card, but this thread has no open decision card whose case is this key: use the decision tool to ask for a choice (its card appears on the board by itself), and leave this item out'
    : 'decide/card, but decision cards are turned off: send the act that fits, with a move_url where the operator does it'
  if (i.act.via === 'thread' && !i.moveUrl && !i.url && !reply && !card()) return `${i.act.verb}/${i.act.via}, but nothing for the operator to open: add a move_url (http(s)) where they approve${decisions ? ', or use the decision tool to ask for the approval' : ''}`
  return undefined
}

/** What reads badly in a session's own turn, each with how to fix it: for "you", an act and a verb-first next; for a step that waits (wait_until or an external holder), a meanwhile. */
export function turnNotes(t: { holder?: unknown; next: string; act?: unknown; waitUntil?: number; meanwhile?: string }): string[] {
  const out: string[] = []
  if (t.holder === 'you' && t.next.trim()) {
    if (!t.act && NOT_AN_ACT.test(t.next.trim())) out.push('next is not an act for the operator: start it with the verb the operator does ("approve the refund"), or send an act')
    if (!t.act) out.push(`no act: say what kind of act next is, act: { verb, via }, one of ${ACT_PAIRS}`)
  }
  if (!t.meanwhile && isWaiting(t)) out.push('waiting with no meanwhile: say what you are doing meanwhile (e.g. "idle, nothing else to do")')
  return out.length ? [`your turn reads badly: ${out.join(' · ')}`] : []
}

/** One note per item that reads badly, in the order sent: "item K reads badly: <problem> · <problem>". Empty when every item reads well. */
export function readNotes(items: readonly SentItem[]): string[] {
  return items.flatMap(i => { const p = problems(i); return p.length ? [`item ${i.key} reads badly: ${p.join(' · ')}`] : [] })
}
