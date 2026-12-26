// What the operator decided, put together when asked. A question a session asked and what was typed back: the progress log says
// which and when, the chat holds the words. A decision card, where one was posted, also holds the session's guess and its rule.

import { basename } from 'path'
import { readDayFiles } from '../infra/day-reads.js'
import { STATE_DIR } from '../infra/config.js'
import { answerOf, guessHeld, LETTERS, NONE, readLog, type Entry } from '../infra/decision-log.js'
import { readsAsChoice } from './progress.js'
import { emojiOfName } from '../sessions/anchor-state.js'
import { nowMs } from '../shared/clock.js'
import type { ChatMessage } from '../shared/chat-entry.js'
import { parseProgressEntry, progressLogDir, type ProgressEntry } from '../shared/progress-log.js'
import type { DecisionsResponse } from '../shared/web-api.js'

/** The most decisions the page shows: each one's chat is read. */
const SHOWN = 40
/** The log's time of an answer and the message's own time come from different clocks of the same moment. */
const SAME_MOMENT_MS = 10_000

type Call = DecisionsResponse['calls'][number]
type Asked = { session: string; thread: string; question: string; from: number; to: number }

/** Each "needs you" turn that asked a question or a choice and the operator ended by writing, newest first. */
function answered(entries: readonly ProgressEntry[]): Asked[] {
  const standing = new Map<string, { next?: string; since: number }>()
  const out: Asked[] = []
  for (const e of entries) {
    if (!e.turn) continue
    const was = standing.get(e.session_id), at = Date.parse(e.ts)
    if (e.answered) {
      // "Awaiting instructions" asks nothing, so what was typed next decided nothing.
      if (was?.next && readsAsChoice(was.next)) out.push({ session: e.session, thread: e.thread_id, question: was.next, from: was.since, to: at })
      // The same words asked again are not logged as a new move, so they stand.
      standing.set(e.session_id, { next: was?.next, since: at })
    } else standing.set(e.session_id, { next: typeof e.move?.to === 'string' ? e.move.to : was?.next, since: at })
  }
  return out.reverse()
}

/** How long a log may lag behind the answer it will hold. */
const LOG_LAG_MS = 60_000

/** `found`: each answer's words once read ('' for none), since reading a chat reads its logs whole. */
export function decisionsFrom(entries: readonly ProgressEntry[], cards: Entry[], chat: (thread: string) => readonly ChatMessage[], found = new Map<string, string>()): DecisionsResponse {
  const calls: Call[] = []
  const rules = new Map<string, DecisionsResponse['rules'][number]>()
  for (const d of cards) {
    if (d.event !== 'asked' && d.event !== 'acted') continue
    if (d.rule !== undefined) {
      const text = d.ruleLine ?? d.rule, seen = rules.get(text)
      rules.set(text, { text, ...(d.ruleFile && { file: basename(d.ruleFile) }), uses: (seen?.uses ?? 0) + 1 })
    }
    const answer = d.event === 'asked' ? answerOf(cards, d.id) : undefined
    if (d.event !== 'asked' || !answer) continue
    calls.push({
      id: d.id, thread: d.thread, session: d.session, emoji: emojiOfName(d.session), question: d.question, at: answer.evidence.at,
      answer: answer.choice === NONE ? answer.evidence.text : d.options[LETTERS.indexOf(answer.choice)] ?? answer.evidence.text,
      hit: guessHeld(cards, d),
    })
  }
  const carded = [...calls]
  const chats = new Map<string, readonly ChatMessage[]>()
  for (const a of answered(entries)) {
    if (calls.length >= SHOWN + carded.length) break
    // The card already says it, and says more.
    if (carded.some(c => c.thread === a.thread && Math.abs(Date.parse(c.at) - a.to) < SAME_MOMENT_MS)) continue
    const id = `${a.thread} ${a.to}`
    let text = found.get(id)
    if (text === undefined) {
      const messages = chats.get(a.thread) ?? chats.set(a.thread, chat(a.thread)).get(a.thread)!
      text = messages.findLast(m => {
        const at = Date.parse(m.at)
        return m.from.who === 'operator' && at >= a.from - SAME_MOMENT_MS && at <= a.to + SAME_MOMENT_MS
      })?.text ?? ''
      if (text || nowMs() - a.to > LOG_LAG_MS) found.set(id, text)
    }
    // With no words to show (the log is gone, or the answer was only files), it is left out rather than guessed.
    if (!text) continue
    calls.push({ id, thread: a.thread, session: a.session, emoji: emojiOfName(a.session), question: a.question, answer: text, at: new Date(a.to).toISOString() })
  }
  return { calls: calls.sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).slice(0, SHOWN), rules: [...rules.values()].sort((a, b) => b.uses - a.uses) }
}

// ponytail: kept until restart, one short string per answer; the first read after one still reads each chat.
const found = new Map<string, string>()

export function decisionsOf(chat: (thread: string) => readonly ChatMessage[]): DecisionsResponse {
  const entries = readDayFiles(progressLogDir(STATE_DIR), undefined, parseProgressEntry, e => !!e.turn, undefined)
  return decisionsFrom(entries, readLog(STATE_DIR), chat, found)
}
