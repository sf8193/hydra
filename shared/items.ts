// Items: what a thread carries and who holds each one's next step. An item on the operator is an ask, and its `askId` is what snoozes, alerts and Done name.
// Pure Tier-0 rules: the record, what a session's change list does to it, and every text said of it. Storage and events: sessions/items.ts.

import { formatDuration } from './duration.js'
import { readPhase, type Phase } from './phases.js'
import { canonicalPr } from './pr-url.js'
import { record } from './record.js'
import { progressField } from './text.js'

export const MAX_OPEN_ITEMS = 24
export const MAX_TOMBSTONES = 50
export const TOMBSTONE_TTL_MS = 7 * 24 * 60 * 60_000
const ITEM_KEY_MAX = 40
const ITEM_URL_MAX = 500
/** An item untouched this long shows its age in the echo. */
const AGE_SHOWN_MS = 60 * 60_000

export type AskKind = 'answer' | 'merge' | 'do'
export type CloseReason = 'done' | 'answered' | 'merged' | 'pr_closed' | 'withdrawn'

/** `contextMsg*`: the message that carried the ask. */
type AskMeta = { askId: string; askedAt: number; contextMsgId?: string; contextMsgUrl?: string }
export type OperatorAskMeta =
  | ({ ask: 'answer' | 'do' } & AskMeta)
  | ({ ask: 'merge'; prUrl: string; /** The PR's head when it was asked; null: not known (yet). */ askedSha: string | null; /** The newest head seen on GitHub, and when it was asked for, ms. */ headSha?: string; headShaAt?: number } & AskMeta)

export type ItemHolder =
  | { kind: 'me' | 'queued' }
  | ({ kind: 'operator' } & OperatorAskMeta)
  | { kind: 'session'; threadId: string; name: string }
  | { kind: 'outside'; name: string }

export type ItemLife = { state: 'open' } | { state: 'dismissed'; at: number } | { state: 'closed'; how: CloseReason; at: number }

export type ThreadItem = {
  key: string
  /** `normalizeItemKey(key)`: the item's identity in its thread. */
  normKey: string
  on: ItemHolder
  text: string
  phase?: Phase[]
  /** Absent on a merge ask, whose link is its `prUrl`: read either with `linkOf`. */
  url?: string
  /** At least 1, and up by one on each change a person can see and each time a merge is asked again. */
  rev: number
  createdAt: number
  updatedAt: number
  life: ItemLife
}

export type ClosedItem = ThreadItem & { life: Extract<ItemLife, { state: 'closed' }> }
export type WithdrawnItem = ClosedItem
/** A merge ask whose PR head is to be read from GitHub; `askId` and `rev` guard the write (sessions/items.ts stampMergeSha). */
export type MergeAskRef = { askId: string; rev: number; prUrl: string }

export type DeltaContext = {
  now: number
  ownThreadId: string
  /** The live session `name` under the caller's authority, or the caller itself (`threadId` is then `ownThreadId`). */
  resolveChild: (name: string) => { threadId: string; name: string } | undefined
  /** An ask id no stored item has. */
  mintAskId: () => string
  /** Whether hydra knows this PR merged (connectors/github/merged-prs.ts). It outlives the item that asked, whose key may be another task's by now. */
  isMergedPr?: (canonicalPrUrl: string) => boolean
} & Pick<AskMeta, 'contextMsgId' | 'contextMsgUrl'>

/** `ended`: what nothing waits on any more, as it ended: items closed, and asks that another ask or holder took the place of (`withdrawn`). */
export type AppliedItemDelta = { items: ThreadItem[]; ended: ClosedItem[]; mergeAsksToRefresh: MergeAskRef[]; notes: string[]; changed: boolean; /** Whether at least one entry applied or said again what an item is: false when each was malformed, refused, over the cap or a "done" of an unknown key. */ accepted: boolean }

/** Whether a line to the operator reads as a choice put to them (its links apart: a "?" in a query string is no question): a question, a "whether", a "default:" or an "or". A choice belongs on a decision card, where the operator taps the answer. */
export const readsAsChoice = (text: string): boolean => /\?|\bwhether\b|\bdefault:|\bor\b/i.test(text.replace(/https?:\/\/\S+/gi, ''))

const isAskKind = (v: unknown): v is AskKind => v === 'answer' || v === 'merge' || v === 'do'
const isCloseReason = (v: unknown): v is CloseReason => v === 'done' || v === 'answered' || v === 'merged' || v === 'pr_closed' || v === 'withdrawn'

const displayKey = (key: string): string => key.trim().replace(/\s+/g, ' ')
export const normalizeItemKey = (key: string): string => displayKey(key).toLowerCase()
export const isOpen = (item: ThreadItem): boolean => item.life.state === 'open'
export const openItems = (items: readonly ThreadItem[] | undefined): ThreadItem[] => (items ?? []).filter(isOpen)
export const closeItem = (item: ThreadItem, how: CloseReason, at: number): ClosedItem => ({ ...item, updatedAt: at, life: { state: 'closed', how, at } })

/** Whether a merge ask's PR has commits the ask did not cover. An unknown sha is never a push. */
export const isPushedSince = (item: ThreadItem): boolean =>
  item.on.kind === 'operator' && item.on.ask === 'merge'
  && typeof item.on.askedSha === 'string' && typeof item.on.headSha === 'string' && item.on.askedSha !== item.on.headSha

function httpUrl(v: unknown): string | undefined {
  const u = typeof v === 'string' ? URL.parse(v) : null
  return u && /^https?:$/.test(u.protocol) && u.href.length <= ITEM_URL_MAX ? u.href : undefined
}

const canonicalUrl = (url: string | undefined): string | undefined => url && (canonicalPr(url)?.prUrl ?? url)

export const linkOf = ({ on, url }: Pick<ThreadItem, 'on' | 'url'>): string | undefined => on.kind === 'operator' && on.ask === 'merge' ? on.prUrl : url

/** The PR an item asked to merge and saw merged. */
export const mergedPr = ({ on, life }: ThreadItem): string | undefined => life.state === 'closed' && life.how === 'merged' && on.kind === 'operator' && on.ask === 'merge' ? on.prUrl : undefined

/** What a person sees of an item: a change here is a new `rev`. */
const visible = ({ on, text, url, phase }: Pick<ThreadItem, 'on' | 'text' | 'url' | 'phase'>): string =>
  JSON.stringify([on.kind === 'operator' ? { kind: on.kind, ask: on.ask } : on, text, linkOf({ on, url }), phase])

type ItemDelta = { key: string; on: string; raw: Record<string, unknown> }
function readDelta(raw: unknown): ItemDelta | { why: string } {
  const o = record(raw)
  const key = typeof o?.key === 'string' ? displayKey(o.key) : ''
  if (!o || !key) return { why: 'an item needs a key' }
  if (Array.from(key).length > ITEM_KEY_MAX) return { why: `key "${key}" is over ${ITEM_KEY_MAX} characters` }
  const on = progressField(o.on)
  return on ? { key, on, raw: o } : { why: `"${key}" needs on: "me", "you", "queued", "done" or a name` }
}

/** The item a delta leaves in place of `was`, unless it changes nothing or is refused (a note says why). A field left out keeps what an item not yet closed had. */
function nextItem(was: ThreadItem | undefined, { key, on: onWord, raw }: ItemDelta, all: Iterable<ThreadItem>, ctx: DeltaContext, notes: string[]): ThreadItem | 'unchanged' | 'refused' {
  const now = ctx.now, base = was?.life.state === 'closed' ? undefined : was
  const newUrl = httpUrl(raw.url), sentUrl = raw.url === null ? undefined : newUrl ?? (base && linkOf(base))
  if (raw.url !== undefined && raw.url !== null && !newUrl) notes.push(`"${key}": url ignored, it must be http(s) and at most ${ITEM_URL_MAX} characters`)
  const readAs = readPhase(raw.phase)
  if ('why' in readAs) notes.push(`"${key}": ${readAs.why}`)
  const phase = raw.phase === undefined || 'why' in readAs ? base?.phase : readAs.phase
  const wasAsk = base?.on.kind === 'operator' ? base.on : undefined

  let on: ItemHolder, url = sentUrl
  const word = onWord.toLowerCase()
  if (word === 'me' || word === 'queued') on = { kind: word }
  else if (word === 'you') {
    const sent = raw.ask === undefined ? wasAsk?.ask : raw.ask
    const prUrl = sent === 'merge' && sentUrl ? canonicalPr(sentUrl)?.prUrl : undefined
    const plain = sent === 'answer' ? sent : 'do'
    const ask: AskKind = prUrl ? 'merge' : plain
    if (sent !== undefined && ask !== sent) notes.push(`"${key}": stored as ask "do" (${sent === 'merge' ? 'a merge needs its GitHub PR url' : 'ask must be "answer", "merge" or "do"'})`)
    if (prUrl && (ctx.isMergedPr?.(prUrl) || [...all].some(i => mergedPr(i) === prUrl))) {
      notes.push(`"${key}": not asked, ${prUrl} is already merged`)
      return 'refused'
    }
    if (prUrl) url = undefined
    const kept = base && isOpen(base) && wasAsk?.ask === ask && canonicalUrl(linkOf(base)) === canonicalUrl(sentUrl) ? wasAsk : undefined
    const context = ctx.contextMsgId || ctx.contextMsgUrl ? ctx : kept
    const meta: AskMeta = {
      askId: kept?.askId ?? ctx.mintAskId(), askedAt: kept?.askedAt ?? now,
      ...(context?.contextMsgId && { contextMsgId: context.contextMsgId }), ...(context?.contextMsgUrl && { contextMsgUrl: context.contextMsgUrl }),
    }
    // Asked again (ask: "merge" sent), a merge covers the PR's head as it is now: unknown until it is read (mergeAsksToRefresh). An edit that leaves ask out asks nothing anew.
    const merge = kept?.ask === 'merge' ? kept : undefined
    on = prUrl ? { kind: 'operator', ask: 'merge', ...meta, prUrl, askedSha: raw.ask === undefined && merge ? merge.askedSha : null, ...(merge?.headSha && { headSha: merge.headSha, ...(merge.headShaAt !== undefined && { headShaAt: merge.headShaAt }) }) }
      : { kind: 'operator', ask: plain, ...meta }
  } else {
    const child = ctx.resolveChild(onWord)
    on = !child ? { kind: 'outside', name: onWord } : child.threadId === ctx.ownThreadId ? { kind: 'me' } : { kind: 'session', ...child }
  }

  const said = { on, text: progressField(raw.text) ?? base?.text ?? '', ...(phase && { phase }), ...(url && { url }) }
  // A merge asked again is a change though it reads the same: its new rev makes a head still being read for the old one stale.
  if (base && visible(base) === visible(said) && (raw.ask === undefined || wasAsk?.ask !== 'merge')) {
    if (base.life.state !== 'dismissed') return 'unchanged'
    notes.push(`"${key}": already dismissed by the operator; change its text to ask again`)
    return 'refused'
  }
  return { key, normKey: normalizeItemKey(key), ...said, rev: (was?.rev ?? 0) + 1, createdAt: was?.createdAt ?? now, updatedAt: now, life: { state: 'open' } }
}

/** Ended and dismissed items are kept a while, so a resend is known for one; the newest MAX_TOMBSTONES of the last week. */
export function pruneTombstones(items: ThreadItem[], now: number): ThreadItem[] {
  const endedAt = (i: ThreadItem): number => i.life.state === 'open' ? now : i.life.at
  const kept = new Set(items.filter(i => !isOpen(i) && now - endedAt(i) < TOMBSTONE_TTL_MS).sort((a, b) => endedAt(b) - endedAt(a)).slice(0, MAX_TOMBSTONES))
  return items.filter(i => isOpen(i) || kept.has(i))
}

/** What a session's change list makes of its items. A bad entry costs only itself, and an ask is stored even when it is badly labelled. */
export function applyItemDelta(existing: readonly ThreadItem[], deltas: readonly unknown[], ctx: DeltaContext): AppliedItemDelta {
  const byKey = new Map(existing.map(i => [i.normKey, i]))
  const notes: string[] = [], ended: ClosedItem[] = []
  const sent = new Set<string>()
  let accepted = false
  for (const raw of deltas) {
    const d = readDelta(raw)
    if ('why' in d) { notes.push(`item skipped: ${d.why}`); continue }
    const norm = normalizeItemKey(d.key)
    const was = byKey.get(norm)
    if (d.on.toLowerCase() === 'done') {
      if (was && was.life.state !== 'closed') { const done = closeItem(was, 'done', ctx.now); byKey.set(norm, done); ended.push(done) }
      accepted ||= !!was
      continue
    }
    const next = nextItem(was, d, byKey.values(), ctx, notes)
    if (next !== 'refused') sent.add(norm)
    if (typeof next === 'string') { accepted ||= next === 'unchanged'; continue }
    const open = openItems([...byKey.values()])
    if (!(was && isOpen(was)) && open.length >= MAX_OPEN_ITEMS) {
      notes.push(`"${d.key}" NOT stored: ${MAX_OPEN_ITEMS} items are open; close one with on: "done" first (${open.map(i => i.key).join(', ')})`)
      continue
    }
    if (was && isOpen(was) && was.on.kind === 'operator' && !(next.on.kind === 'operator' && next.on.askId === was.on.askId)) ended.push(closeItem(was, 'withdrawn', ctx.now))
    byKey.set(norm, next)
    accepted = true
  }
  const items = pruneTombstones([...byKey.values()], ctx.now)
  // An item made and ended in this one list was never stored open, so nobody is told it ended.
  const idOf = (i: ThreadItem): string => i.on.kind === 'operator' ? i.on.askId : i.normKey
  const stored = new Set(existing.filter(i => i.life.state !== 'closed').map(idOf))
  return {
    items, ended: ended.filter(i => stored.has(idOf(i))), notes,
    mergeAsksToRefresh: items.flatMap(i => sent.has(i.normKey) && isOpen(i) && i.on.kind === 'operator' && i.on.ask === 'merge' && i.on.askedSha === null ? [{ askId: i.on.askId, rev: i.rev, prUrl: i.on.prUrl }] : []),
    accepted, changed: items.length !== existing.length || items.some((i, n) => i !== existing[n]),
  }
}

const str = (v: unknown): v is string => typeof v === 'string' && v !== ''
const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)

function storedHolder(raw: unknown): ItemHolder | undefined {
  const o = record(raw)
  if (o?.kind === 'me' || o?.kind === 'queued') return { kind: o.kind }
  if (o?.kind === 'outside') return str(o.name) ? { kind: 'outside', name: o.name } : undefined
  if (o?.kind === 'session') return str(o.threadId) && str(o.name) ? { kind: 'session', threadId: o.threadId, name: o.name } : undefined
  if (o?.kind !== 'operator' || !isAskKind(o.ask) || !str(o.askId) || !num(o.askedAt)) return undefined
  const meta: AskMeta = { askId: o.askId, askedAt: o.askedAt, ...(str(o.contextMsgId) && { contextMsgId: o.contextMsgId }), ...(str(o.contextMsgUrl) && { contextMsgUrl: o.contextMsgUrl }) }
  if (o.ask !== 'merge') return { kind: 'operator', ask: o.ask, ...meta }
  const pr = str(o.prUrl) ? canonicalPr(o.prUrl) : null
  return pr ? { kind: 'operator', ask: 'merge', ...meta, prUrl: pr.prUrl, askedSha: str(o.askedSha) ? o.askedSha : null, ...(str(o.headSha) && { headSha: o.headSha, ...(num(o.headShaAt) && { headShaAt: o.headShaAt }) }) } : undefined
}

function storedLife(raw: unknown): ItemLife | undefined {
  const o = record(raw)
  if (o?.state === 'open') return { state: 'open' }
  if (!num(o?.at)) return undefined
  return o.state === 'dismissed' ? { state: 'dismissed', at: o.at } : o.state === 'closed' && isCloseReason(o.how) ? { state: 'closed', how: o.how, at: o.at } : undefined
}

/** Items as loaded from disk: each malformed or repeated one is dropped and named, the rest are kept. */
export function sanitizeStoredItems(raw: unknown): { items?: ThreadItem[]; dropped: string[] } {
  if (raw === undefined) return { dropped: [] }
  if (!Array.isArray(raw)) return { dropped: [`not a list: ${JSON.stringify(raw).slice(0, 120)}`] }
  const kept = new Map<string, ThreadItem>()
  const dropped: string[] = []
  for (const entry of raw) {
    const o = record(entry)
    const key = str(o?.key) ? displayKey(o.key) : '', normKey = normalizeItemKey(key)
    const on = storedHolder(o?.on), life = storedLife(o?.life), phase = readPhase(o?.phase), url = str(o?.url) && !(on?.kind === 'operator' && on.ask === 'merge') ? httpUrl(o.url) : undefined
    if (!o || !normKey || kept.has(normKey) || !on || !life || typeof o.text !== 'string' || !num(o.rev) || !Number.isInteger(o.rev) || o.rev < 1 || !num(o.createdAt) || !num(o.updatedAt)) {
      dropped.push(JSON.stringify(entry)?.slice(0, 120) ?? 'undefined')
      continue
    }
    kept.set(normKey, { key, normKey, on, text: o.text, ...('phase' in phase && phase.phase && { phase: phase.phase }), ...(url && { url }), rev: o.rev, createdAt: o.createdAt, updatedAt: o.updatedAt, life })
  }
  return { ...(kept.size ? { items: [...kept.values()] } : {}), dropped }
}

/** A holder as a session reads it. Never "you": a session that has just been cleared would take that for itself. */
const holderWord = (on: ItemHolder): string => on.kind === 'operator' ? `the operator (${on.ask})` : 'name' in on ? on.name : on.kind

const echoOf = (i: ThreadItem, now: number): string =>
  `${i.key} → ${holderWord(i.on)}${isPushedSince(i) ? ' (pushed since)' : ''}${now - i.updatedAt >= AGE_SHOWN_MS ? ` ${formatDuration(now - i.updatedAt)}` : ''}`

/** The open items in one line, as a tool result and a message's `open_items` carry them; '' with none. */
export function formatOpenEcho(items: readonly ThreadItem[], now: number): string {
  const said = openItems(items).map(i => echoOf(i, now))
  return said.length ? `open: ${said.join(' · ')}` : ''
}

/** A session's start notice: the items it takes over; '' with none. */
export function formatItemsNotice(items: readonly ThreadItem[], now: number): string {
  const lines = openItems(items).map(i => `- ${echoOf(i, now)}${i.text ? `: ${i.text}` : ''}${linkOf(i) ? ` (${linkOf(i)})` : ''}`)
  return lines.length ? `[system] Open items on this thread (they persist across restarts, and an item keeps its key):\n${lines.join('\n')}` : ''
}

/** What a kill withdrew, as whoever killed reads it; '' with none. */
export function formatWithdrawnItemsNote(withdrawn: readonly WithdrawnItem[]): string {
  const on = (h: ItemHolder): string => h.kind === 'operator' ? `waited on the operator: ${h.ask}` : 'name' in h ? `on ${h.name}` : h.kind === 'me' ? 'on the session' : 'queued'
  return withdrawn.length ? `Withdrew ${withdrawn.length} open item${withdrawn.length === 1 ? '' : 's'}: ${withdrawn.map(i => `${i.key}${i.text ? `, "${i.text}"` : ''} (${on(i.on)})`).join('; ')}.` : ''
}
