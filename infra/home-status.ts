import type { LiveState } from '../engines/engine-adapter.js'
import type { BlockingKind, BlockingState } from '../engines/engine-adapter.js'
import { HOME_STATUS_ACTION_PREFIX } from '../shared/constants.js'
import type { HomeStatus } from '../shared/home-board.js'

export type HomeStatusInputs = {
  connected: boolean
  live: LiveState | null
  working: boolean
  stuck: BlockingKind | null
  lastReplyAt?: number
  lastUserMessageAt?: number
}

const EN_SPACE = String.fromCharCode(0x2002)

/** How each status reads: its glyph and label, and `tone`, whether it wants the operator (danger) or is their turn (primary). */
const BUTTONS = {
  disconnected: { glyph: '◌', label: 'Disconnected', tone: 'danger' },
  working: { glyph: '◑', label: 'Working' },
  blocked: { glyph: '■', label: 'Blocked', tone: 'danger' },
  login_required: { glyph: '■', label: 'Login needed', tone: 'danger' },
  usage_limit: { glyph: '■', label: 'Usage limit', tone: 'danger' },
  plan_mode: { glyph: '■', label: 'Plan approval', tone: 'danger' },
  resume_prompt: { glyph: '■', label: 'Resume prompt', tone: 'danger' },
  unknown_dialog: { glyph: '■', label: 'Dialog open', tone: 'danger' },
  your_turn: { glyph: '●', label: 'Your turn', tone: 'primary' },
  idle: { glyph: '○', label: 'Parked' },
} as const satisfies Record<HomeStatus, { glyph: string; label: string; tone?: 'danger' | 'primary' }>

type YourTurnFields = { threadId: string; lastReplyAt?: number; lastUserMessageAt?: number }

export function markYourTurn(info: YourTurnFields, chatId: string, now = Date.now()): boolean {
  if (chatId !== info.threadId) return false
  info.lastReplyAt = now
  return true
}

export function markUserMessaged(info: YourTurnFields, now = Date.now()): void {
  info.lastUserMessageAt = now
}

export function homeStatus(s: HomeStatusInputs): HomeStatus {
  if (!s.connected) return 'disconnected'
  if (s.stuck) return s.stuck
  if (s.working) return 'working'
  if (s.live === 'blocked') return 'blocked'
  if (s.lastReplyAt && s.lastReplyAt > (s.lastUserMessageAt ?? 0)) return 'your_turn'
  return 'idle'
}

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

/** A status as its button reads: glyph, then label. */
export const homeStatusLabel = (status: HomeStatus): string => `${BUTTONS[status].glyph}${EN_SPACE}${BUTTONS[status].label}`
export const homeStatusTone = (status: HomeStatus): 'primary' | 'danger' | undefined => (BUTTONS[status] as { tone?: 'primary' | 'danger' }).tone
/** What pressing `status` does, when it acts. */
export const homeStatusAction = (status: HomeStatus): HomeStatusAction | undefined => ACTIONS[status]
