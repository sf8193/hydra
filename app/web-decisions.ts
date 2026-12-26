// What the operator was asked and wrote back, put together when asked: the progress log's answered lines say what was asked and
// when, the chat holds the words. A decision card, where one was posted, also holds the session's guess and its rule.

import { basename } from 'path'
import { readDayFiles } from '../infra/day-reads.js'
import { STATE_DIR } from '../infra/config.js'
import { answerOf, guessHeld, LETTERS, readLog, type Entry } from '../infra/decision-log.js'
import { readsAsChoice } from './progress.js'
import { emojiOfName } from '../sessions/anchor-state.js'
import type { ChatMessage } from '../shared/chat-entry.js'
import { parseProgressEntry, progressLogDir, type ProgressEntry } from '../shared/progress-log.js'
import type { DecisionsResponse } from '../shared/web-api.js'

/** The most answers read from chats: each one's chat is read whole. */
const SHOWN = 40

/** How soon after the mark such a log writes the message. */
const LOGGED_AFTER_MS = 10_000

type Call = DecisionsResponse['calls'][number]
/** An answer's words as the chat holds them. */
type Said = { id: string; text: string }

/** Each answered line whose ask was a question or a choice, newest first. "Awaiting instructions" asks nothing. */
const answered = (entries: readonly ProgressEntry[]) => entries.flatMap(e => {
  const question = e.asks?.filter(readsAsChoice).join('\n')
  return question ? [{ session: e.session, thread: e.thread_id, question, message: e.message, byTime: e.byTime, from: e.since ?? 0, to: Date.parse(e.ts) }] : []
}).reverse().slice(0, SHOWN)

/** `found`: each answer's words once read, since reading a chat reads its logs whole. */
export async function decisionsFrom(entries: readonly ProgressEntry[], cards: Entry[], chat: (thread: string) => readonly ChatMessage[], found = new Map<string, Said>()): Promise<DecisionsResponse> {
  const calls: Call[] = []
  const rules = new Map<string, DecisionsResponse['rules'][number]>()
  /** The messages a card already shows, with more. */
  const carded = new Set<string>()
  for (const d of cards) {
    if (d.event !== 'asked' && d.event !== 'acted') continue
    const answer = d.event === 'asked' ? answerOf(cards, d.id) : undefined
    // Acted on: an act inside its rule, or an answered ask, with the rule found in a rules file.
    if (d.ruleLine && (d.event === 'acted' ? !d.breach : answer)) {
      rules.set(d.ruleLine, { text: d.ruleLine, ...(d.ruleFile && { file: basename(d.ruleFile) }), uses: (rules.get(d.ruleLine)?.uses ?? 0) + 1 })
    }
    if (d.event !== 'asked' || !answer) continue
    if ('operatorMessageId' in answer.evidence) carded.add(answer.evidence.operatorMessageId)
    // A typed answer's letter is the session's reading of it, so the words are shown.
    const words = answer.how === 'typed' ? answer.evidence.text : d.options[LETTERS.indexOf(answer.choice)]
    if (!words) continue
    calls.push({
      id: d.id, thread: d.thread, session: d.session, emoji: emojiOfName(d.session), question: d.question, at: answer.evidence.at,
      answer: words,
      hit: guessHeld(cards, d),
    })
  }
  const chats = new Map<string, readonly ChatMessage[]>()
  for (const a of answered(entries)) {
    const id = `${a.thread} ${a.to}`
    let said = found.get(id)
    if (said === undefined) {
      if (!chats.has(a.thread)) {
        chats.set(a.thread, chat(a.thread))
        // A read is synchronous and can be large: let the daemon answer others between two.
        await new Promise(resolve => setImmediate(resolve))
      }
      const mine = chats.get(a.thread)!.filter(m => m.from.who === 'operator')
      // By its id. Where a log has ids of its own (Codex), it is the message logged around the mark.
      const near = (m: ChatMessage, after: number) => Date.parse(m.at) >= a.from && Date.parse(m.at) <= a.to + after
      const last = mine.find(m => m.id === a.message)
        ?? (a.byTime ? mine.findLast(m => near(m, 0)) ?? mine.find(m => near(m, LOGGED_AFTER_MS)) : undefined)
      // Only words found are kept: a log can take minutes to write a message sent mid-turn.
      if (last?.text) found.set(id, said = { id: last.id, text: last.text })
    }
    // With no words to show (the log is gone, or the answer was only files), it is left out rather than guessed.
    if (!said || carded.has(said.id)) continue
    calls.push({ id, thread: a.thread, session: a.session, emoji: emojiOfName(a.session), question: a.question, answer: said.text, at: new Date(a.to).toISOString() })
  }
  return { calls: calls.sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).slice(0, SHOWN), rules: [...rules.values()].sort((a, b) => b.uses - a.uses) }
}

// ponytail: kept until restart, one short string per answer; the first read after one still reads each chat.
const found = new Map<string, Said>()

export function decisionsOf(chat: (thread: string) => readonly ChatMessage[]): Promise<DecisionsResponse> {
  const entries = readDayFiles(progressLogDir(STATE_DIR), undefined, parseProgressEntry, e => !!e.asks, undefined)
  return decisionsFrom(entries, readLog(STATE_DIR), chat, found)
}
