/**
 * An item's act (`act: { verb, via }`): what kind of thing the holder does, and where. A closed set of pairs, each with the bold label a line draws before the move,
 * the icon its direct link draws in place of its kind's (shared/link-icons.ts), and the word that link reads. The one place the pairs are told. Pure.
 */

/** Every act: the verb, where it is done (`via`), the label drawn in bold, the icon, and the word its direct link reads (none: the link's own name, as a PR's `#12`). */
export const ACTS = [
  { verb: 'send', via: 'slack', label: 'Send Slack', icon: '🔗', word: 'draft' },
  { verb: 'send', via: 'email', label: 'Send email', icon: '✉️', word: 'draft' },
  { verb: 'run', via: 'task', label: 'Run task', icon: '⚙️', word: 'task' },
  { verb: 'merge', via: 'pr', label: 'Merge PR', icon: '🔀' },
  { verb: 'review', via: 'pr', label: 'Review PR', icon: '👀' },
  { verb: 'decide', via: 'card', label: 'Decide', icon: '🗳️', word: 'card' },
  { verb: 'approve', via: 'thread', label: 'Approve prod', icon: '✍️', word: 'thread' },
  { verb: 'login', via: 'page', label: 'Log in', icon: '🔑', word: 'page' },
  { verb: 'check', via: 'page', label: 'Check', icon: '👁️', word: 'page' },
  // Hand work on a bank's or vendor's website: an upload, a setting flipped, a button pressed.
  { verb: 'click', via: 'website', label: 'Click on website', icon: '🖱️', word: 'site' },
] as const satisfies readonly { verb: string; via: string; label: string; icon: string; word?: string }[]

type ActRow = (typeof ACTS)[number]
export type ActVerb = ActRow['verb']
export type ActVia = ActRow['via']
/** An item's act as sent and kept: one of ACTS' pairs. */
export type Act = { verb: ActVerb; via: ActVia }

/** The move a decision card is: a turn with this act is the card's own. */
export const isCardAct = (a: Act): boolean => a.verb === 'decide' && a.via === 'card'
export const ACT_VERBS: readonly ActVerb[] = [...new Set(ACTS.map(a => a.verb))]
export const ACT_VIAS: readonly ActVia[] = [...new Set(ACTS.map(a => a.via))]
/** The pairs as a session writes them, for the schema and a refusal: "send/slack, send/email, …". */
export const ACT_PAIRS = ACTS.map(a => `${a.verb}/${a.via}`).join(', ')


/** A sent `act` read: absent when not sent, the act when it is one of the pairs, else why not. */
export function readAct(raw: unknown): { act?: Act } | { why: string } {
  if (raw === undefined || raw === null) return {}
  const o = typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : undefined
  const row = o && ACTS.find(r => r.verb === o.verb && r.via === o.via)
  return row ? { act: { verb: row.verb, via: row.via } } : { why: `act must be { verb, via }, one of ${ACT_PAIRS}` }
}

/**
 * What a line draws of an act: the bold label before the move, and the icon and word of its direct link (the word: the link's own name, short, when the act has none).
 * None for no act, or for a pair this build does not know: a sessions file a later build wrote, read after a rollback, draws that item as if it had no act.
 */
export function actFace(a: Act | undefined, linkName: string): { label: string; icon: string; word: string } | undefined {
  const r = a && ACTS.find(x => x.verb === a.verb && x.via === a.via)
  if (!r) return undefined
  return { label: r.label, icon: r.icon, word: 'word' in r ? r.word : linkName.replace(/^PR\s+/, '') }
}
