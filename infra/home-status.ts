import type { LiveState } from '../engines/engine-adapter.js'
import type { BlockingKind, BlockingState } from '../engines/engine-adapter.js'
import { HOME_STATUS_ACTION_PREFIX } from '../shared/constants.js'
import type { Act } from '../shared/acts.js'
import type { Phase } from '../shared/phases.js'
import { type BoardNeed, holderNeed, linesAreNeeds, youKeys, type HomeStatus, type OverviewHolder, type ProgressOverview, type TurnFact } from '../shared/home-board.js'
import { openDecisions, type Asked, type Entry } from './decision-log.js'
import type { SessionInfo } from '../sessions/registry.js'
import { nowMs } from '../shared/clock.js'
import { oneLine } from '../shared/untrusted-text.js'
import { emit } from './event-bus.js'

/** A row's next step while its session owes the operator an answer. `hydra move` reads it back from the source daemon's list. */
export const OWES_REPLY_NEXT = 'answer the operator'

export type HomeStatusInputs = {
  connected: boolean
  live: LiveState | null
  working: boolean
  stuck: BlockingKind | null
  /** The engine ran out of usage with no dialog to dismiss: unlike `usage_limit`, nothing for the operator to press. */
  outOfUsage?: boolean
  /** needsOperator: something the operator has not answered since it was asked. */
  waitsOnOperator: boolean
}

const EN_SPACE = String.fromCharCode(0x2002)

/** How each status reads: its glyph and label, and `tone`, whether something is wrong (danger) or the session waits on the operator (primary). */
const BUTTONS = {
  disconnected: { glyph: '◌', label: 'Disconnected', tone: 'danger' },
  working: { glyph: '◑', label: 'Working' },
  blocked: { glyph: '■', label: 'Blocked', tone: 'danger' },
  login_required: { glyph: '■', label: 'Login needed', tone: 'danger' },
  usage_limit: { glyph: '■', label: 'Usage limit', tone: 'danger' },
  out_of_usage: { glyph: '■', label: 'Usage limit', tone: 'danger' },
  plan_mode: { glyph: '■', label: 'Plan approval', tone: 'danger' },
  resume_prompt: { glyph: '■', label: 'Resume prompt', tone: 'danger' },
  unknown_dialog: { glyph: '■', label: 'Dialog open', tone: 'danger' },
  needs_you: { glyph: '●', label: 'Needs you', tone: 'primary' },
  idle: { glyph: '○', label: 'Idle' },
} as const satisfies Record<HomeStatus, { glyph: string; label: string; tone?: 'danger' | 'primary' }>

/** When a session last replied and was written to, and was said to need the operator: on its record (SessionInfo), set by the marks below (a deleted reply is cleared by clearReplied: app/router.ts). */
export type ReplyMarks = {
  lastReplyAt?: number
  /** First message id of the latest reply in the session's own thread (where the gist's opening line lives). */
  lastReplyHeadId?: string
  /** Plain-text first line of the latest reply in the session's own thread, shown in Home's "Since you left" (absent for empty/file-only or pre-upgrade replies). */
  lastReplyGist?: string
  lastUserMessageAt?: number
  /** The operator's latest message delivered to it: it answers what waits on them (needsOperator). */
  lastOperatorMessageAt?: number
  /** When hydra last told the operator, in the session's thread, that it needs them (a stalled turn, a silent session). */
  attentionAt?: number
}
type ReplyFields = ReplyMarks & { threadId: string }

const REPLY_GIST_MAX = 120

/** First non-empty line of a reply as plain text, capped for Home's "Since you left"; undefined when empty (e.g. file-only reply). */
export function replyGist(text: string): string | undefined {
  for (const raw of text.split(/\r?\n/)) {
    if (/^\s*```/.test(raw)) continue
    const plain = oneLine(
      raw
        .replace(/!?\[([^\]]+)\]\((?:<[^>]+>|(?:[^()\s]|\([^()\s]*\))+)\)/g, '$1')
        .replace(/^\s*(?:>\s*|#+\s*)+/, '')
        .replace(/~~|[*`]|(?<!\w)_+|_+(?!\w)/g, ''),
      raw.length,
    )
    if (!plain) continue
    const chars = Array.from(plain)
    if (chars.length <= REPLY_GIST_MAX) return plain
    let end = REPLY_GIST_MAX - 1
    while (end > 0 && /[\p{M}\uFE0E\uFE0F]/u.test(chars[end]!)) end--
    return `${chars.slice(0, end).join('').trimEnd()}…`
  }
  return undefined
}

const applyGist = (info: ReplyMarks, gist: string | undefined): void => {
  if (gist) info.lastReplyGist = gist; else delete info.lastReplyGist
}

function stampReplied(info: ReplyFields, chatId: string, now: number, reply?: { headId: string; text?: string }): boolean {
  if (chatId !== info.threadId) return false
  info.lastReplyAt = now
  applyGist(info, reply?.text !== undefined ? replyGist(reply.text) : undefined)
  if (reply) info.lastReplyHeadId = reply.headId; else delete info.lastReplyHeadId
  if (info.attentionAt !== undefined && now > info.attentionAt) delete info.attentionAt
  return true
}

/**
 * A reply posted in `chatId`: in the session's own thread it is the session's latest reply (`awaitingReply` reads it), and one after
 * hydra's call for attention ends that call for good: deleting the reply (which clears lastReplyAt) does not bring it back.
 */
export function markReplied(info: ReplyFields, chatId: string, reply: { headId: string; text?: string }, now = nowMs()): boolean {
  return stampReplied(info, chatId, now, reply)
}

/** Updates `lastReplyGist` when an edit rewrites the head message of the session's latest own-thread reply; does not move `lastReplyAt`. */
export function updateReplyGist(info: ReplyFields, chatId: string, messageId: string, text: string): boolean {
  if (chatId !== info.threadId || !info.lastReplyHeadId || info.lastReplyHeadId !== messageId) return false
  applyGist(info, replyGist(text))
  return true
}

/** Clears `ReplyMarks` matching a deleted head message in the session's own thread; true when anything changed. */
export function clearReplied(info: ReplyFields, chatId: string, messageId: string): boolean {
  if (chatId !== info.threadId || info.lastReplyHeadId !== messageId) return false
  delete info.lastReplyAt
  delete info.lastReplyGist
  delete info.lastReplyHeadId
  return true
}

/** A message delivered to the session; `fromOperator` when the operator sent it, which answers what waits on them (needsOperator). */
export function markUserMessaged(info: ReplyFields, fromOperator: boolean, now = nowMs(), message?: SentMessage): void {
  info.lastUserMessageAt = now
  if (fromOperator) markOperatorSent(info, now, message)
}

/** `createdAt`: when it was sent, which may be well before it is delivered. `tapped`: a button sent it (gateway.ts InboundMessage). */
type SentMessage = { id?: string; createdAt: Date; tapped?: true }

/** What the operator sent in the session's own chat was delivered: words, or what a tap says for them. */
export const markOperatorSent = (info: OperatorMarkTarget, now: number, message?: SentMessage): void =>
  message?.tapped ? markOperatorTapped(info, now, message.id) : markOperatorWrote(info, now, message && { id: message.id, sentAt: message.createdAt.getTime() })

type OperatorMarkTarget = ReplyMarks & WaitFields & Partial<Pick<SessionInfo, 'sessionId' | 'tmuxName' | 'threadId'>>

/** What a message from the operator closes: a turn of "you", open `needs_you` lines, or hydra's own call. An overview item held by "you" stays open. */
const waitsForAnswer = (info: OperatorMarkTarget): boolean =>
  standingProgress(info)?.holder === 'you' || openLines(info) || (info.attentionAt ?? 0) > answeredAt(info)

/**
 * The operator's message reached the session, by any path: it answers what waits on them (needsOperator) and ends a standing "you" turn once per turn.
 * `words`: given when they were written to this session, which answers the questions it had asked by `sentAt`. Absent: it only overheard them.
 */
export function markOperatorWrote(info: OperatorMarkTarget, now = nowMs(), words?: { id?: string; sentAt: number }): void {
  markAnswered(info, now, { message: words?.id })
  if (words && info.sessionId && info.threadId) emit('operator:replied', { sessionId: info.sessionId, threadId: info.threadId, ...(words.id && { messageId: words.id }), at: words.sentAt })
}

/** The operator tapped a button that answers the session (its last decision card, Merge): its turn ends, and the questions it asked in words stay open. */
export const markOperatorTapped = (info: OperatorMarkTarget, now: number, message?: string): void => markAnswered(info, now, { message })

/** The operator cleared what waits on them with nothing sent (Done): it closes as a message closes it, and is not logged as an answer. */
export function markOperatorDismissed(info: OperatorMarkTarget, now = nowMs()): void {
  markAnswered(info, now, { dismissed: true })
}

/** The operator cleared these overview items (Done), by the board's lines for them: one asked in other words since stays. */
export function markItemsDismissed(info: OperatorMarkTarget, lines: readonly Pick<BoardNeed, 'key' | 'text'>[], now = nowMs()): void {
  for (const i of info.progress?.overview?.items ?? []) if (i.holder === 'you' && lines.some(l => l.key?.toLowerCase() === i.key.toLowerCase() && l.text === i.move)) i.dismissed = now
}

function markAnswered(info: OperatorMarkTarget, now: number, how: { message?: string; dismissed?: never } | { dismissed: true }): void {
  const p = info.progress
  const waited = waitsForAnswer(info)
  const wasOnYou = !!p && p.holder === 'you' && p.at > answeredAt(info)
  // What this message answers.
  const asked = p?.needsYou?.length ? p.needsYou : p?.next ? [p.next] : []
  // Monotonic: a clock step-back must not move the answer mark earlier than an already-recorded answer and re-open a closed "you" turn.
  info.lastOperatorMessageAt = Math.max(info.lastOperatorMessageAt ?? 0, now)
  if (wasOnYou && p.at <= answeredAt(info) && info.sessionId && info.tmuxName && info.threadId) {
    emit('session:operator-answered', { sessionId: info.sessionId, tmuxName: info.tmuxName, threadId: info.threadId, at: now, ...(how.dismissed ? { dismissed: true } : { asks: asked, ...(how.message && { message: how.message }) }) })
  }
  if (waited && !waitsForAnswer(info) && info.sessionId) emit('session:need-answered', { sessionId: info.sessionId })
}

/**
 * Hydra told the operator, in `chatId`, that the session needs them (a stalled turn, a silent session). In the session's own thread
 * it counts as the session's latest reply (stampReplied) and waits on the operator from then; anywhere else it marks nothing.
 */
export function markAttention(info: ReplyFields, chatId: string, now = nowMs()): boolean {
  if (!stampReplied(info, chatId, now)) return false
  info.attentionAt = now
  return true
}

type WaitFields = { progress?: { needsYou: string[]; at: number; next?: string; holder?: OverviewHolder; overview?: ProgressOverview }; attentionAt?: number; lastOperatorMessageAt?: number }

/** When the operator last answered the session: their last message to it. A message from anyone else answers nothing. */
export const answeredAt = (info: WaitFields): number => info.lastOperatorMessageAt ?? 0

/**
 * The progress as the board reads it. A declared turn of "you" ends when the operator answers, as a `needs_you` line does (openLines):
 * a row never says "On you" of a question already answered, so the holder is dropped (unknown again) until the session says it anew.
 */
export function standingProgress<P extends { at: number; holder?: OverviewHolder }>(info: WaitFields & { progress?: P }): P | undefined {
  const p = info.progress
  if (!p || p.holder !== 'you' || p.at > answeredAt(info)) return p
  const { holder: _answered, ...rest } = p
  return rest as unknown as P
}

/** The turn a session has: whose it is, the next step and where it is done. `fact`: set when hydra's reading of a fact decided it (effectiveTurn), absent when it is the session's own word (or nothing). `since`: when hydra first saw the turn (ms): the status's first read, the question's ask, or the declared turn's first send; absent for an owed reply. */
export type EffectiveTurn = { holder?: OverviewHolder; next?: string; nextUrl?: string; /** What kind of act `next` is: the session's own word only, never a fact's. */ act?: Act; /** Where the case stands (shared/phases.ts): kept across turn facts, since a login or reply does not move the case's phase. */ phase?: Phase[]; waitUntil?: number; meanwhile?: string; wokenAt?: number; fact?: TurnFact; since?: number }

/** The statuses in which the session cannot go on until the operator does something: a dialog, a login, a usage limit, a plan to approve, a resume prompt. Each has a button that does it (ACTIONS). */
const OPERATOR_STATUSES: readonly HomeStatus[] = ['login_required', 'usage_limit', 'plan_mode', 'resume_prompt', 'unknown_dialog']

/** The tag a trouble item carries: "⚠ Login needed", "⚠ Disconnected". */
export const homeTroubleLabel = (status: HomeStatus): string => `⚠ ${BUTTONS[status].label}`

/** What the operator does at a status that holds the session on them, in the words of its button (ACTIONS' title, without its question mark); undefined for any other status. */
/** The move a held status puts on the operator: the words of its button, except a dialog hydra does not know, which the operator may need to answer, not cancel (its button only presses Esc). */
export const homeStatusMove = (status: HomeStatus): string | undefined => status === 'unknown_dialog' ? 'Answer the dialog' : OPERATOR_STATUSES.includes(status) ? ACTIONS[status]?.title.replace(/\?$/, '') : undefined
/** The move a session in trouble puts on whoever must act, so the trouble is an item and not only a status word: the operator's own button for a held status, else recover a disconnected session or unblock a blocked one; undefined for a status that is no trouble. */
export const homeTroubleMove = (status: HomeStatus): string | undefined => homeStatusMove(status) ?? (status === 'disconnected' ? 'Recover the session' : status === 'blocked' ? 'Unblock the session' : status === 'out_of_usage' ? 'Wait for the usage to reset' : undefined)

/** What hydra holds that decides whose turn a session has. */
export type TurnFacts = {
  /** The session's own word, as the board reads it (standingProgress), and when it said it (ms). */
  declared: { holder?: OverviewHolder; next?: string; nextUrl?: string; act?: Act; phase?: Phase[]; waitUntil?: number; meanwhile?: string; wokenAt?: number; at?: number; /** When hydra first saw this turn (turnSeenOf), ms. */ since?: number }
  /** The session's thread: where the operator does a move at its status, since nothing else says where. */
  threadUrl: string
  /** Its status, when it has been read. `statusSince`: when hydra first read it. */
  status?: HomeStatus
  statusSince?: number
  /** A message from the operator that expects the session's reply is unanswered (the reply guard). */
  owesReply?: boolean
  /** The sessions it asked (send_to_thread, type question) that have not answered and are still there, the oldest ask first; `since`: when it asked (ms). */
  asked?: readonly { name: string; url: string; since: number }[]
  /** When hydra wakes it for its thread's soonest wait (ms). It holds whatever the turn is: a fact replaces the session's word, not hydra's record. */
  wait?: number
}

/**
 * Whose turn a session has: its own word, unless a fact hydra holds says otherwise. The first that applies wins:
 *  1. its status holds it on the operator (a dialog, a login, a usage limit, a plan to approve, a resume prompt): "you", the move that status's button makes, done in its thread;
 *  2. it owes the operator a reply: "me", answering them;
 *  3. it asked a session that has not answered since it last said its turn: that session's turn, linked to its thread (the oldest such ask);
 *  4. its own word.
 * Only 1 replaces a declared "you": the operator's need stands under 2 and 3 until the operator answers it (standingProgress). Rule 3 yields to a declaration newer than the ask.
 * It decides only: each fact ends on its own when it stops being true, because it is read again each time and nothing here is stored.
 */
export function effectiveTurn(f: TurnFacts): EffectiveTurn {
  const phase = f.declared.phase ? { phase: f.declared.phase } : {}
  const until = f.wait ?? f.declared.waitUntil
  const wait = f.wait !== undefined ? { waitUntil: f.wait } : {}
  const move = f.status && homeStatusMove(f.status)
  if (move) return { holder: 'you', next: move, nextUrl: f.threadUrl, fact: 'status', ...phase, ...wait, ...(f.statusSince !== undefined ? { since: f.statusSince } : {}) }
  const mine = f.declared.holder === 'you'
  if (f.owesReply && !mine) return { holder: 'me', next: OWES_REPLY_NEXT, fact: 'reply', ...phase, ...wait }
  const asked = mine ? undefined : f.asked?.find(a => !f.declared.holder || a.since >= (f.declared.at ?? 0))
  if (asked) return { holder: { external: asked.name }, next: 'answer to my question', nextUrl: asked.url, fact: 'ask', ...phase, ...wait, since: asked.since }
  return { ...(f.declared.holder ? { holder: f.declared.holder } : {}), ...(f.declared.next !== undefined ? { next: f.declared.next } : {}), ...(f.declared.nextUrl ? { nextUrl: f.declared.nextUrl } : {}), ...(f.declared.act ? { act: f.declared.act } : {}), ...phase, ...(until !== undefined ? { waitUntil: until } : {}), ...(f.declared.meanwhile ? { meanwhile: f.declared.meanwhile } : {}), ...(f.declared.wokenAt !== undefined ? { wokenAt: f.declared.wokenAt } : {}), ...(f.declared.holder && f.declared.since !== undefined ? { since: f.declared.since } : {}) }
}

/**
 * The progress a board row reads: `p` with the turn's holder, next and nextUrl when a fact decided it; `p` itself otherwise. Never
 * made for a session with none: its progress is its own word and nothing else, so folding, which reads whether a row has one, does not
 * move with a fact (a status that holds a session on the operator is the row's \`turn\`, a need of its own).
 */
export function withTurn<P extends { next: string; holder?: OverviewHolder; nextUrl?: string; act?: Act; waitUntil?: number; meanwhile?: string; wokenAt?: number }>(p: P | undefined, t: EffectiveTurn): (P & { by?: TurnFact }) | undefined {
  if (!t.fact || !p) return p
  // The fact's next replaces the session's: its act and wait state, which belonged to that next, go with it. A wait hydra keeps is the turn's own (TurnFacts.wait).
  const { nextUrl: _own, act: _act, waitUntil: _wu, meanwhile: _mw, wokenAt: _wa, ...rest } = p
  return { ...rest, next: t.next!, holder: t.holder!, ...(t.nextUrl ? { nextUrl: t.nextUrl } : {}), ...(t.waitUntil !== undefined ? { waitUntil: t.waitUntil } : {}), by: t.fact } as unknown as P & { by: TurnFact }
}

/** When hydra first saw a session's declared turn (its holder with its next step): kept while the same is sent again (parseProgress). A record from before keeps the age of its `needs_you` line for a turn of "you", else when it was sent. */
export const turnSeenOf = (p: { turnSeen?: number; holder?: OverviewHolder; next: string; needsSeen?: Record<string, number>; at: number }): number => p.turnSeen ?? (p.holder === 'you' ? p.needsSeen?.[p.next.toLowerCase()] : undefined) ?? p.at

/** A `needs_you` line the session named in its Progress that the operator has not answered since. */
export const openLines = (info: WaitFields): boolean => !!info.progress?.needsYou.length && info.progress.at > answeredAt(info)

/**
 * A need the session named in its Progress: an overview item held by "you", which stays open for as long as the session still sends it
 * (the operator writing to the session does not move the item) and the operator has not cleared it (Done), an open `needs_you` line that counts (linesAreNeeds, openLines), or a
 * declared turn of "you" (holderNeed) that the operator has not answered.
 */
export const openNeed = (info: WaitFields): boolean =>
  youKeys(info.progress?.overview).length > 0 || (!!info.progress && linesAreNeeds(info.progress) && openLines(info)) || !!holderNeed(standingProgress(info))

/**
 * Each thread's decision cards waiting on the operator, oldest first, by thread id. Open is openDecisions' alone; the board reads the
 * decision log once and looks every row up here.
 */
export type CardsByThread = Map<string, Asked[]>
export const decisionsByThread = (log: Entry[], now: number): CardsByThread => cardsByThread(openDecisions(log, now))
/** The open decisions grouped by their thread, in the order given. */
export function cardsByThread(open: readonly Asked[]): CardsByThread {
  const byThread: CardsByThread = new Map()
  for (const a of open) byThread.set(a.thread, [...byThread.get(a.thread) ?? [], a])
  return byThread
}

/** The cards a session's row shows. A thread's own session shows its thread's; a guest in that thread carries the host's thread id, so it
 *  shows only the cards it asked itself (by name, as the card records its asker), never the host's. */
export const cardsOf = (cards: CardsByThread, s: Pick<SessionInfo, 'threadId' | 'sessionType' | 'tmuxName'>): readonly Asked[] => {
  const inThread = cards.get(s.threadId) ?? []
  return s.sessionType === 'thread_guest' ? inThread.filter(a => a.session === s.tmuxName) : inThread
}

/**
 * Something waits on the operator: a need the session named (openNeed), hydra's own call for their attention that neither the
 * operator has answered (a session that recovers and replies clears it: markReplied), or a decision card in its thread (`decisions`,
 * from decisionsByThread), which only an answer, a void or its expiry closes, not a message.
 */
export function needsOperator(info: WaitFields, decisions: readonly Asked[]): boolean {
  return decisions.length > 0 || openNeed(info) || (info.attentionAt ?? 0) > answeredAt(info)
}

export function homeStatus(s: HomeStatusInputs): HomeStatus {
  if (!s.connected) return 'disconnected'
  if (s.stuck) return s.stuck
  if (s.working) return 'working'
  if (s.outOfUsage) return 'out_of_usage'
  if (s.live === 'blocked') return 'blocked'
  if (s.waitsOnOperator) return 'needs_you'
  return 'idle'
}

/** Where a status sorts on the board: first what wants the operator (any status with a tone), then working, then idle. */
export const homeStatusRank = (status: HomeStatus): number => homeStatusTone(status) ? 0 : status === 'working' ? 1 : 2

/** What pressing a status does, for the statuses it acts on: a confirmation's title, text and button. */
export type HomeStatusAction = { title: string; text: string; confirm: string }
const ACTIONS: Partial<Record<HomeStatus, HomeStatusAction>> = {
  disconnected: { title: 'Recover session?', text: 'Same as typing resume in the thread: tries resume, then fork, then respawn.', confirm: 'Recover' },
  plan_mode: { title: 'Approve plan?', text: 'Same as typing approve in the thread.', confirm: 'Approve' },
  resume_prompt: { title: 'Resume from summary?', text: 'Presses Enter on the resume prompt.', confirm: 'Resume' },
  unknown_dialog: { title: 'Cancel dialog?', text: 'Presses Esc. The dialog is cancelled, nothing is approved.', confirm: 'Press Esc' },
  usage_limit: { title: 'Dismiss usage limit?', text: 'Presses Esc on the usage-limit dialog. If the limit is still active it comes back.', confirm: 'Dismiss' },
  login_required: { title: 'Send /login?', text: 'Sends /login and Enter to the session, the same keys auto-login sends.', confirm: 'Send /login' },
}

export function homeRecoverable(sessionType: string, stuck: BlockingState | null, daemonWarm: boolean): boolean {
  return daemonWarm && !stuck && sessionType !== 'thread_guest'
}

export function parseHomeStatusClick(actionId: string, value: string | undefined, userId: string | undefined, operator: string[]): { sessionId: string; shown: string } | null {
  if (!value || !userId || !operator.includes(userId) || !actionId.startsWith(HOME_STATUS_ACTION_PREFIX)) return null
  return { sessionId: actionId.slice(HOME_STATUS_ACTION_PREFIX.length), shown: value }
}

/** A status as a row names it: the label alone, with no glyph (the Home button carries the glyph). */
export const homeStatusName = (status: HomeStatus): string => BUTTONS[status].label
/** A status as its button reads: glyph, then label. */
export const homeStatusLabel = (status: HomeStatus): string => `${BUTTONS[status].glyph}${EN_SPACE}${BUTTONS[status].label}`
export const homeStatusTone = (status: HomeStatus): 'primary' | 'danger' | undefined => (BUTTONS[status] as { tone?: 'primary' | 'danger' }).tone
/** What pressing `status` does, when it acts. */
export const homeStatusAction = (status: HomeStatus): HomeStatusAction | undefined => ACTIONS[status]
