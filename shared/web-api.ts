// What the web page and hydra say to each other, under /api. Writes are JSON; a refused request answers `{ error }` with a 4xx status.

import type { PlanStep } from './plan.js'
import type { ChatMessage } from './chat-entry.js'
import type { HomeBoard, OverviewHolder } from './home-board.js'
import type { Wait } from './waits.js'

/** POST /api/push: the browser's subscription, with what the page calls this hydra and how many sessions need the operator on its others. */
export type PushRequest = PushSubscriptionJSON & { as?: string; elsewhere?: number }

/** GET /api/board */
export type BoardResponse = {
  board: HomeBoard
  /** The chat of each live session, and of each crashed one on `board.onYou`, by session id. */
  threads: Record<string, string>
  /** The operator's chat with main; empty until the gateway is up. */
  mainThread: string
  /** The sessions whose chat is their own, by session id: writing there reaches them. */
  own: string[]
  /** Crashed sessions still on `board.onYou`, by session id. */
  crashed: string[]
  /** The PRs sessions ask the operator to merge: the only ones hydra will. */
  merges?: MergeAsk[]
  /** The reply that first asked each question, by session, then by `lineAskKey` or `itemAskKey`. */
  askedIn?: Record<string, Record<string, string>>
  /** Each chat's open decision cards, oldest first. */
  cards?: Record<string, Card[]>
  quiet?: Quiet
  /** Sessions not connected yet but not given up on, by session id: a board's `disconnected` for one of these means starting. */
  starting: string[]
  /** The page this hydra serves (its `hydra-page` mark): one open since before an update loads itself again. */
  page?: string
  /** Set when this hydra has `[voice]` (or `HYDRA_TRANSCRIBE_URL`) configured and ready. */
  voice?: true
}
/** POST /api/sessions */
/** `key` is the page's own: the same key again starts nothing and answers as the first did. */
export type SpawnRequest = { topic: string; key: string; /** Ids of uploads sent to NEW_CHAT (web-files.ts). */ files?: string[] }
export type SpawnResponse = { threadId: string }
/** Why a turn ended on an error: out of `usageOf`'s usage until `resetsAt` where the engine says, or else its own words, cut short. */
export type StopError = { usageOf: string; resetsAt?: string } | { words: string }
/** How many messages a windowed chat read asks for on cold open and per earlier-history page. */
export const CHAT_PAGE_LIMIT = 60
/**
 * GET /api/chats/:thread, oldest first. Live only, or different in history: a reply cut off by a crash; a reply past the gateway's message
 * limit (several ids live, one here); files sent with send_to_thread; and a message typed delivery pasted (HYDRA_TYPED_DELIVERY_MODE).
 */
export type ChatResponse = {
  /** The work between the messages, oldest first. A running one's list is as of when the chat was read. */
  activity: Activity[]
  /** `key`: the page's, on a message the page sent since the daemon started. */
  messages: (ChatMessage & { key?: string })[]
  /** How the thread's sessions ended, to be shown among the messages by `at`. */
  notices: { id: string; at: string; text: string; /** The session it says ended, by id: absent where a later one took up its conversation, whose words go on. */ ended?: string; /** A question's card that has closed: what was asked, and what came of it. */ card?: true; /** The first line of a fork: where it came from. */ fork?: { name: string; thread: string; at: string } }[]
  /** The session whose turn an Interrupt would end now. */
  working?: string
  /**
   * A running session's turn ended at `at`: absent while it works, and where nothing can say. `errorAt`: when the turn that ended on
   * `error` did, which a later turn's end leaves behind.
   */
  stopped?: { at: string; error?: StopError; errorAt?: string }
  /** A running session is on another model than the one asked for. */
  otherModel?: { asked: string; running: string }
  /** The thread's soonest pending `wait_for` reminder (epoch ms and operator-facing reason). */
  wait?: Pick<Wait, 'at' | 'why'>
  /** Messages and notices a run's end removed: a page that was away drops what it still holds of them. */
  struck?: string[]
  /**
   * No session is running here, and writing tries to bring it back, which can take tens of seconds; when it can't, the send is refused with
   * the reason. A `reread` says when a session comes or goes, not when a wait after failed starts begins or ends.
   */
  ended?: true
  /** Older timeline items (messages + activity + notices) before `cursor.from` not yet sent; absent/0 when all history is loaded. */
  more?: number
  /** What to ask the next read with (query parameters of the same names), so it brings only what changed. */
  cursor?: ChatCursor
  incremental?: never
}
/** Answer to `GET /api/chats/:thread?before=<id>&limit=<n>`: an older history slice strictly before `<id>`. */
export type ChatPageResponse = Pick<ChatResponse, 'messages' | 'notices' | 'activity'> & { more: number }
/** The answer to a read with a cursor whose `prefix` still holds: `messages` and `activity` are only what follows it, everything else is whole. */
export type ChatDelta = Omit<ChatResponse, 'incremental'> & { cursor: ChatCursor; incremental: true }
/** `after` and `afterAct`: the last message and stretch of work a delta may leave out ('' for none). `prefix`: a hash of all up to them.
 *  `rev`: a hash of the whole answer, which answers 304 while it holds. `from`: oldest message ID of a windowed chat; absent from index 0. */
export type ChatCursor = { after: string; afterAct: string; prefix: string; rev: string; from?: string }
/** How many of a list reach the one a cursor names: none for ''. Both sides of a delta count with it. */
export const through = (list: readonly { id: string }[], id: string): number => list.findIndex(e => e.id === id) + 1
/** A stretch of work between two messages of the chat. */
export type Activity = {
  /** Stable: the same stretch read again has the same id. */
  id: string
  from: string; to: string     // ISO 8601: its first and last log line
  /** Time worked, the waits between turns left out, so it can be less than `to - from`. For a running one, as of `to`: the page adds `now - to`. */
  ms: number
  /** Oldest first, at most 40. `more`: how many were left out. */
  did: string[]
  more?: number
  /** The turn is still going. */
  running?: true
  /** On a running one, the step it is on, listed in `did` or not. */
  now?: string
}
/** POST /api/chats/:thread/files?name=..., the file itself as application/octet-stream, at most 25 MB: saved until a message names it by this id.
 *  GET /api/chats/:thread/files/:message/:index answers one of a message's `files`: a picture to show, anything else to download. */
export type UploadResponse = { id: string }
/** POST /api/transcribe?type=<audio-mime>[&hints=a,b], raw audio as application/octet-stream (at most min(25 MB, HYDRA_TRANSCRIBE_MAX_BYTES);
 *  bodies above 25 MB hit Bun's bare empty 413 with no JSON or CORS headers).
 *  Hint order: query `hints`, then `[voice].hints`, then this hydra's active session names.
 *  Errors: 400 bad MIME/empty, 403 CSRF, 409 gateway off, 411 missing content-length, 413 too large, 502 upstream, 503 unconfigured. */
export const MAX_VOICE_HINTS = 50, MAX_VOICE_HINT_CHARS = 60
export type TranscribeResponse = { text: string }
/** Characters. */
export const MAX_DIAGRAM = 50_000
/** POST /api/mermaid draws a diagram's source in a theme's colours. 400: not a source or too long a one; 422: one that cannot be drawn whole. `theme`: dark when absent. */
export type MermaidRequest = { source: string; theme?: 'light' | 'dark' }
export type MermaidResponse = { svg: string }
/**
 * POST /api/chats/:thread/messages. `key` is the page's own: the same key again to that chat sends nothing and returns the first id.
 * `files`: uploads by id, and `text` may then be empty. `session`: the one running in the chat when it was written, or `crashed`, the one that had crashed there, which it brings back. `asks`: the
 * questions it was written under. Sent only while both still hold. `after`: the key of an earlier message written under the same
 * questions: once that one went, it is what closed them, and this one still follows it. `about`: the one question of several open that it
 * answers, which the session is told; not where the text is a command.
 */
export type PostRequest = { key: string; text: string; files?: string[]; session?: WrittenTo; asks?: string[]; about?: string; after?: string }
/** An answer as its session reads it, where it has more than one question open. */
export const answerTo = (ask: string, words: string): string => `You asked "${ask}" I say: ${words}`
export type WrittenTo = string | { crashed: string }
export type PostResponse = { id: string }
export type SentFrom = 'phone' | 'computer'
/** POST /api/sessions/:sessionId/fix. `shown`: the status the page showed, so a session that has moved on is left alone. 200 {} when started. */
export type FixRequest = { shown: string }
/** GET /api/ended?q=...: ended sessions of the last 30 days whose name or description holds `q`, newest first, at most 50. */
export type EndedResponse = { sessions: { name: string; emoji: string; description: string; thread: string; endedAt: string }[] }
/** A PR as GitHub had it when hydra asked (`at`). `sha`: its head commit. `open`: review threads not resolved. `about`: the first lines of its description. */
export type PrFacts = {
  /** When hydra asked GitHub, ms. Another computer in the switch, on an older build, sends none. */
  at?: number
  url: string; repo: string; number: number; title: string; sha: string; /** The branch it merges into, and the repo's default one. */ base: string; mainBranch: string; state: 'OPEN' | 'MERGED' | 'CLOSED'; draft: boolean; /** Absent while GitHub is still working it out. */ conflict?: boolean
  checks: { name: string; state: 'passed' | 'running' | 'failed' }[]; failed: boolean; open: number; additions: number; deletions: number; files: number; about: string; /** Past what was read: more than 100 threads or checks, or checks GitHub would not give. */ moreThreads?: true; checksUnread?: true
}
/** A merge a chat's session asks for. `need` names it and its PR; `url` is the PR; `words`: what the ask says; `ask`: the board's line that asks it, where one does. */
export type MergeAsk = { thread: string; need: string; url: string; words: string; ask?: string }
/** One merge asked of the operator. `need`: what names the question, sent back to merge. */
export type MergeCard = { need: string; /** The head when the session asked, where hydra saw it then. */ asked?: string } & (PrFacts | { url: string; error: string })
/** GET /api/chats/:thread/merge: asked only while the question is on screen. */
export type MergeResponse = { merges: MergeCard[] }
/** `at`: when Linear last said so (ms); `status` is no fresher than that. */
export type Ticket = { key: string; title: string; url: string; status?: string; at: number }
/** The last thing said in a Slack thread, when (ms), and the people heard there. */
export type Talk = { who: string; text: string; at: number; people: string[] }
/** GET /api/chats/:thread/panel: read when the panel opens and when the board changes. 404 { error } with no running session. */
export type PanelResponse = {
  /** The thread's checklist, and when the session last sent it (ms). */
  plan?: { steps: PlanStep[]; count: string; at: number }
  /** When this chat's first session started; ms. */
  startedAt: number
  /** The launch model, unless the engine reports an override (alias, or known-prefix raw id); absent when unknown. */
  model?: string
  /** Percent of its memory used; absent when hydra can't tell. */
  memory?: number
  /** `state` is hydra's last known one, such as "checks passed". Absent when hydra has none: never guess. */
  links: { title: string; url: string; repo?: string; state?: string }[]
  /** Linear tickets the chat's sessions looked up, newest first. */
  tickets?: Ticket[]
  /** Slack threads the running session is having. No `url` while Slack isn't connected. */
  threads?: (Talk & { place: string; url?: string })[]
  /** What the chat's sessions said they were working on, oldest first, each from when it was first said (ms). A record, not a plan. `now`: the running session is on it. */
  steps: { text: string; at: number; now?: true }[]
  /** What the running session said comes next, and whose turn that is; no holder once the operator has answered it. */
  next?: { text: string; holder?: OverviewHolder }
}
/** GET /api/chats/:thread/screen: the terminal as it is now, ANSI colour codes included. 404 { error } with no running session, 503 { error, terminals? } when its terminal cannot be read. */
/**
 * `session`: the one whose terminal this is: the chat's own (a guest's while the chat has none), or with `?session=` that of one in `terminals`; 404 once it has ended.
 * `terminals`: the chat's own session and its guests, such as a review's critic; absent with no guest, and from a hydra on an older build.
 */
export type ScreenResponse = { text: string; session: string; terminals?: TerminalRef[] }
/** `blocked`: a dialog or a permission prompt holds it. */
export type TerminalRef = { id: string; name: string; emoji: string; role: 'owner' | 'guest'; blocked?: true }
/** POST /api/chats/:thread/keys: text typed as is, or one named key, into the session whose screen the page showed. 200 {} or 409 { error }. */
export type KeyName = 'Up' | 'Down' | 'Left' | 'Right' | 'Enter' | 'Escape' | 'Tab' | 'Backspace'
/** `times`: the named key pressed that many times at once, 1 to MAX_PRESSES (a held key). */
export type KeysRequest = { session: string } & ({ text: string } | { key: KeyName; times?: number })
/** GET /api/decisions: newest first. `hit`: whether the session's guess held; only where a decision card recorded one, as the rules are. */
export type DecisionsResponse = {
  calls: { id: string; thread: string; session: string; emoji: string; question: string; answer: string; at: string; hit?: boolean }[]
  rules: { text: string; file?: string; uses: number }[]
}
export type Card = { id: string; question: string; /** The session's lines on it, one a line. */ context?: string; options: { choice: string; label: string; pick?: true }[] }
/** POST /api/chats/:thread/act: `{ key, act }`, something tapped. 200 {} or 409 { error }; the same key again does nothing more. */
export type Act = { kind: 'answer'; id: string; choice: string } | { kind: 'merge'; need: string; /** The ask itself (shared/items.ts), in place of `need`. */ askId?: string; /** As shown: a retargeted or pushed PR is refused. */ sha: string; base: string; url: string; /** As the card showed them: worse by the tap is refused. */ failed: boolean; open: number }

/** What the operator put off or muted, by chat. `later`: a question's words, and until when (ms). `muted`: until when, null until turned on. */
export type Quiet = { later: Record<string, Record<string, number>>; muted: Record<string, number | null>; /** Reminders cleared one by one: when (ms), by chat, session and question. */ done?: Record<string, Record<string, Record<string, number>>> }
/** An overview item as the page showed it: its session, its key and its words. */
export type ShownItem = { session: string; key: string; ask: string }
/** POST /api/quiet. A `later` time not ahead brings the questions back; `done` clears what waits there, or only `asks`, sending nothing. `items`: the overview items the page showed, the only ones cleared with the rest; an older page sends none. */
export type QuietRequest = { thread: string } & ({ kind: 'later'; asks: string[]; until: number } | { kind: 'mute'; until: number | null } | { kind: 'unmute' } | { kind: 'done'; items?: ShownItem[] } | { kind: 'clear'; /** The session these reminders are of. */ session: string; /** These reminders. */ asks: [string, ...string[]]; /** They are the session's last: its turn closes, and nothing is recorded. */ last?: true; items?: ShownItem[] } | { /** Clears one item of the session's overview. */ kind: 'clear-item' } & ShownItem)

/**
 * GET /api/events, one per `data:` line. A message's id is the same here and in the chat, so the page keeps one of each. Nothing is kept: after a lost connection, read the board and the open chat again.
 * GET /api/here, and the stream: the app is on screen. `?behind`, on these and the board: it shows another hydra, so alerts from this one are still wanted.
 */
export type PageEvent =
  /** `data`: the board itself, without `page`. Absent (an older hydra, or a read that failed): ask for it. */
  | { type: 'board'; data?: BoardResponse }
  /** What is read or unsent changed: read it again (/api/reader). */
  | { type: 'reader' }
  /** Read this chat again: it has text that only its log holds. */
  | { type: 'reread'; thread: string }
  /** `key`: the page's, on a message the page sent. */
  | { type: 'message'; thread: string; message: ChatMessage; key?: string }
  /** Hydra's own words (handed off, crashed, an alert), not a session's. */
  | { type: 'notice'; thread: string; id: string; at: string; text: string }
  | { type: 'edit'; thread: string; id: string; text: string }
  | { type: 'delete'; thread: string; id: string }
