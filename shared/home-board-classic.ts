/**
 * Slack's Home tab: its board data, its status words and its
 * Block Kit. A frozen, self-contained copy that shares no board code with shared/home-board.ts, so a change to the Home board cannot
 * change this tab. What it reads from outside is session data and, for the specialists hydra.toml
 * declares, when the clock runs them next (app/home-classic.ts).
 */

import type { BlockingKind, LiveState } from '../engines/engine-adapter.js'

/** What a session's status button says: connected or not, working, stuck on a dialog (one per blocking kind), the operator's turn, or parked. */
export type ClassicStatus =
  | 'disconnected' | 'working' | 'blocked'
  | 'login_required' | 'usage_limit' | 'plan_mode' | 'resume_prompt' | 'unknown_dialog'
  | 'your_turn' | 'idle'

export type ClassicBoard = {
  /** What the board is of: every session, or one session's tree ("lead's board"). */
  title: string
  sessions: ClassicSession[]
  /** Live sessions past the rows shown: counted, not read. */
  more: number
  recent: ClassicRecent[]
  /** The specialists hydra.toml declares, as many as fit, drawn under the sessions, which leave theirs out. Empty: no section. */
  specialists: ClassicSpecialist[]
  /** Specialists past the ones shown. */
  moreSpecialists: number
  /** When it was built, ms. */
  at: number
}

export type ClassicSession = {
  sessionId: string
  name: string
  emoji: string
  url: string
  parent?: { name: string; url: string }
  description: string
  age: string
  /** The status the button shows, whether pressing it acts, and where it links when it does not. */
  status: { state: ClassicStatus; actionable: boolean; url: string }
  progress?: ClassicProgress
  /** Shown when there is no progress. */
  links: ClassicLink[]
}

/** A specialist's permanent row: it stands whether or not a session of it runs. Times are ms. */
export type ClassicSpecialist = {
  name: string
  emoji: string
  /** Its schedules' next run, or that every one of them is paused; absent with no schedule. */
  next?: number | 'paused'
  /** `run`: when its newest conversation began. `active`: when its one standing thread was last sent a message. Absent: no thread of it is on record. */
  last?: { kind: 'run' | 'active'; at: number; url: string }
  /** Its live sessions, the ones that want the operator first. */
  sessions: ClassicSession[]
  /** Its live sessions past the ones shown. */
  more: number
}

/** The blocks a specialist takes: one, its only session's button on it; with more sessions, one more for each. */
export const classicSpecialistBlocks = (s: Pick<ClassicSpecialist, 'sessions'>): number => s.sessions.length > 1 ? 1 + s.sessions.length : 1

export type ClassicProgress = {
  fields: { label: ClassicProgressLabel; text: string }[]
  /** The PRs the fields may name, the session's own (its watches and deliverables): what `prMentions` links. */
  prs: string[]
  /** Each watched PR's CI. */
  ci: { url: string; number: number; check: string }[]
  age: string
}

export type ClassicProgressLabel = 'In flight' | 'Next' | 'Needs you'
export const PROGRESS_ICON: Record<ClassicProgressLabel, string> = { 'In flight': '▶️', Next: '⏭️', 'Needs you': '🙋' }

/** A watched PR (with its CI), a deliverable the session made, a link it was sent, or a Slack channel it was sent. */
export type ClassicLink =
  | { kind: 'watch'; url: string; label: string; check: string }
  | { kind: 'artifact' | 'context'; url: string; label: string }
  | { kind: 'channel'; channelId: string; name: string }

export type ClassicRecent = { name: string; description: string; duration: string; model: string; url: string }

/** A CI state as one mark, or nothing for a state with none. */
export function ciMark(check: string): string {
  switch (check) {
    case 'success': return '✓'
    case 'failure': return '✗'
    case 'pending': return '⏳'
    default: return ''
  }
}

const PR_URL = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)/

/**
 * `text` in runs, each PR it names (`owner/repo#12`, `repo#12`, `PR #12`, `#12`) carrying the URL it resolves to among `knownUrls`
 * (the session's own PRs). A name that resolves to none of them, or to more than one, stays text: never guessed.
 */
export function prMentions(text: string, knownUrls: readonly string[]): { text: string; url?: string }[] {
  // One entry per PR: a PR both watched and a deliverable is still one match.
  const known = [...new Map(knownUrls.flatMap(u => { const m = PR_URL.exec(u); return m ? [[m[0].toLowerCase(), { owner: m[1]!.toLowerCase(), repo: m[2]!.toLowerCase(), n: m[3], url: m[0] }] as const] : [] })).values()]
  const out: { text: string; url?: string }[] = []
  let at = 0
  for (const m of text.matchAll(/(?:\b([\w.-]+)\/)?(?:\b([\w.-]+))?#(\d+)\b/g)) {
    const [whole, owner, repo, n] = m
    const hits = known.filter(k => k.n === n && (!repo || k.repo === repo.toLowerCase()) && (!owner || k.owner === owner.toLowerCase()))
    if (hits.length !== 1) continue
    if (m.index > at) out.push({ text: text.slice(at, m.index) })
    out.push({ text: whole, url: hits[0]!.url })
    at = m.index + whole.length
  }
  if (at < text.length) out.push({ text: text.slice(at) })
  return out
}

export type ClassicStatusInputs = {
  connected: boolean
  live: LiveState | null
  working: boolean
  stuck: BlockingKind | null
  lastReplyAt?: number
  lastUserMessageAt?: number
}

/** The status a session shows: its reply is newer than the last message to it is "Your turn", not "needs you". */
export function classicStatus(s: ClassicStatusInputs): ClassicStatus {
  if (!s.connected) return 'disconnected'
  if (s.stuck) return s.stuck
  if (s.working) return 'working'
  if (s.live === 'blocked') return 'blocked'
  if (s.lastReplyAt && s.lastReplyAt > (s.lastUserMessageAt ?? 0)) return 'your_turn'
  return 'idle'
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
} as const satisfies Record<ClassicStatus, { glyph: string; label: string; tone?: 'danger' | 'primary' }>

/** What pressing a status does, for the statuses it acts on: a confirmation's title, text and button. */
export type ClassicStatusAction = { title: string; text: string; confirm: string }
const ACTIONS: Partial<Record<ClassicStatus, ClassicStatusAction>> = {
  disconnected: { title: 'Recover session?', text: 'Same as typing resume in the thread: tries resume, then fork, then respawn.', confirm: 'Recover' },
  plan_mode: { title: 'Approve plan?', text: 'Same as typing approve in the thread.', confirm: 'Approve' },
  resume_prompt: { title: 'Resume from summary?', text: 'Presses Enter on the resume prompt.', confirm: 'Resume' },
  unknown_dialog: { title: 'Cancel dialog?', text: 'Presses Esc. The dialog is cancelled, nothing is approved.', confirm: 'Press Esc' },
  usage_limit: { title: 'Dismiss usage limit?', text: 'Presses Esc on the usage-limit dialog. If the limit is still active it comes back.', confirm: 'Dismiss' },
  login_required: { title: 'Send /login?', text: 'Sends /login and Enter to the session, the same keys auto-login sends.', confirm: 'Send /login' },
}

/** A status as its button reads: glyph, then label. */
export const classicStatusLabel = (status: ClassicStatus): string => `${BUTTONS[status].glyph}${EN_SPACE}${BUTTONS[status].label}`
export const classicStatusTone = (status: ClassicStatus): 'primary' | 'danger' | undefined => (BUTTONS[status] as { tone?: 'primary' | 'danger' }).tone
/** What pressing `status` does, when it acts. */
export const classicStatusAction = (status: ClassicStatus): ClassicStatusAction | undefined => ACTIONS[status]
