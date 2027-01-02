import { route } from '../../routing/route.js'
import { DEFAULT_SLACK_APP, placeOf } from '../../config/types.js'
import { cmpTs, dayBefore, openedByBind, shortOf, skewedTs } from './entries.js'
import { type CatchUpConversations } from './watch.js'
import { routedChannels, hearsDms, addressOf, AS_OPERATOR, NOT_A_MEMBER, OPERATOR_TOKEN_REFUSED, tagRe } from './places.js'
import { TOP_LEVEL } from '../../shared/slack-conversation.js'
import { postedByApp, type SlackAuthorship } from '../../shared/slack-author.js'
import { platformTranscriptText } from '../../infra/transcription.js'
import { type SlackFile, type SlackMessageEvent, type ConversationConfig, type ConversationEntry } from './conversation-types.js'

/**
 * The catch-up pass: replays into the watcher what Slack did not push while the listener
 * was down, because Socket Mode never replays. It needs only two read calls, injected as
 * `SlackApi`, so it is tested without Slack.
 *
 * What it replays, in order of importance:
 *  - the channel since its cursor, for tags that started no watch yet (the case no thread
 *    state can recover);
 *  - threads with messages still owed (a delivery failed, or a crash hit the coalescing window);
 *  - threads the channel scan shows have replies, watched or not;
 *  - on a deep pass, every watched thread since its own cursor;
 *  - DM conversations: those already known, and (with im:read) ones opened while disconnected.
 *
 * Everything goes through `watcher.handle`, which passes over what it has handled before, so replaying overlap is safe.
 * Only a finished read moves a cursor. A thread's moves as its pages are read, a channel's once its history and the
 * threads that turned up have been, each on its own: a pass cut short keeps what it did read, and the next goes on from
 * there. A cursor moves to the newest message the read brought back or, if later, the newest one heard before it was asked
 * for, less `READ_LAG_S`: history may run a little behind the live feed, and a message posted just before one heard may not show
 * in it yet. Both are Slack's own times, so our clock does not matter. Only a conversation no rule names with nothing new in it
 * goes by our clock, `BIND_SKEW_S` early.
 */

export type RawEdited = { user?: string; ts?: string }

export type RawMessage = SlackAuthorship & {
  ts?: string
  thread_ts?: string
  user?: string
  text?: string
  reply_count?: number
  edited?: RawEdited
  /** On a live `message_changed` event: the updated inner message and the previous version. */
  message?: RawMessage
  previous_message?: RawMessage
  files?: { id?: string; name?: string; size?: number; mimetype?: string; url_private_download?: string; transcription?: { status?: string; preview?: { content?: string; has_more?: boolean } } }[]
  /** An app's message metadata (read with include_all_metadata): a keyed post's `hydra_idem` (post-once.ts). */
  metadata?: { event_type?: string; event_payload?: Record<string, unknown> }
  /** The message's blocks: a held post's carries its key in a `block_id` (held.ts). */
  blocks?: { block_id?: string }[]
}

/** `via`: read with the operator's user token, because the bot is not in the channel. */
export type Page = { messages: RawMessage[]; next?: string; via?: 'user' }

export type SlackApi = {
  history(a: { channel: string; oldest: string; latest?: string; inclusive?: boolean; limit?: number; cursor?: string }): Promise<Page>
  /**
   * `inclusive`: the message at `oldest` itself is wanted too (an owed message starts a thread read exactly there).
   * A page read as the operator (`via: 'user'`) cost two calls: the bot's refusal, then the operator's read. `botOnly`: never as the operator.
   */
  replies(a: { channel: string; ts: string; oldest: string; inclusive: boolean; cursor?: string; limit?: number; botOnly?: boolean }): Promise<Page>
  /** The bot's DM conversations and who is on the other end (users.conversations, types=im). Optional: without it, only DMs already seen are scanned. */
  dms?(): Promise<{ channel: string; user?: string }[]>
  /** Every DM the operator is in and who is on the other end (users.conversations, types=im, with the operator's user token; scope im:read). Present only with a user token: it is how a DM with a person gets its place. */
  otherParties?(): Promise<{ channel: string; user?: string }[]>
}

/**
 * `accepted`: messages the watcher took that it had not already handled, i.e. what the live stream did not deliver.
 * `acceptedTs`: their timestamps, so a caller can tell the ones posted inside a window from older ones a read brought back.
 */
export type CatchUpResult = { complete: boolean; calls: number; handled: number; accepted: number; acceptedTs: string[]; reason?: string }

export type CatchUpOpts = {
  /** Also reread every watched thread, not just those with owed or newly active messages. */
  deep: boolean
  now: () => number
  /** API calls allowed in one pass (Slack's history and replies limits can be as low as 1 per minute). */
  maxCalls?: number
  /** Pages read for one channel scan or one thread. */
  maxPages?: number
  log: (line: string) => void
}

/** A Slack API message (or live `message_changed` event) as the watcher's event; null when it has no usable timestamp. */
export function toEvent(channel: string, m: RawMessage): SlackMessageEvent | null {
  if (m.subtype === 'message_changed') {
    const inner = m.message
    if (!inner?.ts) return m.ts ? { channel, ts: m.ts, subtype: 'message_changed' } : null
    const edited = inner.edited?.user && inner.edited?.ts ? { user: inner.edited.user, ts: inner.edited.ts } : undefined
    const previousText = m.previous_message ? (m.previous_message.text ?? '') : undefined
    return {
      channel, ts: inner.ts,
      ...(inner.thread_ts && { threadTs: inner.thread_ts }),
      ...(inner.user && { user: inner.user }),
      ...(inner.bot_id && { botId: inner.bot_id }),
      ...(postedByApp(inner) && { byApp: true as const }),
      subtype: 'message_changed',
      ...(inner.subtype && { innerSubtype: inner.subtype }),
      ...(inner.text !== undefined && { text: inner.text }),
      ...(edited && { edited }),
      ...(previousText !== undefined && { previousText }),
    }
  }
  if (!m.ts) return null
  return {
    channel, ts: m.ts,
    ...(m.thread_ts && { threadTs: m.thread_ts }),
    ...(m.user && { user: m.user }),
    ...(m.bot_id && { botId: m.bot_id }),
    ...(postedByApp(m) && { byApp: true as const }),
    ...(m.subtype && { subtype: m.subtype }),
    ...(m.text !== undefined && { text: m.text }),
    ...(files(m).length && { files: files(m) }),
  }
}

// Every attachment is carried, even one Slack gives no download link for (external, hidden, deleted): it is listed with why.
const files = (m: RawMessage): SlackFile[] => (m.files ?? []).flatMap(f => {
  if (!f.id && !f.name) return []
  const transcript = platformTranscriptText(f.transcription)
  return [{ id: f.id || f.name!, name: f.name || f.id!, ...(f.url_private_download && { url: f.url_private_download }), ...(typeof f.size === 'number' && { size: f.size }), ...(f.mimetype && { mimetype: f.mimetype }), ...(transcript && { transcript }) }]
})

/** The ts just before this one: `history`'s `oldest` is exclusive, and an owed DM message is wanted itself. */
function justBefore(ts: string): string {
  const [sec, frac = '0'] = ts.split('.')
  const v = BigInt(sec) * 1_000_000n + BigInt(frac.padEnd(6, '0').slice(0, 6)) - 1n
  return `${v / 1_000_000n}.${(v % 1_000_000n).toString().padStart(6, '0')}`
}

let dmListFailLoggedAt = -Infinity
/** For tests: forget when the DM-listing failure was last logged. */
export function _resetCatchUpLogs(): void { dmListFailLoggedAt = -Infinity; unreadableLogged.clear() }
/** Channels said once per daemon to be unreadable, so a channel that never becomes readable is not logged every pass. */
const unreadableLogged = new Set<string>()
/** Slack's answers that are about the pass, not one channel: a rate limit, a refused or missing token, a missing scope, the network. */
const PASS_WIDE = new RegExp(`rate_?limited|missing_scope|invalid_auth|not_authed|token_|account_inactive|ratelimited|fetch failed|network|timeout|ECONN|ENOTFOUND|${OPERATOR_TOKEN_REFUSED}`, "i")

/** Slack's answers for a thread that doesn't exist. Anything else (a rate limit, auth) still fails the pass. */
const GONE_THREAD = /thread_not_found|message_not_found|not_in_channel|channel_not_found|is_archived/

export const MIN_CALLS = 60
/** On top of one call per wanted thread, what DM scans leave for threads the channel scans turn up. */
const THREAD_SLACK = 10
/** What the threads leave, however many, for channels no rule names. */
const UNNAMED_SHARE = 10
export const MAX_CALLS_CAP = 400

class OutOfBudget extends Error {}

/** When each watched thread was last read, as a count of reads: what puts the ones a short pass left first in the next. */
const lastRead = new WeakMap<ConversationEntry, number>()
let reads = 0
/**
 * How far each thread a channel turned up was read, by channel and thread: one no one watches has no cursor of its own, and its channel's may stay before it for long
 * (a channel quiet but for that thread), so each read goes on from the last, one cut short included. Kept until its channel's cursor is past it;
 * after a restart it is read from the channel's cursor once more.
 */
const unwatchedRead = new WeakMap<CatchUpConversations, Map<string, string>>()

export async function catchUp(watcher: CatchUpConversations, api: SlackApi, cfg: ConversationConfig, opts: CatchUpOpts): Promise<CatchUpResult> {
  // One call per watched thread on a deep pass, plus the channel scan: the budget grows with the table so a big one can still finish.
  let maxCalls = opts.maxCalls ?? Math.min(MAX_CALLS_CAP, Math.max(MIN_CALLS, 2 * watcher.list().length + watcher.dmChannels().length + 20))
  const maxPages = opts.maxPages ?? 5
  let calls = 0
  let handled = 0
  const acceptedTs: string[] = []
  const spend = () => { if (++calls > maxCalls) throw new OutOfBudget('call budget spent') }

  const newDm = new Map<string, string>()
  const feed = (channel: string, msgs: RawMessage[]) => {
    for (const m of [...msgs].sort((a, b) => cmpTs(a.ts ?? '0.0', b.ts ?? '0.0'))) {
      const ev = toEvent(channel, m)
      if (!ev) { opts.log(`daemon: slack connector: catch-up: dropped a message in ${channel} from ${m.user ?? m.bot_id ?? 'unknown'}: it has no timestamp\n`); continue }
      // Heard before and still owed: this is its retry, not one the live stream missed.
      const known = watcher.wasHeard(channel, ev.ts)
      const outcome = watcher.handle({ ...ev, reread: true })
      if (!known && outcome !== 'ignored' && outcome !== 'refused') acceptedTs.push(ev.ts)
      handled++
    }
  }

  // Threads to reread, with where each starts. A later request for the same thread keeps the earliest start, and none starts past
  // the thread's own cursor: reading from later would move that cursor over what was never read.
  type Wanted = { channel: string; threadTs: string; from: string; inclusive: boolean; done: boolean }
  const threads = new Map<string, Wanted>()
  const watched = (channel: string, threadTs: string) => watcher.list().find(e => e.channel === channel && e.threadTs === threadTs)
  const want = (channel: string, threadTs: string, from: string, inclusive = false): Wanted => {
    const own = watched(channel, threadTs)?.cursor
    if (own && cmpTs(own, from) < 0) { from = own; inclusive = false }
    const key = `${channel}:${threadTs}`
    const cur = threads.get(key)
    if (!cur) { const t = { channel, threadTs, from, inclusive, done: false }; threads.set(key, t); return t }
    if (cmpTs(from, cur.from) < 0) { cur.from = from; cur.inclusive = inclusive } else if (cmpTs(from, cur.from) === 0) cur.inclusive ||= inclusive
    return cur
  }
  // What is read in turns, one thread from each at a time, so none of them holds up another when the budget runs short: what is owed, what is watched,
  // and, for each channel, the threads its history turned up, the oldest first.
  const owed: Wanted[] = []
  const deep: Wanted[] = []
  const found = new Map<string, Wanted[]>()
  const readBefore = unwatchedRead.get(watcher) ?? new Map<string, string>()
  unwatchedRead.set(watcher, readBefore)
  /** Where each channel's history has been read up to in this pass. */
  const readTo = new Map<string, string>()

  const dms = hearsDms(cfg)
  // Past the channels hydra.toml names: those where this app was tagged (bounded), read with what the budget leaves, like DMs.
  const tagged = new Set(watcher.taggedChannels())
  const scanned = [...routedChannels(cfg), ...tagged, ...(dms ? watcher.dmChannels() : [])]
  const skipped = new Set<string>()
  const unreadable = new Set<string>()
  let unfinished: string | undefined
  try {
    // 0. DM conversations this daemon has not seen yet (one opened while it was down), with someone whose DMs are heard.
    if (dms && api.dms) {
      spend()
      const known = new Set(scanned)
      // Without im:read this fails; the DMs already seen are still scanned, so it costs a log line, not the pass.
      const listed = await api.dms().catch(err => {
        // Once an hour, not every pass: the cause (a missing im:read) does not change between passes.
        if (opts.now() - dmListFailLoggedAt >= 60 * 60_000) {
          dmListFailLoggedAt = opts.now()
          opts.log(`daemon: slack connector: catch-up: listing DM conversations failed, scanning only those already seen: ${err instanceof Error ? err.message : err}\n`)
        }
        return []
      })
      for (const d of listed) {
        if (known.has(d.channel) || route(cfg.hydra, { from: addressOf(d.user), at: [placeOf('slack', 'app-dm', cfg.app ?? DEFAULT_SLACK_APP)], addressed: true, app: cfg.app ?? DEFAULT_SLACK_APP }).fate !== 'deliver') continue
        // A new conversation has no cursor: read it back a day, the furthest an owed message is chased.
        scanned.push(d.channel)
        known.add(d.channel)
        newDm.set(d.channel, dayBefore(opts.now()))
      }
      // Each new conversation costs a read: the budget grows with them, as it does with the watch table.
      if (opts.maxCalls === undefined) maxCalls = Math.min(MAX_CALLS_CAP, maxCalls + newDm.size)
    }

    // 1. Owed messages first: they are known to be missing.
    // Owed messages follow their conversation's binding, so they are fetched wherever they are.
    // A DM conversation is one watch with no thread of its own to read: its owed messages are refetched by its history scan.
    const dmFrom = new Map<string, string>()
    for (const h of watcher.owedHints()) {
      if (h.threadTs === TOP_LEVEL) { dmFrom.set(h.channel, justBefore(h.fromTs)); continue }
      owed.push(want(h.channel, h.threadTs, h.fromTs, true))
    }

    // 2. A deep pass rereads every watched thread, each from its own cursor, the least recently read first (then the most recently active): a pass that runs short leaves
    // the others for the next, which starts with them. Listed before the scans so the calls they need are known, and kept back from the DM scans below.
    if (opts.deep) {
      for (const e of [...watcher.list()].filter(e => e.threadTs !== TOP_LEVEL).sort((a, b) => (lastRead.get(a) ?? 0) - (lastRead.get(b) ?? 0) || b.lastEventAt - a.lastEventAt)) deep.push(want(e.channel, e.threadTs, e.cursor))
    }

    // 3. The channel since its cursor. No cursor yet means the first run: start from now, no backfill.
    // DM conversations are not listed in the config: the ones the watcher knows of are scanned like channels. A first DM sent while disconnected cannot be found.
    // Channels first. DM conversations take what the budget has left, least recently read first: a pass that runs
    // short skips the rest (their cursors stay put, so nothing is lost) instead of failing, and the next pass starts with them.
    const routed = new Set(routedChannels(cfg))
    const order = [...scanned].sort((a, b) => {
      if (routed.has(a) !== routed.has(b)) return routed.has(a) ? -1 : 1
      const ca = watcher.channelCursor(a) ?? newDm.get(a) ?? '0.0'
      const cb = watcher.channelCursor(b) ?? newDm.get(b) ?? '0.0'
      return cmpTs(ca, cb)
    })
    for (const channel of order) {
      // Each wanted thread needs a call; a few more cover threads the channel scans turn up.
      // Channels no rule names (DMs, tagged ones) wait behind the named ones: a short budget skips them, so it starves only them.
      // A few calls are never kept back, so many threads cannot shut them out for good.
      if (!routed.has(channel) && calls >= maxCalls - Math.min(threads.size + THREAD_SLACK, maxCalls - UNNAMED_SHARE)) { skipped.add(channel); continue }
      const began = skewedTs(opts.now())
      const heard = watcher.newestHeard(channel)
      // A DM bound before anything was heard in it is read from the bind.
      const held = watcher.channelCursor(channel) ?? newDm.get(channel) ?? watched(channel, TOP_LEVEL)?.openedTs
      const owedFrom = dmFrom.get(channel)
      const cursor = held && owedFrom ? (cmpTs(owedFrom, held) < 0 ? owedFrom : held) : held ?? owedFrom
      // Started at once: a message heard while the pass goes on would start it later, past one lost meanwhile.
      if (!cursor) { watcher.startChannel(channel, began); continue }
      const readTs: string[] = []
      const turnedUp: Wanted[] = []
      let news = false
      let page: string | undefined
      for (let i = 0; i < maxPages; i++) {
        spend()
        // A refusal that names no channel is given one: the operator must know which to invite the bot to.
        const res = await api.history({ channel, oldest: cursor, ...(page && { cursor: page }) }).catch((err: unknown) => {
          const why = err instanceof Error ? err.message : String(err)
          // A channel read only because a tag was heard there: one that cannot be read (the bot is not in it, it is archived,
          // access is denied) costs a log line, not the pass, which would leave the rest unread for a channel no rule asked for.
          // What is pass-wide (a rate limit, a refused token, a missing scope, the network) still fails it.
          if (tagged.has(channel) && !PASS_WIDE.test(why)) return null
          throw /not_in_channel|channel_not_found/.test(why) ? new Error(`${why} (reading ${channel})`) : err
        })
        if (!res) {
          unreadable.add(channel)
          watcher.channelUnreadable(channel)
          if (!unreadableLogged.has(channel)) {
            unreadableLogged.add(channel)
            opts.log(`daemon: slack connector: catch-up: ${channel} can't be read, so a tag of this app missed there is not replayed (invite the bot to ${channel}); its cursor stays put\n`)
          }
          break
        }
        for (const m of res.messages) if (m.ts) { readTs.push(m.ts); news ||= !watcher.wasHeard(channel, m.ts) }
        feed(channel, res.messages)
        for (const m of res.messages) {
          // A thread that began during the gap and has replies may hold a tag, watched or not. One opened by a bind is read from its bind alone.
          if (!m.ts || !(m.reply_count ?? 0)) continue
          const e = watched(channel, m.ts)
          turnedUp.push(want(channel, m.ts, e && openedByBind(e) ? e.cursor : readBefore.get(`${channel}:${m.ts}`) ?? cursor))
        }
        page = res.next
        if (!page) break
        if (i === maxPages - 1) {
          // Too much since the cursor to read in one pass. Failing the pass would hold this channel and every other
          // one forever while the gap grows, so the cursor moves past it and what was not read
          // is surfaced as a drop. (Slack returns history newest first, so the unread part is the oldest.)
          const seen = [...new Set(readTs)].sort(cmpTs)
          watcher.catchUpGap(channel, cursor, seen[0], seen.length)
          break
        }
      }
      if (unreadable.has(channel)) continue
      // Each thread turned up costs a read: the budget grows with them, as it does with the watch table.
      if (opts.maxCalls === undefined) maxCalls = Math.min(MAX_CALLS_CAP, maxCalls + turnedUp.length)
      found.set(channel, turnedUp.sort((a, b) => cmpTs(a.threadTs, b.threadTs)))
      // A DM with nothing new goes on from now, or a new one would be read back a day on every pass, and a quiet known one would stay first in line and starve the rest.
      const newest = [...readTs, ...(heard ? [heard] : [])].sort(cmpTs).pop()
      if (!routed.has(channel) && !news) readTo.set(channel, began)
      else if (newest) readTo.set(channel, shortOf(newest))
    }

    if (skipped.size) opts.log(`daemon: slack connector: catch-up: ${skipped.size} conversation(s) no rule names left for the next pass (call budget); their cursors stay put until one reads them\n`)

    // 4. Read the threads (owed, deep, and those the scans found), in turns.
    const turns = [owed, deep, ...found.values()]
    for (let n = 0; turns.some(q => n < q.length); n++) for (const t of turns.flatMap(q => q.slice(n, n + 1))) {
      if (t.done) continue
      const heard = watcher.newestHeard(t.channel)
      const key = `${t.channel}:${t.threadTs}`
      const since = readBefore.get(key) ?? watcher.channelCursor(t.channel)
      const entry = watched(t.channel, t.threadTs)
      const before = entry?.cursor
      if (entry) lastRead.set(entry, ++reads)
      let page: string | undefined
      for (let i = 0; ; i++) {
        spend()
        let res: Page
        try {
          res = await api.replies({ channel: t.channel, ts: t.threadTs, oldest: t.from, inclusive: t.inclusive, ...(page && { cursor: page }) })
        } catch (err) {
          const why = err instanceof Error ? err.message : String(err)
          // The operator's token, not the thread, is at fault: the thread is kept for when it is replaced.
          if (why.startsWith(OPERATOR_TOKEN_REFUSED)) {
            opts.log(`daemon: slack connector: catch-up: thread ${t.channel}:${t.threadTs} skipped (${why})\n`)
            watcher.operatorTokenRefused(why)
            t.done = true
            break
          }
          // One thread Slack says isn't there (a made-up or deleted ts) must not cost every other thread its pass.
          if (!GONE_THREAD.test(why)) throw err
          opts.log(`daemon: slack connector: catch-up: thread ${t.channel}:${t.threadTs} can't be read (${why}); skipped\n`)
          watcher.threadGone(t.channel, t.threadTs, why)
          t.done = true
          break
        }
        if (res.via === 'user') spend()
        if (i === 0) watcher.setVia(t.channel, t.threadTs, res.via ?? 'bot')
        // A reply's ts never moves the channel cursor: only history does. A top-level message posted after the
        // history read, and missed live, would otherwise be passed over for good.
        // Slack returns a thread's root with every read, whatever `oldest` is. A root older than where this read starts
        // (a thread bound after it was posted, or one already handled) is not new, so it is not handed to routing, unless it tags
        // the bot: a request the live stream missed is still owed an answer.
        const tag = tagRe(cfg.botUserId)
        feed(t.channel, res.messages.filter(m => !m.ts || cmpTs(m.ts, t.from) >= 0 || (m.ts === t.threadTs && !!m.text && tag.test(m.text))))
        // Slack returns a thread oldest first, so each page leaves nothing unread before its last message.
        const newest = res.messages.flatMap(m => m.ts && cmpTs(m.ts, t.from) > 0 ? [m.ts] : []).sort(cmpTs).pop()
        page = res.next
        for (const to of page ? [newest] : [newest && shortOf(newest), heard && shortOf(heard)]) {
          if (!to) continue
          watcher.threadRead(t.channel, t.threadTs, to)
          // Not by a read that began later than that, at a watched thread's own cursor: what lies between is unread.
          if (since && cmpTs(t.from, since) <= 0 && cmpTs(to, readBefore.get(key) ?? since) > 0) readBefore.set(key, to)
        }
        if (!page) { t.done = true; break }
        // A watched thread goes on in the next pass from its own cursor, once this read has moved it, and its channel need not wait for it.
        // One that is not watched has none to go on from, so it is read to its end.
        const now = watched(t.channel, t.threadTs)?.cursor
        if (i >= maxPages - 1 && before && now && cmpTs(now, before) > 0) { t.done = true; unfinished ??= `thread ${t.channel}:${t.threadTs} has more than ${maxPages} pages`; break }
      }
    }
  } catch (err) {
    unfinished = err instanceof Error ? err.message : String(err)
  }

  // A channel is read up to the oldest thread it turned up that was not: the next pass starts there.
  for (const [channel, ts] of readTo) {
    const waits = found.get(channel)?.find(t => !t.done)
    const before = waits && justBefore(waits.threadTs)
    watcher.channelRead(channel, before && cmpTs(before, ts) < 0 ? before : ts)
  }
  for (const key of readBefore.keys()) {
    const [channel, root] = key.split(':'), cursor = watcher.channelCursor(channel)
    if (!cursor || cmpTs(root, cursor) <= 0) readBefore.delete(key)
  }
  watcher.passDone()
  if (unfinished !== undefined) {
    opts.log(`daemon: slack connector: catch-up incomplete after ${calls} call(s): ${unfinished}\n`)
    return { complete: false, calls: Math.min(calls, maxCalls), handled, accepted: acceptedTs.length, acceptedTs, reason: unfinished }
  }
  return { complete: true, calls, handled, accepted: acceptedTs.length, acceptedTs }
}

/** Per-read deadline for owed-edit retries so a stalled or rate-limited Slack read never hangs edit retries. */
export const EDIT_RETRY_TIMEOUT_MS = 10_000
/** Maximum Slack read calls per owed-edit retry run. */
export const EDIT_RETRY_MAX_CALLS = 20

const activeEditRetries = new WeakSet<object>()

function withDeadline<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms)
    ;(timer as { unref?: () => void }).unref?.()
  })
  // Swallow a late rejection if `p` settles after the deadline has already fired.
  p.catch(() => {})
  return Promise.race([p, timeout]).finally(() => { if (timer) clearTimeout(timer) })
}

/**
 * Retry failed or interrupted live edits outside the catch-up pass by reading ONLY that single message `ts`
 * (never moves cursors, never replays other messages, never enters the fresh path). At most one retry run
 * executes per watcher at a time, and each Slack read is bounded by `timeoutMs` so a stalled or rate-limited
 * read stops only edit retries and never delays catch-up or ordinary messages.
 */
export async function retryOwedEdits(
  watcher: CatchUpConversations,
  api: SlackApi,
  opts: { log: (line: string) => void; maxCalls?: number; timeoutMs?: number },
): Promise<number> {
  if (activeEditRetries.has(watcher)) return 0
  activeEditRetries.add(watcher)
  const limit = opts.maxCalls ?? EDIT_RETRY_MAX_CALLS
  const timeoutMs = opts.timeoutMs ?? EDIT_RETRY_TIMEOUT_MS
  let calls = 0
  try {
    for (const h of watcher.owedEditHints()) {
      if (calls >= limit) break
      calls++
      let res: Page
      try {
        const read = h.threadTs === TOP_LEVEL
          ? api.history({ channel: h.channel, oldest: justBefore(h.ts), latest: h.ts, inclusive: true, limit: 2 })
          : api.replies({ channel: h.channel, ts: h.threadTs, oldest: h.ts, inclusive: true, limit: 2 })
        res = await withDeadline(read, timeoutMs)
      } catch (err) {
        const why = err instanceof Error ? err.message : String(err)
        if (why.startsWith(OPERATOR_TOKEN_REFUSED)) { watcher.operatorTokenRefused(why); break }
        if (GONE_THREAD.test(why)) { watcher.dropOwedEdit(h.channel, h.threadTs, h.ts, h.editedTs, why); continue }
        opts.log(`daemon: slack connector: owed edit retry stopped (${why}); remaining edits wait for the next pass\n`)
        break
      }
      if (res.via === 'user') calls++
      const m = res.messages.find(x => x.ts === h.ts)
      if (!m || m.subtype === 'tombstone' || m.subtype === 'message_deleted' || !m.edited?.user || !m.edited?.ts) {
        watcher.dropOwedEdit(h.channel, h.threadTs, h.ts, h.editedTs, 'the edited message is gone or no longer has an edit')
        continue
      }
      const ev = toEvent(h.channel, m)
      if (ev) watcher.retryOwedEdit(h.channel, h.threadTs, { ...ev, edited: { user: m.edited.user, ts: m.edited.ts } })
    }
    return calls
  } finally {
    activeEditRetries.delete(watcher)
  }
}

/** The operator can't read the thread either: settled, as gone. */
const OPERATOR_CANT = /not_in_channel|channel_not_found|thread_not_found|message_not_found/
/** The operator's token itself is refused: no thread is at fault, and none is let go for it. */
const OPERATOR_TOKEN_BAD = /missing_scope|invalid_auth|not_authed|token_revoked|token_expired|account_inactive/

/**
 * A thread is read by the bot; where the bot is not a member and an operator token is set, as the operator: reading only,
 * never posting. The bot is always asked first, so an invite moves the thread back. When the operator can't read it
 * either, the bot's "not a member" is kept in the error, so catch-up lets go of that one thread. A refused operator
 * token is said as such, so catch-up skips the thread and keeps it; a passing failure is thrown as itself.
 */
export async function readReplies(read: (token: string) => Promise<Page>, tokens: { bot: string; user?: string }): Promise<Page> {
  try { return await read(tokens.bot) } catch (e) {
    const botErr = e instanceof Error ? e : new Error(String(e))
    if (!tokens.user || !NOT_A_MEMBER.test(botErr.message)) throw botErr
    try { return { ...await read(tokens.user), via: 'user' } } catch (e2) {
      const why = e2 instanceof Error ? e2.message : String(e2)
      if (OPERATOR_TOKEN_BAD.test(why)) throw new Error(`${OPERATOR_TOKEN_REFUSED} (${why})`)
      if (!OPERATOR_CANT.test(why)) throw e2 instanceof Error ? e2 : new Error(why)
      throw new Error(`${botErr.message}${AS_OPERATOR}${why}`)
    }
  }
}
