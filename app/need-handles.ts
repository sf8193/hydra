// What waits on the operator, as things the operator can name and answer. Each On you item has a stable handle (`Y3`, infra/need-state.ts);
// `Y3 <words>` from the operator, where no session owns the conversation (their main thread or a home channel), reaches that item's session as the
// operator's words. Each item has one post in its session's thread that says it whole, edited in place while it stands and struck through and ticked
// once it leaves On you. A choice between options is a decision card instead (app/decisions.ts): the item links the card and no post is made.
// The app decides what to post and when; the gateway draws the post (HomeDrawing.needs).
import { needByHandle, needRecord, needsUnreadable, closeNeed, handleText, markPostless, openNeeds, pruneClosed, recordPost } from '../infra/need-state.js'
import type { NeedPost, NeedRecord } from '../infra/need-state.js'
import { gateway } from '../infra/config.js'
import { registry, threadRegistry } from '../sessions/registry.js'
import { channelAllowed } from '../sessions/access.js'
import { safeSend } from '../infra/util.js'
import type { NeedId, BoardNeed, BoardOnYou } from '../shared/home-board.js'
import type { InboundMessage } from '../gateways/gateway.js'

/** Gives each need drawn its handle and, when its post exists, the link to it. A need the ledger cannot name (its file is unreadable) is drawn without. */
export function stampNeeds(o: BoardOnYou, ids: ReadonlyMap<BoardNeed, NeedId>, now: number = Date.now()): BoardOnYou {
  return { ...o, needs: o.needs.map(n => {
    const a = ids.get(n)
    const rec = a && needRecord(a.id, a.sessionId, now, n.text)
    if (!rec) return n
    return { ...n, handle: handleText(rec.handle), ...(rec.post?.url && !n.decision ? { post: rec.post.url } : {}) }
  }) }
}

/** One need on the board now: what it is, whose it is, and the need as drawn (with its handle). */
export type NeedNow = NeedId & { need: BoardNeed }

/** How many syncs in a row a need must be off On you before its post closes, and on it before its post opens: a status that flickers neither strikes a post and makes another nor posts for a moment. */
export const SIGHTINGS_TO_POST = 2
export const CLOSE_AFTER_MISSES = 2
/** How many closing passes may fail with the post's state unknown before the record closes anyway (the post is left as it was). */
export const CLOSE_TRIES = 3
const misses = new Map<string, number>()
const sightings = new Map<string, number>()
const closeTries = new Map<string, number>()

/** What became of an edit: made, or why not. `gone`: the post was deleted; `stuck`: it is there and cannot be edited (Discord refuses an edit in an archived thread, error 50083: a session that ended has its thread archived: an open need's post is made again once, a closing need's stays as it was); `unsure`: the platform would not say. */
type Edited = 'ok' | 'gone' | 'stuck' | 'unsure'
async function editPost(post: NeedPost, text: string): Promise<Edited> {
  if (await gateway.edit(post.channel, post.messageId, text).then(() => true, () => false)) return 'ok'
  try { return (await gateway.fetchMessageById(post.channel, post.messageId)) ? 'stuck' : 'gone' } catch { return 'unsure' }
}

async function postNew(id: string, thread: string, text: string, need: BoardNeed, reposted?: true): Promise<boolean> {
  const [sent] = await safeSend(thread, text, { oneMessage: true })   // one message: a post that were chunked could not be edited whole
  if (!sent) return false
  const url = gateway.getMessageUrl(thread, sent)
  recordPost(id, { channel: thread, messageId: sent, ...(url ? { url } : {}), text }, need as unknown as Record<string, unknown>, reposted)
  return true
}

async function keepPost(id: string, rec: NeedRecord, thread: string, text: string, need: BoardNeed): Promise<void> {
  if (!rec.post) return
  const done = await editPost(rec.post, text)
  if (done === 'ok') recordPost(id, { ...rec.post, text }, need as unknown as Record<string, unknown>)
  else if ((done === 'gone' || done === 'stuck') && !rec.reposted) { if (!(await postNew(id, thread, text, need, true))) markPostless(id) }
  else if (done !== 'unsure') markPostless(id)   // deleted or stuck twice: the item's own link is the act's, and no pass tries again
}

/**
 * One pass over what is on the board: a need seen on two passes in a row with no post gets one in its session's thread, a need whose words changed has its post
 * edited, and a need gone for CLOSE_AFTER_MISSES passes has its post struck and ticked and its record closed. A post that was deleted, or that Discord refuses to edit because its thread archived, is made again once for an open need (a send reopens a live session's thread);
 * one that fails twice, or a closing need's post that cannot be edited (it is left as it was), is given up (the record is `postless`). A decision card needs no post (the card is it). A session with no live thread
 * (ended, or a board's own line such as a crashed host) gets none: its item still has its handle, and a reply to it says why it cannot be delivered.
 */
export async function syncNeeds(now: NeedNow[], draw = gateway.homeDrawing?.needs): Promise<void> {
  if (!draw) return
  const here = new Set<string>()
  for (const a of now) {
    here.add(a.id); misses.delete(a.id); closeTries.delete(a.id)
    const rec = needRecord(a.id, a.sessionId, Date.now(), a.need.text)
    const thread = registry.get(a.sessionId)?.threadId
    if (!rec || rec.postless || a.need.decision || !thread || !a.need.handle) continue
    const text = draw.post(a.need, a.need.handle, false, registry.get(a.sessionId)?.sessionType === 'thread_guest')
    if (!rec.post) {
      const seen = (sightings.get(a.id) ?? 0) + 1
      sightings.set(a.id, seen)
      if (seen >= SIGHTINGS_TO_POST) await postNew(a.id, thread, text, a.need)
    } else if (rec.post.text !== text) await keepPost(a.id, rec, thread, text, a.need)
  }
  for (const id of sightings.keys()) if (!here.has(id)) sightings.delete(id)
  const at = Date.now()
  for (const [id, rec] of openNeeds()) {
    if (here.has(id)) continue
    const n = (misses.get(id) ?? 0) + 1
    if (n < CLOSE_AFTER_MISSES) { misses.set(id, n); continue }
    misses.delete(id)
    if (rec.post) {
      const text = draw.post({ text: rec.act ?? '', since: 0, ...(rec.need ?? {}) } as BoardNeed, handleText(rec.handle), true)
      const done = await editPost(rec.post, text)
      const tries = (closeTries.get(id) ?? 0) + 1
      if (done === 'unsure' && tries < CLOSE_TRIES) { closeTries.set(id, tries); misses.set(id, n); continue }   // not yet known: the post is struck on a later pass
    }
    closeTries.delete(id)
    closeNeed(id, at)
  }
  pruneClosed(at)
}

/** Starts the sync: once now, then each `ms`. `needs` reads the board; a pass that cannot read it changes nothing (closing on a failed read would strike every post). Returns its stop. */
export function startNeedSync(d: { needs: () => Promise<NeedNow[]>; log: (line: string) => void; every: (run: () => void, ms: number) => () => void }, ms = 60_000): () => void {
  let running = false
  const run = () => {
    if (running) return
    running = true
    void d.needs().then(now => syncNeeds(now)).catch(err => d.log(`daemon: need sync failed: ${err instanceof Error ? err.message : err}\n`)).finally(() => { running = false })
  }
  run()
  return d.every(run, ms)
}

/** `Y3 <words>`: a capital Y, the handle, then something to say. A bare `Y3`, `Y3abc` and `y3 …` are just text. */
const REPLY = /^\s*Y(\d+)\s+(\S[\s\S]*)$/

/** Messages this module re-dispatched: the router's acknowledgement, typing and "crash seen" mark belong to the operator's own message, not to the thread it was handed to. */
const relayed = new WeakSet<InboundMessage>()
export const isRelayed = (msg: InboundMessage): boolean => relayed.has(msg)

/** What became of a message: `taken`, or not, with the one-line `note` that says why it was not (for the router to post where the message itself lands). A message that is no reply to a handle has neither. */
export type NeedReply = { taken: true; note?: undefined } | { taken?: undefined; note?: string }

/**
 * The operator's `Y3 <words>`, said where no session owns the conversation (the router calls this only for a message nothing else would take): delivered as the operator's
 * words to the need's session, by the same route a message the operator wrote in that session's thread takes (`redispatch`: the router's own entry, given the message as if written
 * there, in the thread's own parent channel, so the channel's policy is the thread's). Its words begin `[Y3: act]` and the operator's own follow on the next line; that is not itself a reply.
 * Not taken, with a note, when the handle stands for nothing that can hear it (unknown, closed, its session gone or muted), when it is a guest's (a guest shares its host's thread, so the reply
 * would reach the host), when the message carries an attachment (its id would name a message the session cannot fetch), or when its thread is somewhere this daemon does not act: the message goes where it would have gone.
 */
export async function takeNeedReply(msg: InboundMessage, redispatch: (msg: InboundMessage) => Promise<void>): Promise<NeedReply> {
  if (!gateway.homeDrawing?.needs) return {}
  const m = REPLY.exec(msg.content)
  if (!m) return {}
  const n = Number(m[1])
  const handle = handleText(n)
  const found = needByHandle(n)
  if (!found) return { note: needsUnreadable() ? `_${handle} cannot be looked up: the needs file cannot be read (see the daemon log), so this went where it would have._` : `_${handle} is not a need on the board, so this went where it would have: handles are on the board's On you._` }
  if (found.need.closed) return { note: `_${handle} is closed (it is no longer on you), so this went where it would have._` }
  const info = registry.get(found.need.session)
  if (!info) return { note: `_${handle}'s session is not live, so this went where it would have: resume it from its thread, and ${handle} stays its handle._` }
  if (info.sessionType === 'thread_guest') return { note: `_${handle} is a guest's, and a guest shares its host's thread, so this went where it would have: tag the guest in that thread._` }
  if (!info.listening) return { note: `_${handle}'s session is muted, so this went where it would have: an untagged message in its thread is not heard either._` }
  if (msg.attachments.length) return { note: `_${handle} cannot take an attachment from here, so this went where it would have: write it in the session's thread._` }
  const parent = threadRegistry.get(info.threadId)?.parentChannelId ?? await gateway.fetchChannel(info.threadId).then(c => c.parentId, () => undefined)
  if (parent === undefined) return { note: `_${handle}'s thread could not be looked up, so this went where it would have._` }
  const act = found.need.act?.replace(/\s+/g, ' ').trim()
  const there: InboundMessage = { ...msg, channelId: info.threadId, isThread: true, isDM: false, parentChannelId: parent, effectiveThreadId: info.threadId, referenceMessageId: null, content: `[${handle}${act ? `: ${act}` : ''}]\n${m[2]}` }
  if (!channelAllowed(there)) return { note: `_${handle}'s thread is in a place this daemon does not act in, so this went where it would have._` }
  void gateway.react(msg.channelId, msg.id, '📨').catch(() => {})   // on the operator's own message
  relayed.add(there)
  await redispatch(there)
  return { taken: true }
}
