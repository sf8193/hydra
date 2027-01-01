import { readPhase } from '../shared/phases.js'
import { registry, threadRegistry, type SessionInfo, type SessionProgress } from '../sessions/registry.js'
import { PROGRESS_IGNORED, type ReplyProgress } from '../shared/tool-args.js'
import { readAct } from '../shared/acts.js'
import { ITEM_LABEL_MAX, ITEM_NAME_MAX, itemAskKey, lineAskKey, linkKey, mergePrUrl, openItems, plain, type OverviewHolder, type ProgressOverview, type SentItem } from '../shared/home-board.js'
import { deadAsk, readNotes, turnNotes, type Backing } from '../shared/overview-reads.js'
import { answeredAt, cardsOf, turnSeenOf } from '../infra/home-status.js'
import { formatDuration } from '../infra/util.js'
import { firstChars, progressField } from '../shared/text.js'
import { decisionsEnabled } from '../infra/hydra-config.js'
import { nowMs } from '../shared/clock.js'
import { readCards } from './open-cards.js'
import { drawsChats } from '../infra/config.js'
import { keepPlan } from './plan.js'
import { emit } from '../infra/event-bus.js'
import { gateway } from '../infra/config.js'
import { progressBefore } from '../sessions/ended-progress.js'
import { hasHoldIntent } from '../shared/holds.js'
import { applyHoldMutations } from './holds.js'

/**
 * What a reply's `progress` does to the session's: replaces it (`note`: what of its overview was dropped or cut, which the overview survives; `refused`: the
 * overview was not stored at all, so the rest was set and the last overview stays), keeps it (`null`), or is ignored and the session told why.
 */
export type ProgressResult = { kind: 'set'; progress: SessionProgress; note?: string; refused?: string; holdsNote?: string } | { kind: 'keep' } | { kind: 'invalid'; why: string }

const MAX_NEEDS = 5
const OVERVIEW_ITEMS = 24
const OVERVIEW_LINKS = 3
const MAX_KEY = 40
const MAX_URL = 500
/** What a refused link is told it was not: the one wording for url, links and move_url (the cap is on the URL as encoded). */
const URL_RULE = `http(s) URLs of at most ${MAX_URL} characters once encoded`

type LinkDrops = { bad: number; why: string[] }

/** A link as the URL it names (resolved through the gateway when given), or undefined for anything but a short http(s) one. Counted in `drops` when given and refused. */
function link(v: unknown, drops: LinkDrops, resolve?: ProgressFrom['resolveLink']): string | undefined {
  if (v === undefined || v === null) return undefined
  try {
    const u = new URL(String(v))
    if ((u.protocol === 'http:' || u.protocol === 'https:') && u.href.length <= MAX_URL) {
      if (!resolve) return u.href
      const r = resolve(u.href)
      if ('why' in r) { drops.why.push(r.why); return undefined }
      if (r.url.length <= MAX_URL) return r.url
    }
  } catch { /* not a URL */ }
  drops.bad++
  return undefined
}

/** A holder as the session wrote it ("you", "me" or { external: name }): the one reading for an item's and for the session's own. Undefined when it is none of those. */
function holderOf(h: unknown): OverviewHolder | undefined {
  if (h === 'you' || h === 'me') return h
  const ext = progressField(record(h)?.external)
  return ext ? { external: firstChars(ext, MAX_KEY).trimEnd() } : undefined
}

const record = (v: unknown): Record<string, unknown> | undefined => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : undefined

/** A markdown link or an autolink inside a move: `[text](url)` or `<https://…>`. */
const MOVE_LINK = /\[[^\]]*\]\([^)]*\)|<https?:\/\/[^>\s]+>/

/** An ISO 8601 date-time string: requires a time component so date-only values like "2026-12-25" are not read as midnight UTC. */
const ISO_WAIT_UNTIL = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?$/i

/** An ISO 8601 timestamp with time as epoch ms, absent for undefined/null, or `{ ok: false }` for anything else. */
function parseWaitUntil(v: unknown): { ok: true; ms?: number } | { ok: false } {
  if (v === undefined || v === null) return { ok: true }
  if (typeof v !== 'string') return { ok: false }
  const s = v.trim()
  if (!ISO_WAIT_UNTIL.test(s)) return { ok: false }
  const ms = Date.parse(s)
  return Number.isNaN(ms) ? { ok: false } : { ok: true, ms }
}

/** Whether two items share the same identity on the board: key (case apart) and holder (or not_started). */
const sameItem = (a: { key: string; holder?: OverviewHolder; notStarted?: true }, b: { key: string; holder?: OverviewHolder; notStarted?: true }): boolean =>
  a.key.toLowerCase() === b.key.toLowerCase() && Boolean(a.notStarted) === Boolean(b.notStarted) && JSON.stringify(a.holder) === JSON.stringify(b.holder)

/** Whether an item the operator cleared is a new ask: other words, another act or link, or a later `since` than it had (than the press, when it had none). A merge always is. */
const askedAnew = (was: SentItem, now: SentItem, dismissed: number): boolean =>
  plain(was.move) !== plain(now.move) || was.act?.verb !== now.act?.verb || was.act?.via !== now.act?.via || was.moveUrl !== now.moveUrl || was.url !== now.url
  || !!mergePrUrl(now) || (now.since !== undefined && now.since > (was.since ?? dismissed))

/** The overview a reply carries: cut to the bounds and its bad links and times dropped (both said in `note`), or refused whole (`why`). */
function parseOverview(raw: unknown, at: number, prior: ProgressOverview | undefined, resolveLink: ProgressFrom['resolveLink'], backing: (key: string, move: string) => Backing): { overview: ProgressOverview; note: string } | { why: string } {
  const o = record(raw)
  if (!o || !Array.isArray(o.items)) return { why: 'overview needs { lead?, items: [{ key, name?, label?, phase?, builder?, url?, move, act?, move_url?, holder?, not_started?, wait_until?, meanwhile?, since?, links? }] }; holder may be left out only on an item that names a builder (it then follows that session\'s turn) or sets not_started: true' }
  const dropped: LinkDrops = { bad: 0, why: [] }, badMoveUrls: LinkDrops = { bad: 0, why: [] }
  let badTimes = 0, cutLinks = 0, badLists = 0
  const items: SentItem[] = []
  for (const raw of o.items.slice(0, OVERVIEW_ITEMS)) {
    const it = record(raw)
    const [key, move] = [progressField(it?.key), progressField(it?.move)]
    const holder = holderOf(it?.holder)
    const builder = progressField(it?.builder) ? firstChars(progressField(it?.builder)!, MAX_KEY).trimEnd() : undefined
    // A holder is the session's word, so a bad one is refused, never read as left out. Left out, it is only for an item that names a builder (follows its turn) or sets not_started: true.
    const sentHolder = it?.holder !== undefined && it?.holder !== null
    const sentBuilder = it?.builder !== undefined && it?.builder !== null && (typeof it.builder !== 'string' || it.builder.trim().length > 0)
    if (!it || !key || !move) return { why: 'each overview item needs a key, a move and a holder ("you", "me" or { external: name }), or not_started: true (with neither holder nor builder); only an item that names a builder may leave the holder out, to follow that session\'s turn' }
    const itemKey = firstChars(key, MAX_KEY).trimEnd()
    if (it.not_started !== undefined && it.not_started !== null && typeof it.not_started !== 'boolean') return { why: `item ${itemKey}: not_started must be a boolean` }
    const notStarted = it.not_started === true
    if (notStarted) {
      if (sentHolder || sentBuilder) {
        const both = [...(sentHolder ? ['holder'] : []), ...(sentBuilder ? ['builder'] : [])].join(' and ')
        return { why: `item ${itemKey}: not_started cannot be set with ${both} (not_started is in place of holder and builder)` }
      }
    } else if (sentHolder ? !holder : !builder) {
      return { why: 'each overview item needs a key, a move and a holder ("you", "me" or { external: name }), or not_started: true (with neither holder nor builder); only an item that names a builder may leave the holder out, to follow that session\'s turn' }
    }
    const url = link(it.url, dropped, resolveLink)
    const asked = link(it.move_url, badMoveUrls, resolveLink)
    // A move_url that is the item's own url would link the key and the move to one place: the key keeps it.
    const moveUrl = asked && !(url && linkKey(asked) === linkKey(url)) ? asked : undefined
    const rawLinks = it.links === undefined || it.links === null ? [] : Array.isArray(it.links) ? it.links : (badLists++, [])
    if (rawLinks.length > OVERVIEW_LINKS) cutLinks++
    const links = rawLinks.slice(0, OVERVIEW_LINKS).map(l => link(l, dropped, resolveLink)).filter((l): l is string => !!l)
    const since = it.since === undefined || it.since === null ? NaN : typeof it.since === 'string' ? Date.parse(it.since) : (badTimes++, NaN)
    if (it.since !== undefined && it.since !== null && Number.isNaN(since) && typeof it.since === 'string') badTimes++
    const waitParsed = parseWaitUntil(it.wait_until)
    if (!waitParsed.ok) badTimes++
    const meanwhile = progressField(it.meanwhile) || undefined
    // A name past ITEM_NAME_MAX refuses the overview, like a missing key: a name is never cut mid-word, and the session is told why.
    const short = progressField(it.name)
    if (short && [...short].length > ITEM_NAME_MAX) return { why: `item ${itemKey} has a name of more than ${ITEM_NAME_MAX} characters: a name is 2 to 4 words` }
    const label = progressField(it.label)
    if (label && [...label].length > ITEM_LABEL_MAX) return { why: `item ${itemKey} has a label of more than ${ITEM_LABEL_MAX} characters: a label is a few words` }
    // An act outside the closed set refuses the overview, like a long name: the board would have no label or icon to draw for it.
    const read = readAct(it.act)
    if ('why' in read) return { why: `item ${itemKey}: ${read.why}` }
    const stage = readPhase(it.phase)
    if ('why' in stage) return { why: `item ${itemKey}: ${stage.why}` }
    // The same key with the same holder (or not_started), sent again, is the same item: it keeps the time hydra first saw it.
    const nextItem: SentItem = { key: itemKey, seen: at, ...(short ? { name: short } : {}), ...(label ? { label } : {}), ...(stage.phase ? { phase: stage.phase } : {}), ...(builder ? { builder } : {}), ...(url ? { url } : {}), move, ...(read.act ? { act: read.act } : {}), ...(moveUrl ? { moveUrl } : {}), ...(holder ? { holder } : {}), ...(notStarted ? { notStarted: true as const } : {}), ...(waitParsed.ok && waitParsed.ms !== undefined ? { waitUntil: waitParsed.ms } : {}), ...(meanwhile ? { meanwhile } : {}), ...(Number.isNaN(since) ? {} : { since }), ...(links.length ? { links } : {}) }
    const dead = deadAsk(nextItem, backing(itemKey, move))
    if (dead) return { why: `item ${itemKey}: ${dead}` }
    const before = prior?.items.find(p => sameItem(p, nextItem))
    if (before) nextItem.seen = before.seen
    if (before?.dismissed && !askedAnew(before, nextItem, before.dismissed)) {
      nextItem.dismissed = before.dismissed
      // Left out or earlier in one send, the time it was cleared with is still what a later one is compared to.
      if (before.since !== undefined) nextItem.since = before.since
    }
    items.push(nextItem)
  }
  // Key and holder are an item's identity (the board keeps the first of two that share them), so a second one is an ask that never shows: the session is told, and the overview is kept as sent.
  const twice = items.filter((it, i) => items.findIndex(p => sameItem(p, it)) !== i)
  const twiceKeys = [...new Set(twice.map(it => it.key))]
  // A link written into a move is shown as text on a line that already links the move: the URL belongs in move_url, so the session is told and the overview is kept as sent.
  const linkedMoves = [...new Set(items.filter(it => MOVE_LINK.test(it.move)).map(it => it.key))]
  const lead = progressField(o.lead)
  const notes = [
    ...(twiceKeys.length ? [`overview has two items with the same key and holder (${twiceKeys.slice(0, 3).join(', ')}${twiceKeys.length > 3 ? ` and ${twiceKeys.length - 3} more` : ''}): only the first of each is drawn, so give each item its own key`] : []),
    ...(linkedMoves.length ? [`overview has a link inside the move of ${linkedMoves.slice(0, 3).join(', ')}${linkedMoves.length > 3 ? ` and ${linkedMoves.length - 3} more` : ''}: put the URL in move_url and keep move plain words`] : []),
    ...(o.items.length > OVERVIEW_ITEMS ? [`overview cut: ${o.items.length} items, kept ${OVERVIEW_ITEMS}`] : []),
    ...(cutLinks ? [`overview cut: ${cutLinks} items had more than ${OVERVIEW_LINKS} links, kept ${OVERVIEW_LINKS}`] : []),
    ...(badLists ? [`overview dropped the links of ${badLists} items: links must be a list`] : []),
    ...(dropped.bad ? [`overview dropped ${dropped.bad} links that are not ${URL_RULE}`] : []),
    ...(dropped.why.length ? [`overview dropped ${dropped.why.length} link${dropped.why.length === 1 ? '' : 's'}: ${[...new Set(dropped.why)].join('; ')}`] : []),
    ...(badMoveUrls.bad ? [`overview dropped ${badMoveUrls.bad} move_urls that are not ${URL_RULE}`] : []),
    ...(badMoveUrls.why.length ? [`overview dropped ${badMoveUrls.why.length} move_url${badMoveUrls.why.length === 1 ? '' : 's'}: ${[...new Set(badMoveUrls.why)].join('; ')}`] : []),
    ...(badTimes ? [`overview dropped ${badTimes} times that are not ISO 8601`] : []),
    ...readNotes(items),
  ]
  return { overview: { ...(lead ? { lead } : {}), items, at }, note: notes.join('; ') }
}

/**
 * The progress a reply carries, stamped `at`. Its overview: absent keeps `prior` (the session's last), null clears, an object replaces;
 * one that cannot be read leaves `prior` and the note says why. The schema asks for this shape; the model may still send another, so it is checked here.
 */
/** What a progress arrives with besides its words: `askUrl`, the link of the reply message that carries it (and so each line and item it first carries) (a reply that posts has one; `set_progress` has none); `decisions`, whether the decision tool is on (a session is only pointed to a tool that is); `hasCard`, the thread's open cards; `resolveLink`, the gateway's link resolver when present. */
export type ProgressFrom = { askUrl?: string; /** That reply's id. */ askId?: string; decisions?: boolean; /** Whether the session's thread has an open decision card filed under this key. */ hasCard?: (key: string) => boolean; resolveLink?: (url: string) => { url: string } | { why: string } }

/** Whether a line to the operator reads as a choice put to them (its links apart: a "?" in a query string is no question): a question, a "whether", a "default:" or an "or". A choice belongs on a decision card, where the operator taps the answer. */
export const readsAsChoice = (text: string): boolean => /\?|\bwhether\b|\bdefault:|\bor\b/i.test(text.replace(/https?:\/\/\S+/gi, ''))

function invalidProgress(raw: unknown, why: string): ProgressResult {
  const h = hasHoldIntent(raw)
  const suffix = h.add && h.lift ? '; holds were NOT set or lifted' : h.add ? '; holds were NOT set' : h.lift ? '; holds were NOT lifted' : ''
  return { kind: 'invalid', why: `${why}${suffix}` }
}

export function parseProgress(progress: ReplyProgress | null | undefined, at: number, prior?: SessionProgress, from: ProgressFrom = {}): ProgressResult {
  if (progress === null) return { kind: 'keep' }
  if (typeof progress !== 'object') return { kind: 'invalid', why: 'progress is required: { in_flight, next, needs_you, holder }' }
  const [inFlight, next] = [progressField(progress.in_flight), progressField(progress.next)]
  if (inFlight === undefined || next === undefined) return invalidProgress(progress, 'in_flight and next must be strings')
  if (!inFlight && !next) return invalidProgress(progress, 'in_flight and next are both empty')
  const needs: unknown = progress.needs_you
  const needsYou = (Array.isArray(needs) ? needs : [needs]).map(progressField).filter((x): x is string => !!x).slice(0, MAX_NEEDS)
  // The session's own turn: required, and must be one of the three forms.
  const holder = holderOf(progress.holder)
  if (!holder) {
    return invalidProgress(
      progress,
      progress.holder === undefined || progress.holder === null
        ? 'holder is required: "you", "me" or { external: name } (whose turn your next step is)'
        : 'holder must be "you", "me" or { external: name }: whose turn your next step is',
    )
  }
  // What kind of act next is: one of the pairs, like an item's, and anything else refuses, as an item's refuses its overview.
  const turnAct = readAct(progress.act)
  if ('why' in turnAct) return invalidProgress(progress, turnAct.why)
  const act = next ? turnAct.act : undefined
  // Where the case stands: one phase or two (one per track), checked by readPhase like an item's; anything else refuses.
  const stage = readPhase(progress.phase)
  if ('why' in stage) return invalidProgress(progress, stage.why)
  const phase = stage.phase
  const nextDropped: LinkDrops = { bad: 0, why: [] }
  const nextUrl = link(progress.next_url, nextDropped, from.resolveLink)
  const waitParsed = parseWaitUntil(progress.wait_until)
  const waitUntil = waitParsed.ok ? waitParsed.ms : undefined
  const meanwhile = progressField(progress.meanwhile) || undefined
  // Keeping the exact same wait_until preserves when the session was last woken during this wait; a new or cleared wait starts fresh.
  const wokenAt = waitUntil !== undefined && prior?.waitUntil === waitUntil ? prior.wokenAt : undefined
  // A line sent again keeps the time it was first seen; one the session stopped sending is forgotten.
  // The next step of a declared turn of "you" is such a line too (holderNeed): it keeps its age while the same next is sent again.
  const asked = (x: { holder?: OverviewHolder; next: string; needsYou: string[] }) => x.holder === 'you' && !x.needsYou.length && x.next ? [x.next] : []
  const [lines, priorLines] = [[...needsYou, ...asked({ holder, next, needsYou })], prior ? [...prior.needsYou, ...asked(prior)] : []]
  // The reply that first carries a line or an overview item (whoever holds it) is where the board links it; one carried before keeps its link, and one set without a message (set_progress) has none.
  // Only a line or an item held by "you" is an ask: those are the ones read for a choice.
  const asks = (lines: string[], ov: ProgressOverview | undefined) => [...lines.map(t => ({ k: lineAskKey(t), text: t, ask: true })), ...(ov?.items ?? []).map(i => ({ k: itemAskKey(i.key, i.move), text: i.move, ask: i.holder === 'you' }))]
  const before = new Set(asks(priorLines, prior?.overview).map(a => a.k))
  const carrier = (k: string, was: Record<string, string> | undefined, reply: string | undefined): string | undefined => was?.[k] ?? (before.has(k) ? undefined : reply)
  let overview = prior?.overview, note = [
    ...(nextDropped.bad ? [`next_url dropped: only ${URL_RULE} are kept`] : []),
    ...(nextDropped.why.length ? [`next_url dropped: ${nextDropped.why[0]}`] : []),
    ...(!waitParsed.ok ? ['wait_until dropped: must be an ISO 8601 timestamp with time'] : []),
  ].join('; '), refused: string | undefined
  if (progress.overview === null) overview = undefined
  else if (progress.overview !== undefined) {
    const r = parseOverview(progress.overview, at, prior?.overview, from.resolveLink, (key, move) =>
      ({ card: () => from.hasCard?.(key) ?? false, reply: !!carrier(itemAskKey(key, move), prior?.askUrls, from.askUrl), decisions: !!from.decisions }))
    if ('why' in r) refused = `overview refused, ${prior?.overview ? 'the last one stays' : 'none is set'}: ${r.why}`
    else { overview = r.overview; note = [note, r.note].filter(Boolean).join('; ') }
  }
  // The overview speaks for the operator's needs in the reply that sends it (linesAreNeeds): a line beside it is not shown, and the session is told.
  if (needsYou.length && overview && overview.at >= at) note = [note, 'needs_you is not shown beside an overview sent in the same reply; put it in the overview as an item held by "you"'].filter(Boolean).join('; ')
  const needsSeen = Object.fromEntries(lines.map(t => [t.toLowerCase(), prior?.needsSeen?.[t.toLowerCase()] ?? (priorLines.some(p => p.toLowerCase() === t.toLowerCase()) ? prior!.at : at)]))
  const now = asks(lines, overview)
  const fresh = now.filter(a => !before.has(a.k))
  const carriedBy = (was: Record<string, string> | undefined, reply: string | undefined) => Object.fromEntries(now.flatMap(a => { const by = carrier(a.k, was, reply); return by ? [[a.k, by]] : [] }))
  const askUrls = carriedBy(prior?.askUrls, from.askUrl), askIds = carriedBy(prior?.askIds, from.askId)
  const choices = from.decisions ? fresh.filter(a => a.ask && readsAsChoice(a.text)) : []
  if (choices.length) note = [note, `${choices.map(c => `"${firstChars(c.text, 40).trimEnd()}"`).slice(0, 2).join(', ')}${choices.length > 2 ? ` and ${choices.length - 2} more` : ''} read${choices.length === 1 ? 's' : ''} as a choice: put a choice to the operator with the decision tool (one call per question), not as a line`].filter(Boolean).join('; ')
  // The turn moved and the overview was not sent again: the board still draws the steps the session last sent, which may ask the operator for what is done.
  if (prior?.overview && holder && progress.overview === undefined && !sameTurn(prior, { holder, next }) && !openItems(prior.overview).some(i => JSON.stringify(i.holder) === JSON.stringify(holder) && plain(i.move) === plain(next)))
    note = [note, 'your turn changed but your overview did not: re-send the overview so the board\'s steps match'].filter(Boolean).join('; ')
  // The same holder with the same next step (wording and case apart: for someone else's turn the holder alone), sent again, is the same turn: it keeps the time hydra first saw it (an item that follows this session counts its wait from it).
  const turnSeen = prior && sameTurn(prior, { holder, next }) ? turnSeenOf(prior) : at
  const inFlightSeen = !inFlight || !drawsChats() ? undefined : prior?.inFlight === inFlight ? prior.inFlightSeen : at
  note = [note, ...turnNotes({ holder, next, act, waitUntil, meanwhile })].filter(Boolean).join('; ')
  return { kind: 'set', progress: { inFlight, next, needsYou, at, needsSeen, turnSeen, ...(inFlightSeen !== undefined ? { inFlightSeen } : {}), ...(Object.keys(askUrls).length ? { askUrls } : {}), ...(Object.keys(askIds).length ? { askIds } : {}), ...(holder ? { holder } : {}), ...(nextUrl ? { nextUrl } : {}), ...(act ? { act } : {}), ...(phase ? { phase } : {}), ...(waitUntil !== undefined ? { waitUntil } : {}), ...(meanwhile ? { meanwhile } : {}), ...(wokenAt !== undefined ? { wokenAt } : {}), ...(overview ? { overview } : {}) }, ...(note ? { note } : {}), ...(refused ? { refused } : {}) }
}

/** What of a progress was stored, by the names the session sent it under (a refused overview is not among them): the second half of a refusal's answer. */
export const storedParts = (p: SessionProgress): string => ['in_flight', 'next', 'needs_you', ...(p.holder ? ['holder'] : []), ...(p.nextUrl ? ['next_url'] : []), ...(p.act ? ['act'] : []), ...(p.phase ? ['phase'] : []), ...(p.waitUntil !== undefined ? ['wait_until'] : []), ...(p.meanwhile ? ['meanwhile'] : [])].join(', ')

/** The refusal, leading, then what was stored anyway (including applied hold changes, if any): one wording for a script's stderr, set_progress's error and a reply's first line. */
export const refusalLead = (r: Extract<ProgressResult, { kind: 'set' }>): string => `${r.refused}\nstored anyway: ${storedParts(r.progress)}${r.holdsNote ? ` (${r.holdsNote})` : ''}`

/** Whether two declared turns are one: the same holder and, unless it is someone else's (a wait the operator tracks by who), the same next step, case apart (needsSeen). */
const sameTurn = (a: { holder?: OverviewHolder; next: string }, b: { holder?: OverviewHolder; next: string }): boolean =>
  JSON.stringify(a.holder) === JSON.stringify(b.holder) && (typeof a.holder === 'object' || a.next.toLowerCase() === b.next.toLowerCase())

/** A persisted thread URL hydra already holds for `channelId`, for the gateway's link resolver when its own cache does not hold the channel. */
function knownThreadUrl(channelId: string): string | undefined {
  const sid = registry.getByThread(channelId)
  return (sid ? registry.get(sid)?.threadUrl : undefined)
    || [...registry.values()].find(s => s.threadId === channelId && s.threadUrl)?.threadUrl
    || threadRegistry.get(channelId)?.threadUrl
    || undefined
}

/** Store a progress on the session when it replaces the last one, from a posted reply or from set_progress: the one place a session's progress is written. The caller refreshes what shows it. */
export function applyProgress(info: SessionInfo, progress: ReplyProgress | null | undefined, from?: ProgressFrom): ProgressResult {
  const resolveLink = gateway.resolveLink ? (url: string) => gateway.resolveLink!(url, knownThreadUrl) : undefined
  const hasCard = (key: string) => cardsOf(readCards(nowMs()), info).some(c => c.case?.toLowerCase() === key.toLowerCase())
  const r = parseProgress(progress, nowMs(), info.progress, { decisions: decisionsEnabled(), hasCard, ...(resolveLink ? { resolveLink } : {}), ...from })
  if (r.kind === 'set') {
    // A guest's thread is its host's: it neither goes on from what was said there nor uses it up.
    const thread = info.sessionType === 'thread_guest' ? undefined : threadRegistry.get(info.threadId)
    const prev = info.progress
    const before = progressBefore(thread, prev, progress?.overview !== undefined && !r.refused)
    const wasAnswered = Boolean(prev?.holder === 'you' && prev.at <= answeredAt(info))
    info.progress = r.progress
    registry.debouncedPersist()
    const planNote = keepPlan(info, progress!.plan, r.progress.at)
    if (planNote) r.note = [r.note, planNote].filter(Boolean).join('; ')
    emit('session:progress-set', { info, ...before, ...(prev && { heldSince: Math.max(turnSeenOf(prev), info.createdAt) }), ...(wasAnswered ? { wasAnswered: true as const } : {}) })
    if (progress?.add_holds !== undefined || progress?.lift_holds !== undefined) {
      const hm = applyHoldMutations(info, progress.add_holds, progress.lift_holds, r.progress.at)
      if (hm.events.length) emit('session:holds-changed', { info, events: hm.events, at: r.progress.at })
      const note = [r.note, ...hm.notes].filter(Boolean).join('; ')
      const refused = [hm.refused, r.refused].filter(Boolean).join('; ')
      const holdsNote = hm.events.length && hm.notes.length ? hm.notes.join('; ') : undefined
      return { ...r, ...(note ? { note } : {}), ...(refused ? { refused } : {}), ...(holdsNote ? { holdsNote } : {}) }
    }
  }
  return r
}

/**
 * Apply a posted reply's progress to the session. `changed`: it was replaced (the caller refreshes what shows it). `note`: a line for the reply's result
 * when it was ignored or cut. `lead`: a refused overview, which the result puts first, before the post's own line, so it is read.
 */
export function recordProgress(info: SessionInfo, progress: ReplyProgress | null | undefined, from?: ProgressFrom): { changed: boolean; note: string; lead: string } {
  const r = applyProgress(info, progress, from)
  return {
    changed: r.kind === 'set',
    lead: r.kind === 'set' && r.refused ? `${refusalLead(r)}\n` : '',
    note: r.kind === 'invalid' ? `\n${PROGRESS_IGNORED} ${r.why}; send null to keep what you last said` : r.kind === 'set' && r.note ? `\n${r.note}` : '',
  }
}

/** How long ago `at` was, to the minute: "just now", "5m ago", "2d 3h ago". */
export const ago = (at: number, now: number): string => now - at < 60_000 ? 'just now' : `${formatDuration(now - at)} ago`
