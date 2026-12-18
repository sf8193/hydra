import type { LiveState } from '../engines/engine-adapter.js'
import type { BlockingKind, BlockingState } from '../engines/engine-adapter.js'
import { HOME_STATUS_ACTION_PREFIX } from '../shared/constants.js'
import { holderNeed, linesAreNeeds, youKeys, type HomeStatus, type OverviewHolder, type ProgressOverview } from '../shared/home-board.js'

export type HomeStatusInputs = {
  connected: boolean
  live: LiveState | null
  working: boolean
  stuck: BlockingKind | null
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
  plan_mode: { glyph: '■', label: 'Plan approval', tone: 'danger' },
  resume_prompt: { glyph: '■', label: 'Resume prompt', tone: 'danger' },
  unknown_dialog: { glyph: '■', label: 'Dialog open', tone: 'danger' },
  needs_you: { glyph: '●', label: 'Needs you', tone: 'primary' },
  idle: { glyph: '○', label: 'Idle' },
} as const satisfies Record<HomeStatus, { glyph: string; label: string; tone?: 'danger' | 'primary' }>

/** When a session last replied and was written to, and was said to need the operator: on its record (SessionInfo), set by the marks below (a deleted reply also clears lastReplyAt: app/router.ts). */
export type ReplyMarks = {
  lastReplyAt?: number
  lastUserMessageAt?: number
  /** The operator's latest message delivered to it: it answers what waits on them (needsOperator). */
  lastOperatorMessageAt?: number
  /** When hydra last told the operator, in the session's thread, that it needs them (a stalled turn, a silent session). */
  attentionAt?: number
}
type ReplyFields = ReplyMarks & { threadId: string }

/**
 * A reply posted in `chatId`: in the session's own thread it is the session's latest reply (`awaitingReply` reads it), and one after
 * hydra's call for attention ends that call for good: deleting the reply (which clears lastReplyAt) does not bring it back.
 */
export function markReplied(info: ReplyFields, chatId: string, now = Date.now()): boolean {
  if (chatId !== info.threadId) return false
  info.lastReplyAt = now
  if (info.attentionAt !== undefined && now > info.attentionAt) delete info.attentionAt
  return true
}

/** A message delivered to the session; `fromOperator` when the operator wrote it, which answers what waits on them (needsOperator). */
export function markUserMessaged(info: ReplyFields, fromOperator: boolean, now = Date.now()): void {
  info.lastUserMessageAt = now
  if (fromOperator) markOperatorWrote(info, now)
}

/** The operator's message reached the session, by any path: it answers what waits on them (needsOperator). */
export function markOperatorWrote(info: ReplyMarks, now = Date.now()): void {
  info.lastOperatorMessageAt = now
}

/**
 * Hydra told the operator, in `chatId`, that the session needs them (a stalled turn, a silent session). In the session's own thread
 * it counts as the session's latest reply (markReplied) and waits on the operator from then; anywhere else it marks nothing.
 */
export function markAttention(info: ReplyFields, chatId: string, now = Date.now()): boolean {
  if (!markReplied(info, chatId, now)) return false
  info.attentionAt = now
  return true
}

type WaitFields = { progress?: { needsYou: string[]; at: number; next?: string; holder?: OverviewHolder; overview?: ProgressOverview }; attentionAt?: number; lastOperatorMessageAt?: number; lastUserMessageAt?: number }

/**
 * When the operator last answered the session. Every record this build makes carries `lastOperatorMessageAt` (0 until they write), so
 * only one saved by an older build has none: it falls back to its last message from anyone, so a need answered before the upgrade
 * does not show again. A resume carries this, not the raw field.
 */
export const answeredAt = (info: WaitFields): number => info.lastOperatorMessageAt ?? info.lastUserMessageAt ?? 0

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

/** A `needs_you` line the session named in its Progress that the operator has not answered since. */
export const openLines = (info: WaitFields): boolean => !!info.progress?.needsYou.length && info.progress.at > answeredAt(info)

/**
 * A need the session named in its Progress: an overview item held by "you", which stays open for as long as the session still sends it
 * (the operator writing to the session does not move the item), an open `needs_you` line that counts (linesAreNeeds, openLines), or a
 * declared turn of "you" (holderNeed) that the operator has not answered.
 */
export const openNeed = (info: WaitFields): boolean =>
  youKeys(info.progress?.overview).length > 0 || (!!info.progress && linesAreNeeds(info.progress) && openLines(info)) || !!holderNeed(standingProgress(info))

/**
 * Something waits on the operator: a need the session named (openNeed), or hydra's own call for their attention that neither the
 * operator has answered (a session that recovers and replies clears it: markReplied).
 */
export function needsOperator(info: WaitFields): boolean {
  return openNeed(info) || (info.attentionAt ?? 0) > answeredAt(info)
}

export function homeStatus(s: HomeStatusInputs): HomeStatus {
  if (!s.connected) return 'disconnected'
  if (s.stuck) return s.stuck
  if (s.working) return 'working'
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
