import { existsSync } from 'fs'
import { join, basename } from 'path'
import { recordEvent } from '../../infra/events.js'
import { HYDRA_ACTOR } from '../../shared/events.js'
import { DEFAULT_SLACK_APP, routerOf, type Guard, type HydraConfig } from '../../config/types.js'
import { appName } from './app.js'
import { oneLine } from '../../shared/untrusted-text.js'
import { archiveUrl, conversationId, appOfEntry, appPrefix, scopeKey, TOP_LEVEL } from '../../shared/slack-conversation.js'
import { route, refusal, notServedBy, identify, currentId, isLive, isSessionThread, MAIN } from '../../routing/route.js'
import { transcribeDownloads, mergeTranscripts, type AudioInput } from '../../infra/transcription.js'
import { runGuard, type GuardInput, type GuardVerdict } from '../../infra/guard.js'
import type { DeliverOutcome } from '../../app/targets.js'
import { spelledBare } from '../../shared/target-kind.js'
import { receivedLine } from './lines.js'
import type { RouteTarget, FileRef, SlackActions, ConversationConfig, ConversationEntry, ConversationDeps, Removal } from './conversation-types.js'
import { isDmPlace } from '../../config/types.js'
import { isDm, placeName, placesOf, placeOptions, addressOf } from './places.js'
import { type Item, BATCH_MAX_BYTES, EXTERNAL_AUDIENCE_NOTE, formatDelivery, NEW_TO_MAIN_NOTE, ROUTER_MAIN_NOTE, boundSessionFacts, BOUND_NOTE_ROOM, boundSessionNote, packItems, itemKey, itemOrderTs } from './items.js'
import { cmpTs, insertTs, insertEdit, hasOwed, clearWaitIfDone, keyOf, noteTalk, DELIVERED_KEEP, EDITS_KEEP } from './entries.js'
import type { Notices } from './notices.js'

type PendingBatch = { items: Item[]; timer: ReturnType<typeof setTimeout> }

/** What delivery needs of the table: the entries it reads and writes (the table is their owner), and the two table calls and three notices it makes. */
export type DeliveryHost = {
  deps: ConversationDeps
  entries: ReadonlyMap<string, ConversationEntry>
  actions: ReadonlyMap<string, SlackActions>
  persist(): void
  unwatch(channel: string, threadTs: string, app: string | undefined, quiet: boolean, who: Removal): boolean
  notices: Pick<Notices, 'drop' | 'alertOnce' | 'reactAs'>
}

const NAME_TTL_MS = 24 * 3600_000
const NAME_MISS_TTL_MS = 5 * 60_000
const NAMES_PRUNE_AT = 5000
const NAME_TIMEOUT_MS = 3000
/** The kinds of item that are a message the operator wrote, and so answer what waits on them; a kind added later does not, until listed here. */
const ANSWERING_KINDS: readonly Item['kind'][] = ['mention', 'follow-up', 'dm']
const OWED_KEEP = 200
const OWED_FULL_WHY = `more than ${OWED_KEEP} messages were owed in one thread, so the oldest is no longer retried`
const FILE_MAX_BYTES = 20 * 1024 * 1024
const safeFileName = (name: string): string => (basename(name).replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '_').slice(0, 100)) || 'file'
const GUARD_CONCURRENCY = 4

/** Whether a Slack-derived name reads as `operator` or as a rostered person's id. */
const isDisguise = (h: HydraConfig, name: string): boolean => {
  const n = name.replace(/\s+/g, ' ').trim().toLowerCase()
  return n === 'operator' || Object.keys(h.people).some(id => id.toLowerCase() === n)
}

/** `fn` over `xs`, at most `limit` at a time, results in order. */
async function mapLimit<T, R>(xs: T[], limit: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(xs.length)
  let next = 0
  await Promise.all(Array.from({ length: Math.min(limit, xs.length) }, async () => {
    while (next < xs.length) { const n = next++; out[n] = await fn(xs[n]) }
  }))
  return out
}

/**
 * The delivered list is the exact dedupe, capped at DELIVERED_KEEP. Catch-up rereads a thread from its oldest owed
 * message, and Slack returns the thread's parent with every read, so neither those messages nor the parent are ever
 * trimmed away: a delivered ts trimmed there would be delivered again.
 */
function keepDelivered(delivered: string[], owed: string[] | undefined, parent: string): string[] {
  if (delivered.length <= DELIVERED_KEEP) return delivered
  const floor = owed?.length ? [...owed].sort(cmpTs)[0] : undefined
  const cut = delivered.length - DELIVERED_KEEP
  const reread = floor ? delivered.findIndex(t => cmpTs(t, floor) >= 0) : -1
  const firstKept = reread === -1 ? cut : Math.min(cut, reread)
  const kept = delivered.slice(firstKept)
  return delivered.includes(parent) && !kept.includes(parent) ? [parent, ...kept] : kept
}

/**
 * Everything between a message being owed and it landing: the coalescing window, the guard, the names, the files, the send, and settling what was done.
 * Deliveries go out one at a time, in the order they were scheduled (`chain`); each thread's flushes run in order.
 */
export class Delivery {
  // Deliveries go out one at a time, in the order they were scheduled.
  private chain: Promise<void> = Promise.resolve()
  private readonly names = new Map<string, { name?: string; at: number }>()   // by `<app>:<user id>`: a user id belongs to one app's workspace
  private readonly nameFlights = new Map<string, Promise<string | undefined>>()
  private readonly downloads = new Map<string, Promise<void>>()

  private readonly pending = new Map<string, PendingBatch>()
  // Handed to the delivery chain but not yet settled. A replay of one of these (a catch-up pass fires on every reconnect, and a refill can take a while) would otherwise open a second batch and deliver it twice.
  private readonly inflight = new Map<string, Set<string>>()
  // Messages whose `this.post` RPC is actively running right now (distinct from merely queued in `inflight`).
  private readonly sending = new Map<string, Set<string>>()
  // Edit deliveries currently in flight: thread key -> message ts -> editedTs values in flight.
  private readonly inflightEdits = new Map<string, Map<string, string[]>>()
  // Each thread's flushes run in order, but the work before sending (names, beforeDeliver) runs beside other threads': one slow guard holds back only its own thread.
  private readonly threadRuns = new Map<string, Promise<void>>()
  // Why each conversation's last delivery failed, until one lands or nothing is owed: what `lateOwed` says.
  private readonly failing = new Map<string, string>()
  // What each app's connection offered for display names, keyed by app id.
  private readonly resolvers = new Map<string, NonNullable<ConversationDeps['resolveName']>>()

  constructor(private readonly host: DeliveryHost) {
    if (host.deps.resolveName) this.resolvers.set(DEFAULT_SLACK_APP, host.deps.resolveName)
  }

  /** Supplied once an app's listener has a Slack client: display names for the senders in its deliveries. */
  setResolver(app: string | undefined, fn: ConversationDeps['resolveName']): void { if (fn) this.resolvers.set(appOfEntry({ app }), fn); else this.resolvers.delete(appOfEntry({ app })) }
  /** A batch for the thread waits in the coalescing window. */
  hasPending(key: string): boolean { return this.pending.has(key) }
  /** A batch waits in the window, or is handed to the chain and not yet settled. */
  isBusy(key: string): boolean { return this.pending.has(key) || !!this.inflight.get(key)?.size || !!this.inflightEdits.get(key)?.size }
  /** The waiting batch holds the message at `ts`. */
  pendingHas(key: string, ts: string): boolean { return !!this.pending.get(key)?.items.some(i => i.ts === ts && i.kind !== 'edit') }
  /** The waiting batch holds an edit of the message at `ts`. */
  pendingHasEdit(key: string, ts: string): boolean { return !!this.pending.get(key)?.items.some(i => i.ts === ts && i.kind === 'edit') }
  /** The message at `ts` is handed to the chain and not yet settled. */
  inflightHas(key: string, ts: string): boolean { return !!this.inflight.get(key)?.has(ts) }
  /** Messages currently inside `this.post` for `key` (already being sent, not merely queued). */
  sendingOf(key: string): ReadonlySet<string> | undefined { return this.sending.get(key) }
  /** An edit of `ts` at `editedTs` (or newer) is handed to the chain and not yet settled. */
  inflightHasEdit(key: string, ts: string, editedTs: string): boolean {
    return !!this.inflightEdits.get(key)?.get(ts)?.some(t => cmpTs(t, editedTs) >= 0)
  }
  /** Clear all owed edits on `entry` (e.g. when `deliver_edits = false`). */
  clearAllOwedEdits(entry: ConversationEntry): void {
    if (!entry.owedEdits) return
    delete entry.owedEdits
    clearWaitIfDone(entry)
    this.host.persist()
  }
  /** Update a normal message still sitting in the coalescing window with the operator's edit, so only the latest text is delivered once. */
  updatePending(key: string, ts: string, text: string, editedTs: string): 'updated' | 'stale' | 'absent' {
    const item = this.pending.get(key)?.items.find(i => i.ts === ts && i.kind !== 'edit')
    if (!item) return 'absent'
    if (item.editedTs && cmpTs(editedTs, item.editedTs) <= 0) return 'stale'
    item.text = text
    item.editedTs = editedTs
    return 'updated'
  }
  /** Why the thread's last delivery failed, if it did. */
  failureOf(key: string): string | undefined { return this.failing.get(key) }
  /** Forget the failure text of every thread `owed` says has nothing owed. */
  pruneFailures(owed: (key: string) => boolean): void { for (const k of [...this.failing.keys()]) if (!owed(k)) this.failing.delete(k) }
  /** Drop the thread's waiting batch without delivering it. */
  cancel(key: string): void {
    const pending = this.pending.get(key)
    if (pending) { clearTimeout(pending.timer); this.pending.delete(key) }
  }
  /** Stop every waiting batch's timer without delivering. */
  cancelAll(): void {
    for (const b of this.pending.values()) clearTimeout(b.timer)
    this.pending.clear()
  }

  /** A reaction that did not land is forgotten, so Slack sending it again (or the person adding it again) delivers it. */
  private undo(entry: ConversationEntry, mark: string): void {
    if (this.host.entries.get(keyOf(entry)) !== entry || !entry.reacted?.includes(mark)) return
    entry.reacted = entry.reacted.filter(m => m !== mark)
    if (!entry.reacted.length) delete entry.reacted
    this.host.persist()
  }

  private releasedByHost(key: string, entry: ConversationEntry): boolean {
    const host = `${entry.channel}:${entry.threadTs}`
    if (!entry.specialist || !isSessionThread(entry.specialist) || !this.host.deps.hosted?.(host)) return false
    if (this.host.entries.get(key) !== entry) return true
    const owed = entry.owed?.length ?? 0
    this.host.unwatch(entry.channel, entry.threadTs, entry.app, true, { by: HYDRA_ACTOR, reason: 'hosted' })
    this.host.deps.alert?.(`ℹ️ ${conversationId(entry)} is now a hydra session's own thread, so this session stopped listening to it${owed ? ` (${owed} owed dropped)` : ''}.`, entry.specialist, appOfEntry(entry))
    return true
  }

  /**
   * One reaction, sent as a message would be: to the conversation's binding, if it still admits the person, after the guard, named as the
   * roster names them. It is never owed: Slack does not replay it, and a message's retry (catch-up reading the thread again) would not find it.
   */
  private async deliverReaction(key: string, entry: ConversationEntry, item: Item, mark: string, enqueuedCfg: ConversationConfig): Promise<void> {
    if (this.releasedByHost(key, entry)) return
    const cfg = this.host.deps.config(entry.app) ?? enqueuedCfg
    const to = entry.specialist ? currentId(cfg.hydra, entry.specialist) : undefined
    if (!to || !isLive(cfg.hydra, to)) return this.undo(entry, mark)
    const { named, verdicts } = await this.admit(entry, cfg, [item], () => to)
    // Refused now (a role taken away), or the guard says drop or deferred: nothing is sent, and the same reaction may come again. A redirect is not followed: it goes to the binding.
    if (!named.length || verdicts[0].verdict === 'drop' || verdicts[0].verdict === 'deferred') return this.undo(entry, mark)
    const send = this.chain.then(async () => {
      if (this.host.entries.get(key) !== entry) return
      const latestCfg = this.host.deps.config(entry.app) ?? cfg
      const latest = entry.specialist ? currentId(latestCfg.hydra, entry.specialist) : undefined
      const movedSession = !!latest && latest !== to && isSessionThread(to) && isSessionThread(latest)
      if (movedSession && this.releasedByHost(key, entry)) return
      const dest = movedSession ? latest : to
      const sendCfg = movedSession ? latestCfg : cfg
      const result = await this.post(entry, { to: dest }, named, sendCfg)
      if (result.ok) this.host.deps.log(`daemon: slack connector: delivered a reaction in ${key} (to ${item.ts}) to ${spelledBare(dest)}${result.duplicate ? ' (already delivered)' : ''}\n`)
      else { this.undo(entry, mark); this.host.deps.log(`daemon: slack connector: delivering a reaction in ${key} to ${spelledBare(dest)} failed: ${result.failure.reason}\n`) }
    })
    this.chain = send.catch(() => {})
    await send
  }

  enqueue(entry: ConversationEntry, item: Item, cfg: ConversationConfig): void {
    // Owed before anything is sent: a crash inside the window leaves this for catch-up to find.
    const before = entry.owed ?? []
    entry.owed = insertTs([...before], item.ts, OWED_KEEP)
    this.host.persist()
    const key = keyOf(entry)
    const batch = this.pending.get(key)
    if (batch) {
      if (!batch.items.some(i => i.ts === item.ts && i.kind !== 'edit')) batch.items.push(item)
    } else {
      const timer = setTimeout(() => this.flushKey(key, cfg), cfg.coalesceMs)
      ;(timer as { unref?: () => void }).unref?.()
      this.pending.set(key, { items: [item], timer })
    }
    // Cut from owed but still in the window or in flight: that delivery may yet land, and a failure there is counted then.
    const live = new Set([...(this.pending.get(key)?.items.filter(i => i.kind !== 'edit').map(i => i.ts) ?? []), ...(this.inflight.get(key) ?? [])])
    const lost = [...before, item.ts].filter(ts => !entry.owed!.includes(ts) && !live.has(ts))
    if (lost.length) this.host.notices.drop('owed-full', entry, lost, OWED_FULL_WHY)
  }

  /**
   * An operator edit to an earlier message in a bound conversation: persisted in `owedEdits` before sending and coalesced in the existing
   * window so rapid edits produce one delivery with the last text. Returns false when an equal or newer edit for `ts` is already pending.
   */
  enqueueEdit(entry: ConversationEntry, item: Item & { editedTs: string }, cfg: ConversationConfig): boolean {
    const key = keyOf(entry)
    const batch = this.pending.get(key)
    const existing = batch?.items.find(i => i.ts === item.ts && i.kind === 'edit')
    if (existing) {
      if (existing.editedTs && cmpTs(item.editedTs, existing.editedTs) <= 0) return false
      existing.text = item.text
      existing.editedTs = item.editedTs
    }
    const before = entry.owedEdits ? { ...entry.owedEdits } : {}
    entry.owedEdits = insertEdit(entry.owedEdits, item.ts, item.editedTs, OWED_KEEP)
    this.host.persist()
    if (!existing) {
      if (batch) batch.items.push(item)
      else {
        const timer = setTimeout(() => this.flushKey(key, cfg), cfg.coalesceMs)
        ;(timer as { unref?: () => void }).unref?.()
        this.pending.set(key, { items: [item], timer })
      }
    }
    const live = new Set([...(this.pending.get(key)?.items.filter(i => i.kind === 'edit').map(i => i.ts) ?? []), ...(this.inflightEdits.get(key)?.keys() ?? [])])
    const lost = Object.keys(before).filter(ts => !entry.owedEdits?.[ts] && !live.has(ts))
    if (lost.length) this.host.notices.drop('owed-full', entry, lost, OWED_FULL_WHY)
    return true
  }

  /** Display name for a user id, cached. A slow or failing lookup yields no name, never a delay. */
  private async nameOf(userId: string, app: string): Promise<string | undefined> {
    const resolve = this.resolvers.get(app)
    if (!resolve) return undefined
    const now = this.host.deps.now()
    const id = scopeKey(app, userId)
    const hit = this.names.get(id)
    if (hit && now - hit.at < (hit.name ? NAME_TTL_MS : NAME_MISS_TTL_MS)) return hit.name
    let flight = this.nameFlights.get(id)
    if (!flight) {
      flight = Promise.race([
        resolve(userId).catch(() => undefined),
        new Promise<undefined>(res => { const t = setTimeout(() => res(undefined), NAME_TIMEOUT_MS); (t as { unref?: () => void }).unref?.() }),
      ]).then(name => {
        const at = this.host.deps.now()
        this.names.set(id, { name, at })
        // Entries are only checked on a hit: when the map grows past a bound, drop the expired ones.
        if (this.names.size > NAMES_PRUNE_AT) for (const [k, v] of this.names) if (at - v.at >= (v.name ? NAME_TTL_MS : NAME_MISS_TTL_MS)) this.names.delete(k)
        return name
      })
        .finally(() => this.nameFlights.delete(id))
      this.nameFlights.set(id, flight)
    }
    return flight
  }

  private flushKey(key: string, cfg: ConversationConfig): void {
    const batch = this.pending.get(key)
    if (!batch) return
    clearTimeout(batch.timer)
    this.pending.delete(key)
    const entry = this.host.entries.get(key)
    if (!entry) return
    const items = [...batch.items].sort((a, b) => cmpTs(itemOrderTs(a), itemOrderTs(b)))
    const flying = this.inflight.get(key) ?? new Set<string>()
    const flyingEdits = this.inflightEdits.get(key) ?? new Map<string, string[]>()
    for (const i of items) {
      if (i.kind === 'edit' && i.editedTs) {
        const list = flyingEdits.get(i.ts) ?? []
        list.push(i.editedTs)
        flyingEdits.set(i.ts, list)
      } else flying.add(i.ts)
    }
    if (flying.size) this.inflight.set(key, flying)
    if (flyingEdits.size) this.inflightEdits.set(key, flyingEdits)
    this.onThread(key, () => this.deliverItems(key, entry, items, cfg), err => this.host.deps.log(`daemon: slack connector: delivering ${key} failed: ${err instanceof Error ? err.stack ?? err.message : err}\n`))
  }

  /** A reaction on a thread's message, delivered in its turn: after what is already in flight in that thread, and undone if the delivery throws. */
  enqueueReaction(entry: ConversationEntry, item: Item, mark: string, cfg: ConversationConfig): void {
    const key = keyOf(entry)
    this.onThread(key, () => this.deliverReaction(key, entry, item, mark, cfg), err => { this.undo(entry, mark); this.host.deps.log(`daemon: slack connector: delivering a reaction in ${key} failed: ${err instanceof Error ? err.stack ?? err.message : err}\n`) })
  }

  /** The one rule for a thread's order: a step runs after the previous one in that thread has settled. A step that throws goes to `failed`, so it never holds up the next. */
  private onThread(key: string, step: () => Promise<void>, failed: (err: unknown) => void): void {
    const run = (this.threadRuns.get(key) ?? Promise.resolve()).then(step).catch(failed)
    this.threadRuns.set(key, run)
    void run.finally(() => { if (this.threadRuns.get(key) === run) this.threadRuns.delete(key) })
  }

  private async deliverItems(key: string, entry: ConversationEntry, items: Item[], cfg: ConversationConfig): Promise<void> {
    const startHolder = entry.specialist
    try {
      await this.deliverBatches(key, entry, items, cfg)
    } finally {
      const flying = this.inflight.get(key)
      const flyingEdits = this.inflightEdits.get(key)
      for (const i of items) {
        if (i.kind === 'edit' && i.editedTs) {
          const list = flyingEdits?.get(i.ts)
          if (list) {
            const idx = list.indexOf(i.editedTs)
            if (idx !== -1) list.splice(idx, 1)
            if (!list.length) flyingEdits!.delete(i.ts)
          }
        } else flying?.delete(i.ts)
      }
      if (flying && flying.size === 0) this.inflight.delete(key)
      if (flyingEdits && flyingEdits.size === 0) this.inflightEdits.delete(key)
      if (this.host.entries.get(key) === entry && entry.specialist && entry.specialist !== startHolder && hasOwed(entry)) {
        this.host.deps.onOwedMoved?.(entry)
      }
    }
  }

  private async deliverBatches(key: string, entry: ConversationEntry, items: Item[], enqueuedCfg: ConversationConfig): Promise<void> {
    if (this.releasedByHost(key, entry)) return
    // Where each message goes was fixed when its conversation opened: its binding. Who may reach it is read now, from the current config, so a role taken away refuses at once. Read once for
    // the whole burst, so a split burst lands in one place.
    const app = appOfEntry(entry)
    const cfg = this.host.deps.config(entry.app) ?? enqueuedCfg
    const h = cfg.hydra
    // `deliver_edits = false`: send no edits, clear any owed edits, and write nothing to `entry.edits`.
    if (h.slackDeliverEdits === false) {
      this.clearAllOwedEdits(entry)
      items = items.filter(i => i.kind !== 'edit').map(i => i.editedTs ? { ...i, editedTs: undefined } : i)
      if (!items.length) return
    }
    const homes = new Map(items.map(i => {
      const raw = entry.specialist
      return [itemKey(i), raw ? currentId(h, raw) : undefined] as const
    }))
    // A specialist hydra.toml no longer declares (removed since this arrived): routed anew, now. If nothing hears the
    // place any more, it is lost: a drop, surfaced. Otherwise it stays owed, and its replay binds to whoever hears it now.
    // An edit never moves a binding or re-routes: if its specialist is gone, clear its owed edit without re-routing.
    const homeless = items.filter(i => { const to = homes.get(itemKey(i)); return !to || !isLive(h, to) })
    if (homeless.length) {
      const homelessEdits = homeless.filter(i => i.kind === 'edit')
      if (homelessEdits.length) {
        for (const i of homelessEdits) if (i.editedTs) this.clearOwedEdit(entry, i.ts, i.editedTs)
        this.host.persist()
      }
      const homelessMsgs = homeless.filter(i => i.kind !== 'edit')
      // Routed anew as its sender would be now: their rules, and the operator's DM to main, count.
      const lost = homelessMsgs.filter(i => route(h, { from: addressOf(i.user), at: placesOf(cfg, entry.channel), addressed: true, app }).fate !== 'deliver')
      if (lost.length) {
        this.host.notices.drop('unrouted', entry, lost.map(i => i.ts), 'it was accepted, but its specialist is gone and nothing that hears this place now takes it from its sender')
        this.settle(key, entry, lost.map(i => i.ts))
      }
      if (lost.length < homelessMsgs.length) this.host.deps.log(`daemon: slack connector: ${key}: ${homelessMsgs.length - lost.length} message(s) were for a specialist hydra.toml no longer declares; they stay owed and are routed anew when catch-up replays them\n`)
      items = items.filter(i => !homeless.includes(i))
    }
    const place = placeName(cfg, entry.channel)
    const g = h.guard
    const { named, verdicts, senders, refused } = await this.admit(entry, cfg, items, i => homes.get(itemKey(i))!)
    for (const { item, why } of refused) {
      // Accepted, then `reachable_by` changed while it waited: a drop, settled and surfaced.
      if (item.kind === 'edit') {
        if (item.editedTs) this.clearOwedEdit(entry, item.ts, item.editedTs)
        this.host.persist()
      } else {
        this.host.notices.drop('refused', entry, [item.ts], `it was accepted, but now ${why}`)
        this.settle(key, entry, [item.ts])
      }
    }
    if (!named.length) return
    const groups = new Map<string, Item[]>()
    const fallbackOf = new Map<string, string>()
    named.forEach((item, n) => {
      const v = verdicts[n]
      const home = homes.get(itemKey(item))!
      if (v.verdict !== 'deferred' && entry.deferredSince?.[item.ts] !== undefined) { delete entry.deferredSince[item.ts]; this.host.persist() }
      if (v.verdict === 'drop') {
        this.host.notices.drop('guard', entry, [item.ts], 'the guard dropped it (exit 10)', false)
        if (item.routed?.tagged) recordEvent({ kind: 'route', app, conversation: conversationId(entry), by: addressOf(item.user), tagged: true, via: 'guard' })
        this.settleItems(key, entry, [item])
        return
      }
      if (v.verdict === 'deferred') {
        // Kept owed for the next pass, for at most owed_max from the first deferred: then it fails, visibly.
        // Unless the owed list was full and already cut it.
        if (!entry.owed?.includes(item.ts)) { this.host.notices.drop('owed-full', entry, [item.ts], OWED_FULL_WHY); return }
        const since = entry.deferredSince?.[item.ts] ?? this.host.deps.now()
        if (entry.deferredSince?.[item.ts] === undefined) { (entry.deferredSince ??= {})[item.ts] = since; this.host.persist() }
        if (this.host.deps.now() - since > g!.owedMaxMs) {
          this.host.notices.drop('expired', entry, [item.ts], `the guard said deferred (exit 75) for longer than owed_max (${Math.round(g!.owedMaxMs / 60_000)} min)`)
          this.settle(key, entry, [item.ts])
          return
        }
        this.host.deps.log(`daemon: slack connector: the guard said deferred (exit 75) for ${key} ts ${item.ts}; it stays owed and the next catch-up pass offers it again\n`)
        return
      }
      if (v.verdict === 'open') this.host.deps.log(`daemon: slack connector: the guard ${v.why} for ${key} ts ${item.ts}; delivering anyway\n`)
      let to = v.verdict === 'deliver' && v.target ? currentId(h, v.target) : home
      if (to !== home && isSessionThread(to)) {
        // A session's thread is held only by that session's own bind: a guard can't send a conversation's message there.
        this.host.deps.log(`daemon: slack connector: the guard redirected ${key} ts ${item.ts} to the session thread ${to}, which only that session's bind may hold; delivering to ${home}\n`)
        this.host.notices.alertOnce(`guard-redirect:${to}`, home, `⚠️ The guard redirected a Slack message in ${place} to the session thread ${to}, so it went to ${home} instead: a guard redirects only to a specialist (or main).`, app)
        to = home
      }
      if (to !== home) {
        // A redirect does not get around `reachable_by`: the specialist it names must admit the sender too.
        // The app that heard the conversation is the one this message came through.
        const why = refusal(h, to, senders.get(itemKey(item))!, { app })
        if (why) {
          this.host.deps.log(`daemon: slack connector: the guard redirected ${key} ts ${item.ts} to ${to}, but ${why}; delivering to ${home}\n`)
          // A redirect to a specialist that doesn't exist, or that this app cannot be served by, is the guard misconfigured: said once per episode, or a typo would quietly send everything to the default forever.
          const apart = notServedBy(h, to, app)
          if (apart) this.host.notices.alertOnce(`guard-redirect:${to}`, home, `⚠️ The guard redirected a Slack message in ${place} to "${to}", but ${apart}, so it went to ${home} instead. Fix the guard, or change which apps "${to}" is pinned to in hydra.toml.`, app)
          else if (!isLive(h, to)) this.host.notices.alertOnce(`guard-redirect:${to}`, home, `⚠️ The guard redirected a Slack message in ${place} to "${to}", which is no specialist in hydra.toml, so it went to ${home} instead. Fix the guard, or declare [specialists.${to}].`, app)
          to = home
        } else {
          this.host.deps.log(`daemon: slack connector: the guard redirected ${key} ts ${item.ts} from ${home} to ${to}\n`)
          fallbackOf.set(to, home)
        }
      }
      groups.set(to, [...(groups.get(to) ?? []), item])
    })
    // Attachments are fetched only for what will be delivered, two messages at a time, before this thread's turn to send.
    const files = !!placeOptions(cfg, entry.channel)?.files
    for (const [to, group] of groups) groups.set(to, await mapLimit(group, 2, i => i.files?.length ? this.saveFiles(entry, cfg, i, files, to) : Promise.resolve(i)))
    // Only the sending is serialized across threads. Re-read the binding right before sending for a release or session-to-session move.
    const send = this.chain.then(async () => {
      for (const [to, group] of groups) {
        if (this.host.entries.get(key) !== entry) return
        const latestCfg = this.host.deps.config(entry.app) ?? cfg
        const latest = entry.specialist ? currentId(latestCfg.hydra, entry.specialist) : undefined
        const fallback = fallbackOf.get(to)
        const home = fallback ?? to
        const movedSession = !!latest && latest !== home && isSessionThread(home) && isSessionThread(latest)
        if (!movedSession) {
          await this.deliverGroup(key, entry, { to }, group, cfg, fallback)
          continue
        }
        if (this.releasedByHost(key, entry)) return
        // Keep a guard redirect to a specialist, changing only its fallback to the new session holder.
        if (fallback) {
          await this.deliverGroup(key, entry, { to }, group, latestCfg, latest)
          continue
        }
        await this.deliverGroup(key, entry, { to: latest }, group, latestCfg)
      }
    })
    this.chain = send.catch(() => {})
    await send
  }

  /**
   * A message's attachments, as the session will read them: downloaded at mode 0600 under the state dir when the
   * place says `files` (then copied into the recipient's own inbox when it reads only its own folder: `placeFile`), otherwise listed by name. Too large, failed or not connected: listed, with why. Never a reason to hold the message.
   * Each audio clip is transcribed here, once per delivery attempt (an owed message is offered again, and a clip shared in several messages is transcribed per message), by the step the gateway uses (`transcribeDownloads`):
   * Slack's own transcript if it had one, else the sidecar on the saved file (neither where the file is withheld: files off, or the thread read as the operator); the `[voice transcript]` block becomes the item's `spoken`. A clip with neither stays a plain attachment.
   * A sidecar that stalls holds this thread's delivery for up to HYDRA_TRANSCRIBE_TIMEOUT_MS per clip, two messages at a time; one that is down fails at once.
   * With `include_text` the guard has judged the typed text and Slack's own transcript (`guardText`); words the sidecar adds are judged here, before they join: `screenSpoken`.
   */
  private async saveFiles(entry: ConversationEntry, cfg: ConversationConfig, i: Item, enabled: boolean, to: string): Promise<Item> {
    const saved: FileRef[] = []
    const audio: AudioInput[] = []
    // Read once: a catch-up that switches this thread to the operator's token during a download must not split one file's words between the two sources.
    const asOperator = entry.via === 'user'
    for (const f of i.files ?? []) {
      let local: string | undefined
      const ref: FileRef = { name: f.name, ...(f.size !== undefined && { size: f.size }) }
      if (!enabled) ref.note = 'not downloaded (files is off for this place)'
      else if (!f.url) ref.note = 'not downloadable (Slack gave no download link: an external, hidden or deleted file)'
      else if (f.size !== undefined && f.size > FILE_MAX_BYTES) ref.note = `not downloaded (over ${FILE_MAX_BYTES / 1024 / 1024} MB)`
      else if (!this.host.actions.get(appOfEntry(entry)) || !this.host.deps.filesDir) ref.note = 'not downloaded (not connected to Slack)'
      // Files are fetched only with the bot's token, and only where the bot is: the operator's token reads text, never files.
      else if (asOperator) ref.note = "not downloaded (the bot isn't in this channel; the thread is read as the operator)"
      else {
        // Keyed by the file's own id, so a file shared in several messages is fetched once.
        const dest = join(this.host.deps.filesDir, ...(appOfEntry(entry) === DEFAULT_SLACK_APP ? [] : [appOfEntry(entry)]), entry.channel, `${f.id.replace(/[^A-Za-z0-9]/g, '')}-${safeFileName(f.name)}`)
        try {
          if (!existsSync(dest)) {
            // One download per file: two messages sharing it wait on the same one, never race on one .part.
            let flight = this.downloads.get(dest)
            if (!flight) {
              flight = this.host.actions.get(appOfEntry(entry))!.download(f.url!, dest, FILE_MAX_BYTES).finally(() => this.downloads.delete(dest))
              this.downloads.set(dest, flight)
            }
            await flight
          }
          local = dest
          // A recipient that reads only its own folder is handed a copy there: the download stays where the state folder keeps it, for the next recipient and the sweep.
          try { ref.path = await this.host.deps.placeFile?.(to, dest, f.name, conversationId(entry)) ?? dest } catch (err) {
            ref.note = `not saved in its inbox (${err instanceof Error ? err.message : err})`
            this.host.deps.log(`daemon: slack connector: saving ${f.id} for ${to} in its inbox failed: ${ref.note}\n`)
          }
        } catch (err) {
          ref.note = `not downloaded (${err instanceof Error ? err.message : err})`
          this.host.deps.log(`daemon: slack connector: downloading ${f.id} from ${entry.channel} ts ${i.ts} failed: ${ref.note}\n`)
        }
      }
      saved.push(ref)
      // The transcript needs no download when Slack gave one, unless the file is withheld (below); the sidecar needs the daemon's own saved copy (never the recipient's).
      // Slack's own words are the file's too: where the file is withheld on purpose (files off, or read as the operator), nothing from it reaches the session.
      const withheld = !enabled || asOperator
      const slackSaid = withheld ? undefined : f.transcript
      if (local || slackSaid) audio.push({ ...(local && { path: local }), name: f.name, contentType: f.mimetype ?? 'unknown', ...(slackSaid && { platformTranscript: slackSaid }) })
    }
    const transcripts = await transcribeDownloads(audio)
    const { spoken, cleared } = await this.screenSpoken(entry, cfg, i, to, audio, transcripts)
    return { ...i, saved, ...(spoken && { spoken }), ...(cleared !== spoken && { spokenCleared: cleared ?? '' }) }
  }

  /**
   * The `[voice transcript]` block an item may carry (`spoken`), and the part of it the guard has already judged (`cleared`). No words reach a session that a guard with
   * `include_text` has not judged (the operator's own are never judged): Slack's own transcript was judged with the typed text; the words the sidecar added are judged now,
   * as the whole text the session will read. The same answer as the first (a plain deliver, or the redirect that sent it to `to`) clears them; a redirect that was refused and turned back to the binding is not that answer, so the sidecar's words, judged for the redirect's target, do not go home. Anything else (a drop, a deferral,
   * another redirect) delivers the message with only what was already cleared: a verdict this late never re-routes it or holds it.
   * The guard is asked a second time for a clip the sidecar transcribed, so a guard that counts messages counts it twice.
   */
  private async screenSpoken(entry: ConversationEntry, cfg: ConversationConfig, i: Item, to: string, audio: AudioInput[], all: { name: string; text: string }[]): Promise<{ spoken?: string; cleared?: string }> {
    const block = (ts: { name: string; text: string }[]) => ts.length ? mergeTranscripts('', ts) : undefined
    const g = cfg.hydra.guard
    if (!all.length || !g?.includeText || i.operator) return { spoken: block(all), cleared: block(all) }
    const slackSaid = await transcribeDownloads(audio.filter(a => a.platformTranscript))
    if (all.length === slackSaid.length) return { spoken: block(all), cleared: block(all) }
    const v = await this.judge(g, entry, placeName(cfg, entry.channel), to, i, mergeTranscripts(i.text, all))
    const same = (t: string | undefined) => !t || currentId(cfg.hydra, t) === to
    if (v.verdict === 'open') this.host.deps.log(`daemon: slack connector: the guard ${v.why} for ${conversationId(entry)} ts ${i.ts} on the sidecar's transcript; delivering it anyway\n`)
    if (v.verdict === 'open' || (v.verdict === 'deliver' && same(v.target))) return { spoken: block(all), cleared: block(slackSaid) }
    this.host.deps.log(`daemon: slack connector: the guard did not clear the sidecar's transcript for ${conversationId(entry)} ts ${i.ts} (${v.verdict}${v.verdict === 'deliver' ? ` to ${v.target}` : ''}); delivering it without that transcript\n`)
    return { spoken: block(slackSaid), cleared: block(slackSaid) }
  }

  /** What the guard reads of an item with `include_text`: the typed text and the words Slack already transcribed. No I/O: the sidecar's words are judged in `screenSpoken`, once the file is saved. */
  private async guardText(i: Item): Promise<string> {
    const slackSaid = (i.files ?? []).flatMap(f => f.transcript ? [{ name: f.name, contentType: f.mimetype ?? 'unknown', platformTranscript: f.transcript }] : [])
    return mergeTranscripts(i.text, await transcribeDownloads(slackSaid))
  }

  /**
   * The gates every item passes on its way to a session, a message or a reaction alike, so a gate added here covers both: `reachable_by`
   * read now (a role taken away stops it: `refused`, left for the caller to settle), the sender's name (the roster's `name` wins; else Slack's
   * display name, cleaned; else the person's id), and the guard, which judges everyone but the operator. `named` and `verdicts` run together.
   */
  private async admit(entry: ConversationEntry, cfg: ConversationConfig, items: Item[], homeOf: (i: Item) => string): Promise<{ named: Item[]; verdicts: GuardVerdict[]; senders: Map<string, ReturnType<typeof identify>>; refused: { item: Item; why: string }[] }> {
    const h = cfg.hydra
    const app = appOfEntry(entry)
    const senders = new Map(items.map(i => [itemKey(i), identify(h, addressOf(i.user))] as const))
    const refused: { item: Item; why: string }[] = []
    items = items.filter(i => {
      const why = refusal(h, homeOf(i), senders.get(itemKey(i))!, { app })
      if (why) refused.push({ item: i, why })
      return !why
    })
    // The one place a sender gets a name: the roster's `name` wins; else Slack's display name (a stranger, or a person declared without a `name`),
    // else the person's id.
    const users = [...new Set(items.filter(i => !senders.get(itemKey(i))!.person?.name).map(i => i.user).filter((u): u is string => !!u))]
    const resolved = new Map(await Promise.all(users.map(async u => [u, await this.nameOf(u, app)] as const)))
    const named = items.map(i => {
      const who = senders.get(itemKey(i))!
      // A Slack display name is the sender's own free text: no mentions or special links (<@U…>, <!here>), so it cannot pose as another sender.
      const cleaned = (i.user ? resolved.get(i.user) : undefined)?.replace(/<[@!#][^>]*>/g, '')
      // A display name that reads as a rostered person or as `operator` is a disguise next to person="carol" operator=false: the sender's own id stands instead.
      const slackName = cleaned && isDisguise(h, cleaned) ? who.person?.id ?? i.user : cleaned
      return { ...i, name: who.person?.name ?? slackName ?? who.person?.id, ...(who.person && { person: who.person.id }), roles: who.roles, operator: who.operator }
    })
    // The guard judges each item from anyone but the operator, and may send it somewhere else. Groups keep the burst's order.
    const g = h.guard
    const place = placeName(cfg, entry.channel)
    const verdicts = await mapLimit(named, GUARD_CONCURRENCY, i => g && !i.operator ? this.judge(g, entry, place, homeOf(i), i) : Promise.resolve<GuardVerdict>({ verdict: 'deliver' }))
    return { named, verdicts, senders, refused }
  }

  /** One send: the items as the session reads them, to `target`. The target is part of the key: the same items re-routed elsewhere are a different send. */
  private async post(entry: ConversationEntry, target: RouteTarget, batch: Item[], cfg: ConversationConfig): Promise<DeliverOutcome> {
    // A channel thread main hears for the first time: main is told what it may do with it. A DM or a group DM is main's to answer, and has no session to hand it to.
    const fresh = target.to === MAIN && !isDm(entry.channel) && !cfg.directory.isGroupDm?.(entry.channel) && entry.threadTs !== TOP_LEVEL && !entry.delivered?.length
    // The session the conversation is bound to reads, with each message (a reaction too), whether the app was tagged and by whom, and one line on
    // what that likely means. deliverGroup added the facts already, to pack with them: adding them again changes nothing.
    const toSession = isSessionThread(target.to)
    const items = toSession ? boundSessionFacts(batch) : batch
    const note = fresh ? (routerOf(cfg.hydra, appOfEntry(entry)) === MAIN ? ROUTER_MAIN_NOTE : NEW_TO_MAIN_NOTE) : toSession ? boundSessionNote(items, appName(cfg.hydra.slackApps, appOfEntry(entry)), !!this.host.deps.speaksIn?.(target.to)) : undefined
    const message = formatDelivery(entry, items, { place: placeName(cfg, entry.channel), ...(cfg.workspaceUrl && { workspaceUrl: cfg.workspaceUrl }), ...(note && { note }) })
    const idempotencyKey = `slack-watch-${appPrefix(entry.app, '-')}${entry.channel}-${entry.threadTs}-${itemKey(batch[0])}-${itemKey(batch[batch.length - 1])}-${target.to}`
    // Written to the app: a tag anywhere, or its own DM. A DM with another person is only overheard.
    const botDm = placesOf(cfg, entry.channel).some(isDmPlace)
    const told = batch.filter(i => i.operator && (i.kind === 'mention' || i.routed?.tagged || (i.kind === 'dm' && botDm))).map(i => Math.floor(parseFloat(i.ts) * 1000))
    try { return await this.host.deps.deliver({ ...target, conversation: conversationId(entry) }, message, idempotencyKey, batch.some(i => i.operator && ANSWERING_KINDS.includes(i.kind)), told.length ? Math.max(...told) : undefined) } catch (err) {
      // A deliver that threw: failed (exit 6), as targets.ts's `deliverVia` answers a throw.
      return { ok: false, failure: { kind: 'failed', reason: err instanceof Error ? err.message : String(err) } }
    }
  }

  /** One message's verdict from the guard. A guard that throws fails open, like one that crashes. */
  private async judge(g: Guard, entry: ConversationEntry, place: string, to: string, i: Item, text?: string): Promise<GuardVerdict> {
    const input: GuardInput = {
      person: i.person ?? null, roles: i.roles ?? ['anyone'], place, conversation: conversationId(entry), target: spelledBare(to),
      ...(g.includeText && { text: text ?? await this.guardText(i) }),
    }
    try { return await (this.host.deps.guard ?? runGuard)(g, input) } catch (err) {
      return { verdict: 'open', why: `threw: ${err instanceof Error ? err.message : err}` }
    }
  }

  /** These ts are done with: delivered, or dropped for good. Replays of them deliver nothing. */
  settle(key: string, entry: ConversationEntry, ts: string[]): void {
    if (this.host.entries.get(key) !== entry) return
    for (const t of ts) entry.delivered = insertTs(entry.delivered, t, Infinity)
    entry.delivered = keepDelivered(entry.delivered!, entry.owed?.filter(t => !ts.includes(t)), entry.threadTs)
    const settled = new Set(ts)
    const owed = (entry.owed ?? []).filter(t => !settled.has(t))
    if (owed.length) entry.owed = owed; else delete entry.owed
    clearWaitIfDone(entry)
    if (entry.deferredSince) { for (const t of ts) delete entry.deferredSince[t]; if (!Object.keys(entry.deferredSince).length) delete entry.deferredSince }
    this.host.persist()
  }

  private clearOwedEdit(entry: ConversationEntry, ts: string, editedTs: string): void {
    const cur = entry.owedEdits?.[ts]
    if (!cur || cmpTs(cur, editedTs) > 0) return
    delete entry.owedEdits![ts]
    if (!Object.keys(entry.owedEdits!).length) delete entry.owedEdits
    clearWaitIfDone(entry)
  }

  /** Settle a delivered or permanently-dropped batch: messages update `delivered`/`owed`, edits update `edits`/`owedEdits` (never `delivered`). */
  private settleItems(key: string, entry: ConversationEntry, batch: Item[]): void {
    if (this.host.entries.get(key) !== entry) return
    const normalTs = batch.filter(i => i.kind !== 'edit').map(i => i.ts)
    if (normalTs.length) this.settle(key, entry, normalTs)
    let editChanged = false
    for (const i of batch) {
      if (!i.editedTs) continue
      entry.edits = insertEdit(entry.edits, i.ts, i.editedTs, EDITS_KEEP)
      this.clearOwedEdit(entry, i.ts, i.editedTs)
      editChanged = true
    }
    if (editChanged) this.host.persist()
  }

  /** `fallback`: the binding, for a guard redirect whose specialist has no session record. A broken guard never holds a message back. */
  private async deliverGroup(key: string, entry: ConversationEntry, target: RouteTarget, items: Item[], cfg: ConversationConfig, fallback?: string): Promise<void> {
    // To a session's thread, each message says whether the app was tagged and by whom: added before packing, with room kept for the line, so no batch outgrows the cap.
    const toSession = isSessionThread(target.to)
    const home = fallback ?? target.to
    const maxBytes = toSession ? BATCH_MAX_BYTES - BOUND_NOTE_ROOM : BATCH_MAX_BYTES - EXTERNAL_AUDIENCE_NOTE.length
    const pack = (xs: Item[]) => xs.length ? packItems(toSession ? boundSessionFacts(xs) : xs, maxBytes) : []
    // Edits pack in their own batches so they never alter an ordinary batch's idempotency key, packing, or wait clock.
    const batches = [...pack(items.filter(i => i.kind !== 'edit')), ...pack(items.filter(i => i.kind === 'edit'))]
    for (const batch of batches) {
      if (this.host.entries.get(key) !== entry) return
      if (isSessionThread(home)) {
        const latest = entry.specialist ? currentId((this.host.deps.config(entry.app) ?? cfg).hydra, entry.specialist) : undefined
        if (latest && latest !== home && isSessionThread(latest)) return
      }
      const editOnly = batch.every(i => i.kind === 'edit')
      const first = itemKey(batch[0])
      const last = itemKey(batch[batch.length - 1])
      const active = editOnly ? undefined : (this.sending.get(key) ?? new Set<string>())
      if (active) { for (const i of batch) active.add(i.ts); this.sending.set(key, active) }
      let result: DeliverOutcome
      try {
        result = await this.post(entry, target, batch, cfg)
        if (!result.ok && result.failure.kind === 'permanent' && batch.some(i => i.spoken)) {
          // The transcript is never why a message is lost: past the size limit, the same messages go again without it (as bare attachments).
          this.host.deps.log(`daemon: slack connector: ${key} (${first}..${last}) is too large with its voice transcripts; delivering it without them\n`)
          result = await this.post(entry, target, batch.map(({ spoken: _s, spokenCleared: _c, ...i }) => i), cfg)
        }
      } finally {
        if (active) {
          for (const i of batch) active.delete(i.ts)
          if (active.size === 0) this.sending.delete(key)
        }
      }
      if (!result.ok && this.host.entries.get(key) !== entry) {
        if (!editOnly) this.host.notices.drop('unbound', entry, batch.map(i => i.ts), `its conversation was unbound while it was being sent, and that send failed: ${result.failure.reason}`)
        return
      }
      if (!result.ok && result.failure.kind === 'wait') {
        // Not a failure: a turn. Said once an hour while it lasts, so a specialist stuck at max (no idle) is noticed.
        // Edits use their own 24h retry bound and never start or hold an entry's `waitingSince` clock for ordinary messages.
        if (!editOnly && entry.waitingSince === undefined) { entry.waitingSince = this.host.deps.now(); this.host.persist() }
        this.host.deps.log(`daemon: slack connector: ${key} waits: ${result.failure.reason}\n`)
        if (!editOnly) this.host.notices.alertOnce(`max:${target.to}`, target.to, `⏳ ${result.failure.reason}. Its messages stay owed until then.`, appOfEntry(entry))
        continue
      }
      if (!editOnly && entry.waitingSince !== undefined) { delete entry.waitingSince; this.host.persist() }
      if (!result.ok && result.failure.kind !== 'permanent') {
        const f = result.failure
        // Still owed: it stays in `owed`, so the catch-up pass fetches it again. Unless the owed list was full and cut it.
        this.host.deps.log(`daemon: slack connector: delivery to ${spelledBare(target.to)} failed for ${key} (${first}..${last}): ${f.reason}\n`)
        this.failing.set(key, oneLine(f.reason, 200))
        if (f.kind === 'no-specialist' || f.kind === 'malformed') {
          if (fallback) {
            const why = f.kind === 'malformed' ? 'cannot be read as a target' : 'has no session record'
            this.host.deps.log(`daemon: slack connector: the guard redirected ${key} (${first}..${last}) to ${target.to}, which ${why}; delivering to ${fallback}\n`)
            this.host.notices.alertOnce(`guard-redirect:${target.to}`, fallback, `⚠️ The guard redirected a Slack message in ${placeName(cfg, entry.channel)} to "${target.to}", which ${why} (${f.reason}), so it went to ${fallback} instead.`, appOfEntry(entry))
            // The words the guard cleared were judged for this conversation's own specialist; the sidecar's, judged for the redirect's target, do not follow it there.
            await this.deliverGroup(key, entry, { to: fallback }, batch.map(i => i.spokenCleared === undefined ? i : { ...i, spoken: i.spokenCleared || undefined }), cfg)
            continue
          }
          this.host.notices.alertOnce(`no-such-specialist:${target.to}`, undefined, `⚠️ Slack messages in ${placeName(cfg, entry.channel)} are owed but undeliverable: ${f.reason}. The conversation is bound to "${target.to}", ${f.kind === 'malformed' ? 'which hydra cannot read as a target' : `which has no session record; check [specialists.${target.to}] in hydra.toml`}. They stay owed for up to a day.`, appOfEntry(entry))
        }
        const cut = batch.filter(i => i.kind === 'edit' ? !entry.owedEdits?.[i.ts] : !entry.owed?.includes(i.ts)).map(itemKey)
        if (cut.length && this.host.entries.get(key) === entry) this.host.notices.drop('owed-full', entry, cut, OWED_FULL_WHY)
        continue
      }
      if (!result.ok) this.host.notices.drop('too-large', entry, batch.map(itemKey), `it can never be delivered: ${result.failure.reason}`)
      else {
        // An edit landing must not clear the failure reason of an ordinary message still owed and failing.
        if (!editOnly || !entry.owed?.length) this.failing.delete(key)
        // Every landed delivery names its target, whoever it is (main, a specialist, a thread).
        this.host.deps.log(`daemon: slack connector: delivered ${key} (${first}..${last}) to ${spelledBare(target.to)}${result.duplicate ? ' (already delivered)' : ''}\n`)
        this.ack(entry, batch, cfg)
        if (!result.duplicate) this.recordRoutes(entry, batch, target.to, cfg)   // a duplicate is a replay of a delivery whose event was written when it first landed
        if (!entry.ambient && !result.duplicate && batch.some(i => i.kind !== 'edit')) entry.unansweredAt = this.host.deps.now()
        const said = batch.filter(i => i.kind !== 'reaction' && i.kind !== 'edit').at(-1)
        if (said && !result.duplicate) noteTalk(entry, said.name ?? 'someone', said.text || (said.spoken ?? ''), this.host.deps.now(), batch.map(i => i.name))
      }
      this.settleItems(key, entry, batch)
    }
  }

  /**
   * Where each message went, written when its delivery settles (after the guard may have redirected it), once per message: a replay of one already delivered does not reach here.
   * The same point shows the session's own thread a line for each tag by someone in [people], so the line and the event cannot disagree about what was delivered.
   */
  private recordRoutes(entry: ConversationEntry, batch: Item[], to: string, cfg: ConversationConfig): void {
    for (const i of batch) {
      if (!i.routed) continue
      recordEvent({ kind: 'route', app: appOfEntry(entry), conversation: conversationId(entry), by: addressOf(i.user), tagged: i.routed.tagged, via: i.routed.via, to })
      this.showReceived(entry, i, to, cfg)
    }
  }

  /** 📨 in the thread of the session a message was delivered to: only a tag (untagged chatter would bury the thread), only by someone in [people] (a stranger's tag is the router's to refuse, not the session's to be shown). */
  private showReceived(entry: ConversationEntry, i: Item, to: string, cfg: ConversationConfig): void {
    if (!i.routed?.tagged || !i.user || !isSessionThread(to)) return
    const person = Object.values(cfg.hydra.people).find(p => p.addresses.includes(`slack:${i.user}`))
    if (!person) return
    const inThread = entry.threadTs !== TOP_LEVEL && entry.threadTs !== i.ts
    const link = cfg.workspaceUrl ? archiveUrl(cfg.workspaceUrl, entry.channel, i.ts, inThread ? entry.threadTs : undefined) : undefined
    this.host.deps.line?.(to, emoji => receivedLine(emoji, person.name ?? person.id, link, i.text))
  }

  /** The sender sees the message was picked up: the place's `ack` reaction on each delivered message. Best effort, never retried. */
  private ack(entry: ConversationEntry, batch: Item[], cfg: ConversationConfig): void {
    const name = placeOptions(cfg, entry.channel)?.ack
    const slack = this.host.actions.get(appOfEntry(entry))   // the reaction goes through the app that heard the message
    if (!name || !slack) return
    for (const i of batch) {
      if (i.kind === 'edit') continue
      this.host.notices.reactAs(slack, entry.app, entry.channel, i.ts, name)
    }
  }

  /** Deliver everything waiting now, then resolve once deliveries settle. The first half of the table's `flush`. */
  async drain(): Promise<void> {
    for (const key of [...this.pending.keys()]) { const cfg = this.host.deps.config(this.host.entries.get(key)?.app); if (cfg) this.flushKey(key, cfg) }
    while (this.threadRuns.size) await Promise.all([...this.threadRuns.values()])
    await this.chain
  }
}
