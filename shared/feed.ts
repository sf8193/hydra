/**
 * A feed: the changes of sessions' state, posted as lines in one place (`[feeds.<id>]`). This is its pure half: what a feed is, and what changed
 * between two progresses of one session, and which of those changes are hand-offs. A gateway draws a change as a line (HomeDrawing.change) in the
 * board's own fields (shared/home-layout.ts), and a hand-off as a nested list (HomeDrawing.handoff).
 */
import { tagOf, type Phase } from './phases.js'
import { actFace, type Act } from './acts.js'
import { HOLDER_MARKS, itemAskKey, linkLabel, sameLink, type BoardChip, type OverviewHolder, type ProgressOverview, type SentItem } from './home-board.js'

/** Where a feed's lines go: one channel or thread (`platform` when the place named one), or each covered session's own thread (`place = "own"`). */
export type FeedPlace = { kind: 'channel'; channel: string; platform?: string } | { kind: 'own' }
/** Whose changes a feed posts: every session's; one specialist's sessions and the sessions under them (`specialist:<name>`); or only the sessions under them (`under:<name>`), never its own. */
export type FeedScope = 'all' | { specialist: string } | { under: string }
/**
 * What a feed posts (`style`): `changes`, a line per item or turn that changed, old → new (feedChanges); `handoffs`, only the steps that changed hands
 * and the cases that opened or closed, as case → holder → steps (feedHandoffs). The first is the default.
 */
export const FEED_STYLES = ['changes', 'handoffs'] as const
/** How a holder's steps are numbered when it holds two or more (`numbers`): ❶ to ⓴, or 1️⃣ to 🔟; past those, the number and a dot. The first is the default. */
export const STEP_NUMBERS = ['circles', 'keycaps'] as const
export type StepNumbers = (typeof STEP_NUMBERS)[number]
/**
 * How big a hand-off feed draws its cases (`size`): `normal`, a nested list; `small`, the same tree in the platform's small text where it has one,
 * each holder after › and every step on its own numbered ◦ line (handoffTree). The first is the default.
 */
export const HANDOFF_SIZES = ['normal', 'small'] as const
export type HandoffSize = (typeof HANDOFF_SIZES)[number]
/** What only a hand-off feed takes: how its steps are numbered, and how big it draws. */
export type HandoffStyle = { numbers: StepNumbers; size: HandoffSize }
/** A feed's style, with what only hand-offs take. */
export type FeedStyle = { kind: 'changes' } | ({ kind: 'handoffs' } & HandoffStyle)
/** `[feeds.<id>]`: where its lines go, whose changes they are, and what it posts of them. */
export type Feed = { id: string; place: FeedPlace; scope: FeedScope; style: FeedStyle }

/** One side of a change of holder: whose move it was or is, that the item is not started, or that the item was not there (`new` before it, `removed` after it). */
export type HolderSide = OverviewHolder | 'not_started' | 'new' | 'removed'
/** What changed from one value to another. `from` is absent when there was none, `to` when there is none now. */
export type Delta<T> = { from?: T; to?: T }

/** One line of a feed: an item, or a session's own turn (`turn`: its key is the session, so its line has no chip). Only what changed is set, apart from what names it. */
export type FeedChange = {
  key: string
  url?: string
  name?: string
  turn?: true
  holder?: Delta<HolderSide>
  label?: Delta<string>
  move?: Delta<string>
  /** Where the move is done now. */
  moveUrl?: string
  /** The session whose item it is. */
  chip?: BoardChip
}

/** What a feed reads of a session's progress. */
export type FeedState = { holder?: OverviewHolder; next: string; nextUrl?: string; phase?: Phase[]; overview?: Pick<ProgressOverview, 'items'>; /** The reply that first asked each item held by "you" (SessionProgress.askUrls). */ askUrls?: Readonly<Record<string, string>> }

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b)
export const delta = <T>(from: T | undefined, to: T | undefined): Delta<T> | undefined => same(from, to) ? undefined : { ...(from !== undefined ? { from } : {}), ...(to !== undefined ? { to } : {}) }
/** Whose an item is. One that names a builder and no holder follows that session, whose own changes are that session's lines; a not_started item has none. */
export const itemHolder = (i: SentItem): OverviewHolder | 'not_started' => i.notStarted ? 'not_started' : i.holder ?? { external: i.builder! }
/** The board's identity of an item, its key and holder (or not_started). */
const identity = (i: SentItem): string => JSON.stringify([i.key.toLowerCase(), i.notStarted ? 'not_started' : (i.holder ?? null)])
/** The items the board draws: the first of any that share an identity. */
const drawn = (o: FeedState['overview']): SentItem[] => (o?.items ?? []).filter((i, n, all) => all.findIndex(x => identity(x) === identity(i)) === n)

/**
 * Pairs items from `was` and `now` in the order the board draws them: exact (key, holder) matches first, then leftovers with the same key
 * changing hands, then removed items. One matcher shared by feeds and the progress log.
 */
export function matchItems(was: FeedState['overview'], now: FeedState['overview']): { was?: SentItem; now?: SentItem }[] {
  const after = drawn(now)
  const left = drawn(was)
  const take = (match: (i: SentItem) => boolean): SentItem | undefined => { const n = left.findIndex(match); return n < 0 ? undefined : left.splice(n, 1)[0] }
  // Exact matches first, so an item that stayed is never read as the one that changed hands.
  const before = new Map(after.flatMap(i => { const w = take(x => identity(x) === identity(i)); return w ? [[i, w] as const] : [] }))
  for (const i of after) if (!before.has(i)) { const w = take(x => x.key.toLowerCase() === i.key.toLowerCase()); if (w) before.set(i, w) }
  return [...after.map(i => ({ ...(before.get(i) ? { was: before.get(i) } : {}), now: i })), ...left.map(i => ({ was: i }))]
}

/** Two items as one line, or undefined when nothing a feed shows changed. */
function itemChange(was: SentItem | undefined, now: SentItem | undefined): FeedChange | undefined {
  const i = (now ?? was)!
  const holder = delta<HolderSide>(was ? itemHolder(was) : 'new', now ? itemHolder(now) : 'removed')
  // An item that is gone says only that: its last label and move are no longer true.
  const label = now && delta(was && tagOf(was).text, tagOf(now).text)
  const move = now && delta(was?.move, now.move)
  if (!holder && !label && !move) return undefined
  return { key: i.key, ...(i.url ? { url: i.url } : {}), ...(i.name ? { name: i.name } : {}), ...(holder ? { holder } : {}), ...(label ? { label } : {}), ...(move ? { move } : {}), ...(move && now?.moveUrl ? { moveUrl: now.moveUrl } : {}) }
}

/**
 * What changed from `was` to `now`, the session's own turn first, then its items in the order it sent them, then those it no longer sends.
 * An item is matched by its key and holder; one left over on each side with the same key is that item changing hands.
 * Undefined `was`: the session had said nothing, so all it says is new. Equal ends give no change, whatever came between.
 */
export function feedChanges(session: { name: string; url: string }, was: FeedState | undefined, now: FeedState): FeedChange[] {
  const holder = delta<HolderSide>(was?.holder, now.holder)
  const label = delta(was && tagOf(was).text, tagOf(now).text)
  const next = delta(was?.next || undefined, now.next || undefined)
  const turn: FeedChange[] = holder || label || next ? [{ key: session.name, url: session.url, turn: true, ...(holder ? { holder } : {}), ...(label ? { label } : {}), ...(next ? { move: next } : {}), ...(next && now.nextUrl ? { moveUrl: now.nextUrl } : {}) }] : []
  return [...turn, ...matchItems(was?.overview, now.overview).map(({ was: w, now: n }) => itemChange(w, n)).filter((c): c is FeedChange => !!c)]
}

/** A side of a holder change in words: the board's, or that the item is not started, new or removed. */
export const holderSideWords = (h: HolderSide, words: (h: OverviewHolder) => string): string => h === 'new' || h === 'removed' ? h : h === 'not_started' ? 'not started' : words(h)

/** A change as text: `old → new`; the new alone when there was none before; the old and `none` when there is none now. */
export const arrow = <T>(m: Delta<T> | undefined, show: (v: T, side: 'from' | 'to') => string): string | undefined =>
  !m ? undefined : [...(m.from !== undefined ? [show(m.from, 'from')] : []), m.to !== undefined ? show(m.to, 'to') : 'none'].join(' → ')

/** The longest an old move is drawn: enough to know it by, since the new one is what is read. */
export const OLD_MOVE_MAX = 60

/** Who holds a step, as a hand-off names them: the operator, a hydra session (by name, never "me"), or someone outside hydra. */
export type StepHolder = 'you' | { session: string } | { outside: string }
/**
 * One step of a case: its move, linked to `url`, and a second link (`direct`, where the move is done, named for what it opens) when there is one. A step the session asked of the
 * operator in a reply links to that reply, where it is explained, and its `move_url` is the second link; any other step links to its `move_url`.
 */
export type Step = { move: string; url?: string; direct?: { url: string; label: string }; /** The item's act (shared/acts.ts): its bold label before the move, its icon on the direct link. */ act?: Act }
/** A holder and every step of the case it holds now. */
export type HolderSteps = { holder: StepHolder; steps: Step[] }
/** A case in a hand-off post: its key, name and page, then the holders whose steps changed hands (You, then sessions, then outsiders), or `done` when it closed. */
export type Handoff = CaseHead & ({ holders: HolderSteps[] } | { done: true })

/** A case as its hand-off header names it: its key as its items write it, the short name the board draws beside the key, and its page. */
export type CaseHead = { key: string; name?: string; url?: string }

/** How a hand-off marks each kind of holder: the board's own marks for the operator and for a session, and 🌐 for anyone outside hydra. */
export const STEP_HOLDER_MARKS = { you: HOLDER_MARKS.you, session: HOLDER_MARKS.me, outside: '🌐' } as const
/** What the operator's holder row says. */
export const YOU_WORD = 'You'
/** The tag a small hand-off draws before the name of anyone outside hydra. */
export const OUTSIDE_TAG = 'External'
const NUMBER_GLYPHS: Readonly<Record<StepNumbers, readonly string[]>> = {
  circles: [...'❶❷❸❹❺❻❼❽❾❿⓫⓬⓭⓮⓯⓰⓱⓲⓳⓴'],
  keycaps: [...[1, 2, 3, 4, 5, 6, 7, 8, 9].map(d => `${d}\uFE0F\u20E3`), '🔟'],
}
/** The number of a holder's `n`th step (from 0), as the feed says: the one place the numbering is drawn. */
export const stepNumber = (n: number, numbers: StepNumbers): string => NUMBER_GLYPHS[numbers][n] ?? `${n + 1}.`
/** A holder row's mark and name: the operator is You, a session and an outsider by their name. */
export const stepHolderParts = (h: StepHolder): { mark: string; name: string } =>
  h === 'you' ? { mark: STEP_HOLDER_MARKS.you, name: YOU_WORD } : 'session' in h ? { mark: STEP_HOLDER_MARKS.session, name: h.session } : { mark: STEP_HOLDER_MARKS.outside, name: h.outside }
/** What a closed case says after its key. */
export const DONE_WORDS = '✅ done'

/** A blank a platform does not trim from the start of a line (Discord drops leading spaces): the braille blank, U+2800. */
export const BLANK = '\u2800'
/**
 * Each size's marks, the one place they are drawn. `normal`: a Markdown list, a lone step inline after its holder (`lone`). `small`: no list, so the indent is
 * blanks; a holder's name followed by › (`after`), anyone outside hydra tagged (`tagOutside`), every step on its own numbered ◦ line, its direct link after ➢.
 * `direct` goes between a step and its direct link.
 */
export const TREE = {
  normal: { head: '- ', holder: '  - ', after: '', tagOutside: false, step: '    - ', direct: ' · ', lone: true },
  small: { head: '', holder: BLANK.repeat(2), after: ' ›', tagOutside: true, step: `${BLANK.repeat(4)}◦ `, direct: ' ➢ ', lone: false },
} as const satisfies Record<HandoffSize, { head: string; holder: string; after: string; tagOutside: boolean; step: string; direct: string; lone: boolean }>
/**
 * A gateway's own markup for a case's parts, each inert in the gateway's own way: the case's key and name as its header, a name in bold, a tag in code,
 * a step's move linked to `url`, and its direct link named for what it opens, with ↗.
 */
export type HandoffInk = { head: (h: CaseHead) => string; bold: (text: string) => string; code: (text: string) => string; move: (s: Step) => string; direct: (d: NonNullable<Step['direct']>, act?: Act) => string }
/** A holder as its row heads it, unindented: its mark and its name in bold (`small`: anyone outside hydra tagged `External` before it, and › after it). The board's small On others heads each person the same way. */
export function holderHead(h: StepHolder, size: HandoffSize, ink: Pick<HandoffInk, 'bold' | 'code'>): string {
  const t = TREE[size]
  const { mark, name } = stepHolderParts(h)
  const tag = t.tagOutside && typeof h === 'object' && 'outside' in h ? `${ink.code(OUTSIDE_TAG)} ` : ''
  return `${mark} ${tag}${ink.bold(name)}${t.after}`
}

/**
 * A case of a hand-off feed as lines, at the feed's size: the session's emoji and the case's header; under it each holder, its mark and its name in bold
 * (`small`: then ›, and anyone outside hydra tagged `External`);
 * under that its steps, numbered as `numbers` says (`normal` draws a lone step inline after › instead). A closed case is one line.
 */
export function handoffTree(h: Handoff, emoji: string, style: HandoffStyle, ink: HandoffInk): string[] {
  const t = TREE[style.size]
  const head = `${t.head}${emoji} ${ink.head(h)}`
  if ('done' in h) return [`${head} › ${DONE_WORDS}`]
  return [head, ...h.holders.flatMap(r => {
    const who = `${t.holder}${holderHead(r.holder, style.size, ink)}`
    const steps = r.steps.map(s => { const f = actFace(s.act, ''); return `${f ? `${ink.bold(f.label)} ` : ''}${ink.move(s)}${s.direct ? `${t.direct}${ink.direct(s.direct, s.act)}` : ''}` })
    return t.lone && steps.length === 1 ? [`${who} › ${steps[0]}`] : [who, ...steps.map((s, n) => `${t.step}${stepNumber(n, style.numbers)} ${s}`)]
  })]
}

/** The case a key is a step of: the key before any `·<n>` a session adds to give each step of one case its own key (INC-6001·2 is a step of INC-6001). */
export const caseOf = (key: string): string => key.split('·')[0]!.trim()
const kindRank = (h: StepHolder): number => h === 'you' ? 0 : 'session' in h ? 1 : 2

/** An item as a step: linked to the reply that asked it (`asked`) with its move_url as the direct link, else to its move_url. */
function stepOf(i: SentItem, asked: string | undefined): Step {
  const act = i.act ? { act: i.act } : {}
  if (!asked) return { move: i.move, ...(i.moveUrl ? { url: i.moveUrl } : {}), ...act }
  return { move: i.move, url: asked, ...act, ...(i.moveUrl && !sameLink(i.moveUrl, asked) ? { direct: { url: i.moveUrl, label: linkLabel(i.moveUrl) } } : {}) }
}

/** `items` by case, each in the order sent, the cases in the order of their first item. */
function byCase(items: readonly SentItem[]): Map<string, SentItem[]> {
  const out = new Map<string, SentItem[]>()
  for (const i of items) { const k = caseOf(i.key).toLowerCase(); out.set(k, [...out.get(k) ?? [], i]) }
  return out
}
/** A case's key as its items write it, and its name and page: each the case's own item's, else the first item's that has one. */
function caseHead(items: readonly SentItem[]): CaseHead {
  const key = caseOf(items[0]!.key)
  const own = (field: 'name' | 'url'): string | undefined => (items.find(i => i.key.toLowerCase() === key.toLowerCase() && i[field]) ?? items.find(i => i[field]))?.[field]
  const name = own('name'), url = own('url')
  return { key, ...(name ? { name } : {}), ...(url ? { url } : {}) }
}

/**
 * The hand-offs from `was` to `now` of one session (`session`, its name): a case whose steps changed hands, with each holder that took a step it did not
 * hold before (by key, or by its move in the case) and all that holder's steps now; a case that opened, with every holder; a case that closed, `done`. A step is an item, its holder named:
 * `me` is the session the step is on (`heldBy`, else `session`), an external that `isSession` knows is a session, and an item that follows its builder is
 * that builder. A step that stays with its holder (reworded, relabelled) and one that ends while its case goes on post nothing. Open and changed cases come
 * in the order sent, then closed ones. The session's own turn is not a case: it posts nothing here.
 */
export function feedHandoffs(session: string, was: FeedState | undefined, now: FeedState, isSession: (name: string) => boolean): Handoff[] {
  const holderOfStep = (i: SentItem): StepHolder => {
    if (i.holder === 'you') return 'you'
    if (i.holder === 'me') return { session: i.heldBy ?? session }
    if (!i.holder) return { session: i.builder! }
    return isSession(i.holder.external) ? { session: i.holder.external } : { outside: i.holder.external }
  }
  // A step was held before by the same holder under the same key, or with the same move in the same case (a session that renumbers its steps' keys).
  const held = (i: SentItem): string[] => [JSON.stringify([i.key.toLowerCase(), holderOfStep(i)]), JSON.stringify([caseOf(i.key).toLowerCase(), holderOfStep(i), i.move.toLowerCase()])]
  const before = drawn(was?.overview).filter(i => !i.notStarted)
  const had = new Set(before.flatMap(held))
  const after = byCase(drawn(now.overview).filter(i => !i.notStarted))
  const changed = [...after.values()].flatMap((items): Handoff[] => {
    const rows = new Map<string, HolderSteps>()
    for (const i of items) {
      const h = holderOfStep(i)
      const row = rows.get(JSON.stringify(h)) ?? { holder: h, steps: [] }
      row.steps.push(stepOf(i, now.askUrls?.[itemAskKey(i.key, i.move)]))
      rows.set(JSON.stringify(h), row)
    }
    const took = new Set(items.filter(i => !held(i).some(k => had.has(k))).map(i => JSON.stringify(holderOfStep(i))))
    const holders = [...rows.entries()].filter(([k]) => took.has(k)).map(([, r]) => r).sort((a, b) => kindRank(a.holder) - kindRank(b.holder))
    return holders.length ? [{ ...caseHead(items), holders }] : []
  })
  const closed = [...byCase(before).entries()].filter(([k]) => !after.has(k)).map(([, items]): Handoff => ({ ...caseHead(items), done: true }))
  return [...changed, ...closed]
}
