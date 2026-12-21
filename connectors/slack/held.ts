// `hydra deliver --at`: a held post, one keyed message Slack holds until its time (chat.scheduleMessage), so it posts on time while this Mac
// sleeps or the daemon is down. The key is recorded here, durably, before Slack is asked, and each call with a key runs in that key's turn, so a
// second call with it never schedules twice.
//
// Slack posts a scheduled message without metadata: its docs say a message scheduled with `metadata` does not post at all. So the key rides in
// the message's one block instead: a section block whose `block_id` is heldBlockId(key), which a posted message keeps (a markdown block's
// `block_id` Slack drops). Slack's copy is the bot's message in the thread carrying that block, and so is a late post hydra makes, which carries
// the block id as its keyed post's key too (post-once.ts), apart from any plain keyed post's. No text is compared.
//
// Each of an app's catch-up passes (listener.ts: every 10 minutes, at boot, after a reconnect or a wake) checks its held posts that are
// CHECK_AFTER_MS past their time, with one read of Slack's list and then one of the thread (decideHeld says what follows, checkHeld does it):
//   found in the thread → posted; Slack still lists it → wait for the next pass; cancelling → cancelled, never posted by hydra;
//   --not-after passed → expired, with an alert; else → posted once now, with the key, marked late by N minutes.
import { createHash } from 'crypto'
import { existsSync, readFileSync } from 'fs'
import { join } from 'path'
import { atomicWriteFileSync } from '../../infra/util.js'
import { STATE_DIR } from '../../infra/config.js'
import { checkKey, findInThread, NotConfirmed, NOT_CONFIRMED_HOLD_MS, onceSlack, postOnce, type OnceSlack, type SlackCalls } from './post-once.js'
import { deadline, outcomeUnknown, POST_BACKSTOP_MS } from './outcome.js'
import { conversationId } from '../../shared/slack-conversation.js'
import type { RawMessage } from './catchup.js'
import type { WebClient } from '@slack/web-api'
import { explainSlackError } from '../../shared/slack-client.js'
import { nowMs } from '../../shared/clock.js'

/**
 * Where a held post is. `scheduling`: recorded, and Slack was asked with no clear answer yet; `scheduled`: Slack holds it (`scheduledId`);
 * `cancelling`: a cancel Slack did not clearly carry out (no clear answer, or too near its time): hydra never posts it, and the check after its
 * time records Slack's post if Slack made one, else cancels it; `posted`: in the thread (`ts`; `lateMin` when hydra posted it after Slack did not);
 * `cancelled`: it never posts; `expired`: past `--not-after` with no post, so never posted; `failed`: hydra's late post was refused, or it could
 * not be checked (`why`). `scheduling` and `cancelling` are hydra's own: a caller sees both as `scheduled` (app/held-terms.ts heldView).
 */
export type HeldState = 'scheduling' | 'scheduled' | 'cancelling' | 'posted' | 'cancelled' | 'expired' | 'failed'

export type HeldPost = {
  key: string
  app: string
  channel: string
  /** The thread's root ts: the post goes into this thread. */
  root: string
  /** What is posted, exactly as the caller gave it: the section block's text, and the notification's. */
  text: string
  /** When Slack posts it, ms. Slack takes whole seconds. */
  postAt: number
  /** Past this (ms), no post is made: the held post expires. */
  notAfter?: number
  /** Who held it: `operator`, `specialist:<name>` or `session:<thread id>` (app/held-terms.ts). Their own held posts are the ones they may cancel and list. */
  by: string
  /** Where its alerts go: `main`, a specialist, or a session's thread id. */
  owner: string
  state: HeldState
  scheduledId?: string
  ts?: string
  lateMin?: number
  why?: string
  /** When Slack was last asked to schedule it: a call with its key before `unclearUntil` waits rather than asks again. */
  askedAt: number
  /** Since when every check of it has failed to read Slack: GIVE_UP_AFTER_MS on, it is settled. Cleared by a check that reads. */
  unreadSince?: number
  settledAt?: number
}

/** A held post is checked this long after its time: Slack has posted it by then, or dropped it. */
export const CHECK_AFTER_MS = 10 * 60_000
/** How far before its time Slack's copy may be: Slack posts at its time, and the clocks differ a little. After it, any time up to the check counts. */
export const COPY_EARLY_MS = 2 * 60_000
/** A settled held post (posted, cancelled, expired, failed) is kept this long, so a caller reading `--held` sees how it ended, and its key stays taken. */
export const KEEP_SETTLED_MS = 7 * 24 * 60 * 60_000
/** A held post its checks have not been able to read for this long is settled (failed, with an alert; a cancelling one, cancelled): its thread or channel cannot be read. */
export const GIVE_UP_AFTER_MS = 24 * 60 * 60_000
/**
 * How far this Mac's clock may be from Slack's when one is compared with the other: a scheduled message's `date_created` (Slack's) with when
 * hydra asked (this Mac's). Generous: a listing hidden by a fast clock would be scheduled twice.
 */
const CLOCKS_APART_MS = 15 * 60_000
/** Slack will not delete a scheduled message this close to its time (chat.deleteScheduledMessage). */
const UNDELETABLE_MS = 60_000
/** Pages of Slack's scheduled list read for one channel (100 each). */
const LIST_PAGES = 5

/** The held posts, one per key, in one file: read once, written whole after each change. A file that cannot be read refuses every use: a key it held could be scheduled twice. */
export class HeldStore {
  private records: Map<string, HeldPost> | undefined
  constructor(private readonly file: string, private readonly now: () => number = nowMs) {}

  private load(): Map<string, HeldPost> {
    if (this.records) return this.records
    let list: HeldPost[] = []
    if (existsSync(this.file)) {
      try { list = JSON.parse(readFileSync(this.file, 'utf8')) as HeldPost[] } catch (err) {
        throw new Error(`the held posts in ${this.file} cannot be read (${err instanceof Error ? err.message : String(err)}), so no key can be checked; fix or move the file`)
      }
    }
    this.records = new Map(list.map(r => [r.key, r]))
    return this.records
  }

  private save(): void { atomicWriteFileSync(this.file, JSON.stringify([...this.load().values()], null, 2) + '\n') }

  get(key: string): HeldPost | undefined { this.prune(); return this.load().get(key) }
  all(): HeldPost[] { this.prune(); return [...this.load().values()] }
  put(r: HeldPost): void { this.load().set(r.key, r); this.save() }
  drop(key: string): void { if (this.load().delete(key)) this.save() }

  private prune(): void {
    const m = this.load(), cutoff = this.now() - KEEP_SETTLED_MS
    let changed = false
    for (const [k, r] of m) if (r.settledAt !== undefined && r.settledAt < cutoff) { m.delete(k); changed = true }
    if (changed) this.save()
  }
}

let store: HeldStore | undefined
/** The daemon's held posts, in `<state dir>/slack-held.json`: built on first use, not at import. */
export const heldStore = (): HeldStore => store ??= new HeldStore(join(STATE_DIR, 'slack-held.json'))
/** Tests only: the next use reads the file again, as a daemon started afresh does. */
export function _reloadHeldStore(): void { store = undefined; unjoinedSince.clear() }

/**
 * Since when this daemon has seen each declared app not connected, by its passes: an app's held posts are settled without it only after a day
 * of these, so after a restart every app has a day to join, however long the daemon was down. In memory only: a restart starts it again.
 */
const unjoinedSince = new Map<string, number>()

/** One scheduled message as Slack lists it (chat.scheduledMessages.list), its times in seconds. Slack lists no thread, block or metadata. */
export type Listed = { id: string; post_at: number; date_created?: number }

/** The one block a held post is: the text, as mrkdwn (as a message's `text` is), and the key in its `block_id`, which a posted message keeps. */
export type HeldBlock = { type: 'section'; block_id: string; text: { type: 'mrkdwn'; text: string } }

/** The most a held post's text may be: one section block's text (Slack's limit). */
export const HELD_TEXT_MAX = 3000

/** The `block_id` that carries a held post's key: a hash of it, so any key fits Slack's 255 characters and its id charset. */
export const heldBlockId = (key: string): string => `hydra-held-${createHash('sha256').update(key).digest('hex').slice(0, 40)}`

/** Whether `m` carries this held post's block: Slack's copy of it. */
const carriesBlock = (m: RawMessage, id: string): boolean => !!m.blocks?.some(b => b.block_id === id)

/** A held post's own Slack calls, which one app's connection gives (SlackAppLike.held). */
export type HeldCalls = {
  /** chat.scheduleMessage into the thread at `postAt` (s), with no metadata (Slack does not post a scheduled message that has it). Resolves to its scheduled_message_id. */
  schedule(channel: string, root: string, postAt: number, message: { text: string; blocks: HeldBlock[] }): Promise<string>
  /** chat.deleteScheduledMessage. */
  unschedule(channel: string, id: string): Promise<void>
  /** One page of the channel's scheduled messages this app made (chat.scheduledMessages.list). */
  listScheduled(channel: string, cursor?: string): Promise<{ items: Listed[]; next?: string }>
}

/** What a held post needs of one app: a keyed post's calls, and its own. */
export type HeldSlack = OnceSlack & HeldCalls

/** One app's held-post calls: a keyed post's (onceSlack: refused while the app is not connected) and its own. */
export function heldSlack(d: SlackCalls & { held(app: string): HeldCalls }, app: string): HeldSlack {
  return { ...onceSlack(d, app), ...d.held(app) }
}

/**
 * The held calls through Slack's clients, as the bot. Scheduling and deleting go through `poster`, which never retries: a retry after an unclear
 * answer could schedule twice. No metadata: Slack does not post a scheduled message that has it.
 */
export function boltHeldCalls(poster: Pick<WebClient, 'chat'>, client: Pick<WebClient, 'chat'>, bot: string): HeldCalls {
  const explained = (e: unknown): never => { throw explainSlackError(e) }
  return {
    schedule: async (channel, root, postAt, message) => {
      const r = await poster.chat.scheduleMessage({ channel, thread_ts: root, post_at: postAt, text: message.text, blocks: message.blocks }).catch(explained)
      if (!r.scheduled_message_id) throw new Error('Slack accepted the scheduled message but returned no scheduled_message_id')
      return r.scheduled_message_id
    },
    unschedule: async (channel, id) => { await poster.chat.deleteScheduledMessage({ channel, scheduled_message_id: id }).catch(explained) },
    listScheduled: async (channel, cursor) => {
      const r = await client.chat.scheduledMessages.list({ token: bot, channel, limit: 100, ...(cursor && { cursor }) }).catch(explained)
      const items = ((r.scheduled_messages ?? []) as { id?: string; post_at?: number | string; date_created?: number | string }[])
        .flatMap(m => m.id ? [{ id: m.id, post_at: Number(m.post_at), ...(m.date_created !== undefined && { date_created: Number(m.date_created) }) }] : [])
      return { items, ...(r.response_metadata?.next_cursor && { next: r.response_metadata.next_cursor }) }
    },
  }
}

const nothing = (why: string) => new Error(`nothing was scheduled: ${why}`)
const why = (err: unknown) => (err instanceof Error ? err.message : String(err)).split('\n')[0]!
const seconds = (ms: number) => Math.floor(ms / 1000)

/** Until when an unclear schedule may still land on Slack's side: the call ran up to POST_BACKSTOP_MS, and Slack may take NOT_CONFIRMED_HOLD_MS more to list it. */
const unclearUntil = (h: HeldPost) => h.askedAt + POST_BACKSTOP_MS + NOT_CONFIRMED_HOLD_MS

/**
 * What the other held posts in the channel already hold: their messages' ts and their scheduled ids, none of them this one's; and the times (s)
 * of those still waiting with no id, any of whose scheduled messages Slack's list could show at that time.
 */
type Others = { ts: ReadonlySet<string>; ids: ReadonlySet<string>; unclearAt: ReadonlySet<number> }
const othersOf = (all: readonly HeldPost[], h: HeldPost): Others => {
  const rest = all.filter(o => o.key !== h.key && o.channel === h.channel)
  return {
    ts: new Set(rest.flatMap(o => o.ts ? [o.ts] : [])),
    ids: new Set(rest.flatMap(o => o.scheduledId ? [o.scheduledId] : [])),
    unclearAt: new Set(rest.flatMap(o => !o.scheduledId && WAITING.has(o.state) ? [seconds(o.postAt)] : [])),
  }
}

/**
 * Whether `m` is this held post in its thread: this app's bot's, not another held post's, carrying its block (Slack's copy, or hydra's late
 * post), posted no earlier than COPY_EARLY_MS before its time. Both times are Slack's: its ts, and the post_at hydra sent it.
 */
export function heldCopy(slack: Pick<OnceSlack, 'mine'>, h: HeldPost, m: RawMessage, others: Others): boolean {
  return slack.mine(m) && m.ts !== h.root && !others.ts.has(m.ts ?? '') && carriesBlock(m, heldBlockId(h.key)) && Number(m.ts) * 1000 >= h.postAt - COPY_EARLY_MS
}

/**
 * Slack's own listing of this held post: by its id, or, before Slack gave one (`scheduling`), by its time and being made since it was asked,
 * and not another held post's. Slack's list names no thread, block or text, so where two such messages fit, or one fits and another held post
 * in the channel waits with no id for the same second (the message may be that one's), it cannot tell: it throws. None fits: not listed.
 */
export function listedAs(h: HeldPost, items: readonly Listed[], others: Others): Listed | undefined {
  if (h.scheduledId) return items.find(i => i.id === h.scheduledId)
  const fits = items.filter(i => i.post_at === seconds(h.postAt) && !others.ids.has(i.id) && (i.date_created === undefined || i.date_created * 1000 >= h.askedAt - CLOCKS_APART_MS))
  if (fits.length > 1) throw new Error(`${fits.length} of Slack's scheduled messages in the channel fit it, and Slack's list cannot tell them apart`)
  if (fits.length && others.unclearAt.has(seconds(h.postAt))) throw new Error('another held post in the channel, for the same time, waits on Slack\'s answer too, and Slack\'s list cannot tell whose this is')
  return fits[0]
}

async function listed(slack: HeldSlack, h: HeldPost, others: Others): Promise<Listed | undefined> {
  let cursor: string | undefined
  const items: Listed[] = []
  for (let i = 0; i < LIST_PAGES; i++) {
    const page = await slack.listScheduled(h.channel, cursor)
    items.push(...page.items)
    if (!page.next) return listedAs(h, items, others)
    cursor = page.next
  }
  throw new Error(`the channel has more scheduled messages than the ${LIST_PAGES} pages hydra reads`)
}

/** What the check does with a held post past its time, from what one read found. */
export type HeldDecision = { do: 'posted'; ts: string } | { do: 'wait' } | { do: 'cancel' } | { do: 'expire' } | { do: 'post' }

/** In order: found in the thread is posted; still listed by Slack waits; a cancelling one is cancelled; past --not-after expires; else hydra posts it once. */
export function decideHeld(h: HeldPost, seen: { found?: string; listed: boolean }, now: number): HeldDecision {
  if (seen.found) return { do: 'posted', ts: seen.found }
  if (seen.listed) return { do: 'wait' }
  if (h.state === 'cancelling') return { do: 'cancel' }
  if (h.notAfter !== undefined && now > h.notAfter) return { do: 'expire' }
  return { do: 'post' }
}

/** One queue per key: two calls with one key run one after the other, so the second sees what the first recorded. */
const queues = new Map<string, Promise<unknown>>()
function inTurn<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const run = (queues.get(key) ?? Promise.resolve()).then(fn, fn)
  const turn = run.catch(() => {})
  queues.set(key, turn)
  void turn.then(() => { if (queues.get(key) === turn) queues.delete(key) })
  return run
}

/** What a caller asks to hold. */
export type HeldRequest = Pick<HeldPost, 'key' | 'app' | 'channel' | 'root' | 'text' | 'postAt' | 'notAfter' | 'by' | 'owner'>

/** Waiting for its time, as Slack holds it or may: the states the check reads, and a cancel may still stop. */
const WAITING: ReadonlySet<HeldState> = new Set(['scheduling', 'scheduled', 'cancelling'])

/**
 * Holds one keyed post for its time: `already` with the record when the key is taken (nothing is asked of Slack), else Slack schedules it.
 * `terms` decides the request from every held post, inside the key's turn, so two calls with one key are judged one after the other; it throws
 * a refusal. Throws "nothing was scheduled" for a refusal (the key is free again), and NotConfirmed when Slack gave no clear answer: the key
 * stays taken, and the next call with it, or the check after its time, finds what Slack did.
 */
export function holdPost(store: HeldStore, slack: (app: string) => HeldSlack, key: string, terms: (all: readonly HeldPost[]) => HeldRequest, now: () => number = nowMs): Promise<{ held: HeldPost; already: boolean }> {
  try { checkKey(key) } catch (err) { throw nothing(why(err).replace(/^nothing was posted: /, '')) }
  return inTurn(key, async () => {
    const all = store.all()
    const r = terms(all)
    const was = store.get(key)
    // One key, one conversation: Slack's list and schedule answer for one app, so a retry elsewhere could neither find nor replace the first.
    if (was && (was.app !== r.app || was.channel !== r.channel || was.root !== r.root)) throw nothing(`the key ${key} is held for ${conversationId({ app: was.app, channel: was.channel, threadTs: was.root })}; use a new key for another conversation`)
    if (was && was.state !== 'scheduling') return { held: was, already: true }
    // Its time has passed: Slack posted it, or will not; the check after its time finds which, and asking again could post it twice.
    if (was && now() >= was.postAt) return { held: was, already: true }
    if (!was) {
      if (!r.text.trim()) throw nothing('the text is empty')
      const chars = Array.from(r.text).length
      if (chars > HELD_TEXT_MAX) throw nothing(`the text is ${chars} characters, over the ${HELD_TEXT_MAX} a held post takes (one Slack section block)`)
    }
    const s = slack(r.app)
    if (was) {
      // Slack was asked before with no clear answer: what it lists says whether it took it.
      let found: Listed | undefined
      try { found = await listed(s, was, othersOf(all, was)) } catch (err) { throw new NotConfirmed(`not confirmed: an earlier call with this key got no clear answer from Slack, and its scheduled messages cannot tell now (${why(err)}); retry in a minute`) }
      if (found) { const held = { ...was, state: 'scheduled' as const, scheduledId: found.id }; store.put(held); return { held, already: true } }
      if (now() < unclearUntil(was)) throw new NotConfirmed('not confirmed: an earlier call with this key got no clear answer from Slack, and Slack does not list it yet; retry in a minute')
    }
    // The thread is read first, as the check after its time reads it: its ts must be the root, and this app's bot must be able to read it.
    if (!was) await findInThread(s, r.channel, r.root, () => false).catch((err: unknown) => { throw nothing(why(err).replace(/^nothing was posted: /, '')) })
    const held: HeldPost = was ? { ...was, askedAt: now() } : { ...r, state: 'scheduling', askedAt: now() }
    store.put(held)
    let id: string
    try {
      // The record's text, exactly as first given: a retry with other text holds the first.
      const block: HeldBlock = { type: 'section', block_id: heldBlockId(held.key), text: { type: 'mrkdwn', text: held.text } }
      id = await deadline(s.schedule(held.channel, held.root, seconds(held.postAt), { text: held.text, blocks: [block] }), POST_BACKSTOP_MS)
    } catch (err) {
      if (!outcomeUnknown(why(err))) { store.drop(held.key); throw nothing(`Slack refused it (${why(err)})`) }
      throw new NotConfirmed(`not confirmed: Slack may have scheduled it (${why(err)}); a retry with the same key finds it once Slack lists it (wait a minute to be sure)`)
    }
    const done = { ...held, state: 'scheduled' as const, scheduledId: id }
    store.put(done)
    return { held: done, already: false }
  })
}

/**
 * Cancels a held post so it never posts: `cancelled`, kept KEEP_SETTLED_MS like any settled one. A settled one is not cancelled. Before Slack is
 * asked to delete it, it is marked `cancelling`, so hydra never posts it late, whatever Slack answers. Slack will not delete a message it has
 * posted or posts within a minute: then the check after its time records Slack's post, or cancels it. `may` says whether the caller may, judged
 * in the key's turn.
 */
export function cancelHeld(store: HeldStore, slack: (app: string) => HeldSlack, key: string, may: (h: HeldPost) => boolean, now: () => number = nowMs): Promise<{ cancelled: HeldPost }> {
  return inTurn(key, async () => {
    const h = store.get(key)
    if (!h || !may(h)) throw new Error(`nothing was cancelled: you hold no post with the key ${key}`)
    if (!WAITING.has(h.state)) throw new Error(`nothing was cancelled: the held post with key ${key} is ${h.state}${h.ts ? ` (${h.ts})` : ''}`)
    const cancelled = (): { cancelled: HeldPost } => { const c = { ...h, state: 'cancelled' as const, settledAt: now() }; store.put(c); return { cancelled: c } }
    const near = now() >= h.postAt - UNDELETABLE_MS
    const s = slack(h.app)
    let id = h.scheduledId
    if (!id) {
      let found: Listed | undefined
      try { found = await listed(s, h, othersOf(store.all(), h)) } catch (err) {
        // Marked first, so hydra never posts it late whatever the list says later; the check records Slack's post, or cancels it.
        store.put({ ...h, state: 'cancelling' })
        throw new NotConfirmed(`not confirmed: Slack's scheduled messages cannot tell now (${why(err)}) whether Slack holds this post; hydra will not post it, but if Slack holds it, Slack posts it at its time: retry the cancel in a minute`)
      }
      if (!found) {
        if (now() < unclearUntil(h)) { store.put({ ...h, state: 'cancelling' }); throw new NotConfirmed('not confirmed: Slack does not list this post yet, and may still be taking it; hydra will not post it, but if Slack took it, Slack posts it at its time: retry the cancel in a minute') }
        if (near) { store.put({ ...h, state: 'cancelling' }); throw new Error(`nothing was cancelled for sure: Slack does not list it, and may have posted it at its time; hydra will not post it, and the check after its time records what happened`) }
        return cancelled()
      }
      id = found.id
    }
    store.put({ ...h, state: 'cancelling', scheduledId: id })
    try { await deadline(s.unschedule(h.channel, id), POST_BACKSTOP_MS) } catch (err) {
      // Not Slack's to delete: far from its time, Slack does not hold it (it lost it, or an earlier delete took), so nothing will post.
      if (/invalid_scheduled_message_id/.test(why(err))) {
        if (!near) return cancelled()
        throw new Error(`nothing was cancelled for sure: Slack has posted it, or posts it within a minute, and will not delete it now; hydra will not post it, and the check after its time records what happened`)
      }
      if (!outcomeUnknown(why(err))) { store.put(h); throw new Error(`nothing was cancelled: Slack refused (${why(err)})`) }
      throw new NotConfirmed(`not confirmed: Slack may have deleted it (${why(err)}); hydra will not post it, but if Slack still holds it, Slack posts it at its time: retry the cancel`)
    }
    return cancelled()
  })
}

/** What the check tells, an alert to a held post's owner and a log line; and whether an app is still in hydra.toml. */
export type HeldEffects = { alert(text: string, owner: string, app: string): void; log(line: string): void; declared(app: string): boolean; connected(app: string): boolean }

/** Whether the store's refusal was alerted already: once, until it can be read again. */
let unreadableTold = false

/**
 * The check after their time, for one app's held posts that are CHECK_AFTER_MS past it: one read of each thread, then decideHeld's step.
 * A read that fails leaves the held post for the next pass, until its checks have failed to read for GIVE_UP_AFTER_MS: then it is settled,
 * with an alert. Run by each catch-up pass of the app.
 */
export async function checkHeld(store: HeldStore, slack: (app: string) => HeldSlack, app: string, fx: HeldEffects, now: () => number = nowMs): Promise<void> {
  let all: HeldPost[]
  try { all = store.all() } catch (err) {
    fx.log(`daemon: slack connector: the held-post check cannot run: ${why(err)}\n`)
    if (!unreadableTold) { unreadableTold = true; fx.alert(`Held posts are not being checked: ${why(err)}. Until then none is posted late, expired or recorded.`, 'main', app) }
    return
  }
  unreadableTold = false
  // A held post with no pass of its own to check it: any app's pass settles it, once past its time when its app is no longer in hydra.toml,
  // a day past it when its app has not connected since, and this daemon has run a day without it joining.
  unjoinedSince.delete(app)
  for (const a of new Set(all.map(h => h.app))) {
    if (!fx.declared(a) || fx.connected(a)) unjoinedSince.delete(a)
    else if (!unjoinedSince.has(a)) unjoinedSince.set(a, now())
  }
  const unjoined = (a: string) => { const since = unjoinedSince.get(a); return since !== undefined && now() - since >= GIVE_UP_AFTER_MS }
  const orphan = (h: HeldPost): string | undefined =>
    !fx.declared(h.app) ? (now() >= h.postAt + CHECK_AFTER_MS ? `its Slack app ${h.app} is no longer in hydra.toml, so hydra cannot check it` : undefined)
    : unjoined(h.app) && now() >= h.postAt + GIVE_UP_AFTER_MS ? `its Slack app ${h.app} has not been connected for a day past its time, so hydra could not check it` : undefined
  for (const o of all.filter(h => h.app !== app && WAITING.has(h.state) && orphan(h))) {
    await inTurn(o.key, async () => {
      const was = store.get(o.key)
      const reason = was && WAITING.has(was.state) ? orphan(was) : undefined
      if (!was || !reason) return
      const { unreadSince: _, ...rest } = was
      store.put({ ...rest, state: was.state === 'cancelling' ? 'cancelled' : 'failed', why: reason, settledAt: now() })
      if (was.state !== 'cancelling') fx.alert(`The held post with key ${was.key} was not checked: ${reason}. Slack may still have posted it; hydra did not post it late.`, was.owner, app)
    })
  }
  const due = all.filter(h => h.app === app && WAITING.has(h.state) && now() >= h.postAt + CHECK_AFTER_MS)
  for (const d of due) {
    await inTurn(d.key, async () => {
      const was = store.get(d.key)
      if (!was || !WAITING.has(was.state)) return
      const where = conversationId({ app: was.app, channel: was.channel, threadTs: was.root })
      const settle = (h: HeldPost, state: 'posted' | 'cancelled' | 'expired' | 'failed', more: Partial<HeldPost> = {}) => {
        const { unreadSince: _, ...rest } = h
        store.put({ ...rest, ...more, state, settledAt: now() })
      }
      const unread = (err: unknown) => {
        const since = was.unreadSince ?? now()
        if (now() - since < GIVE_UP_AFTER_MS) {
          if (was.unreadSince === undefined) store.put({ ...was, unreadSince: since })
          fx.log(`daemon: slack connector: the held post ${was.key} could not be checked (${why(err)}); the next pass tries again\n`)
          return
        }
        if (was.state === 'cancelling') { settle(was, 'cancelled', { why: `it could not be checked: ${why(err)}` }); return }
        settle(was, 'failed', { why: `it could not be checked: ${why(err)}` })
        fx.alert(`The held post with key ${was.key} for ${where} could not be checked for a day (${why(err)}), so it is not known whether Slack posted it, and hydra did not post it late.`, was.owner, was.app)
      }
      let s: HeldSlack
      try { s = slack(app) } catch (err) { unread(err); return }
      const others = othersOf(store.all(), was)
      // Slack's list first, then the thread: a message Slack posts between the two reads leaves the list before it is in the thread, so the
      // thread read still sees it. A list that cannot tell matters only when the thread has no copy.
      let found: string | undefined, onList = false, listErr: unknown
      try {
        try { onList = !!await listed(s, was, others) } catch (err) { listErr = err }
        found = (await findInThread(s, was.channel, was.root, m => heldCopy(s, was, m, others)))?.ts
        if (!found && listErr !== undefined) throw listErr
      } catch (err) { unread(err); return }
      const { unreadSince, ...h } = was
      if (unreadSince !== undefined) store.put(h)
      const step = decideHeld(h, { found, listed: onList }, now())
      if (step.do === 'wait') return
      if (step.do === 'posted') { settle(h, 'posted', { ts: step.ts }); return }
      if (step.do === 'cancel') { settle(h, 'cancelled'); fx.log(`daemon: slack connector: the cancelled held post ${h.key} did not post\n`); return }
      if (step.do === 'expire') {
        settle(h, 'expired', { why: 'Slack did not post it, and its --not-after had passed' })
        fx.alert(`The held post with key ${h.key} for ${where} was not posted: Slack did not post it at ${new Date(h.postAt).toISOString()}, and its --not-after (${new Date(h.notAfter!).toISOString()}) has passed, so hydra did not post it late.`, h.owner, h.app)
        return
      }
      try {
        // Keyed by its block id, not the held key: a plain keyed post with the same key in the thread is not this one.
        const p = await postOnce(s, { channel: h.channel, root: h.root, key: heldBlockId(h.key), text: h.text, files: [], section: { blockId: heldBlockId(h.key) }, copy: m => heldCopy(s, h, m, others) })
        const lateMin = Math.max(0, Math.round((now() - h.postAt) / 60_000))
        settle(h, 'posted', { ts: p.ts, lateMin })
        fx.log(`daemon: slack connector: the held post ${h.key} was not posted by Slack; hydra posted it ${lateMin} min late: ${p.permalink}\n`)
      } catch (err) {
        if (err instanceof NotConfirmed) { fx.log(`daemon: slack connector: the late post of ${h.key} is not confirmed; the next pass finds it by its key or posts once\n`); return }
        settle(h, 'failed', { why: why(err) })
        fx.alert(`The held post with key ${h.key} for ${where} was not posted: Slack did not post it at its time, and hydra's late post was refused (${why(err)}).`, h.owner, h.app)
      }
    })
  }
}
