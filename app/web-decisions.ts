// What the operator was asked and wrote back, put together when asked: the progress log's answered lines say what was asked and
// when, the chat holds the words. A decision card, where one was posted, also holds the session's guess and its rule.

import { basename } from 'path'
import { readDayFiles } from '../infra/day-reads.js'
import { STATE_DIR } from '../infra/config.js'
import { answerOf, guessHeld, LETTERS, readLog, type Entry } from '../infra/decision-log.js'
import { emojiOfName } from '../sessions/anchor-state.js'
import type { ChatMessage } from '../shared/chat-entry.js'
import { readsAsChoice } from '../shared/items.js'
import { parseProgressEntry, progressLogDir, type ProgressEntry } from '../shared/progress-log.js'
import type { DecisionsResponse } from '../shared/web-api.js'

/** The most decisions shown, and answers looked for in chats. */
const SHOWN = 40

type Call = DecisionsResponse['calls'][number]

/** Each answered line whose ask was a question or a choice, newest first. "Awaiting instructions" asks nothing. */
const answered = (entries: readonly ProgressEntry[]) => entries.flatMap(e => {
  const question = e.asks?.filter(readsAsChoice).join('\n')
  return question && e.message ? [{ id: `${e.thread_id} ${Date.parse(e.ts)}${e.turn ? '' : ` ${e.key}`}`, session: e.session, thread: e.thread_id, question, message: e.message, askedAt: e.askedAt ?? Date.parse(e.ts), to: Date.parse(e.ts) }] : []
}).reverse().slice(0, SHOWN)

/** `found`: each answer's words by message id once read, since reading a chat reads its logs whole. */
export async function decisionsFrom(entries: readonly ProgressEntry[], cards: Entry[], chat: (thread: string) => readonly ChatMessage[], found = new Map<string, string>()): Promise<DecisionsResponse> {
  const calls: Call[] = []
  const rules = new Map<string, DecisionsResponse['rules'][number]>()
  /** The messages a card already shows, with more. */
  const carded = new Set<string>()
  /** A tap can leave the turn standing, so the next message would look like a second answer. */
  const taps: { thread: string; at: number }[] = []
  for (const d of cards) {
    if (d.event !== 'asked' && d.event !== 'acted') continue
    const answer = d.event === 'asked' ? answerOf(cards, d.id) : undefined
    // Acted on: an act inside its rule, or an answered ask, with the rule found in a rules file.
    if (d.ruleLine && (d.event === 'acted' ? !d.breach : guessHeld(cards, d))) {
      rules.set(d.ruleLine, { text: d.ruleLine, ...(d.ruleFile && { file: basename(d.ruleFile) }), uses: (rules.get(d.ruleLine)?.uses ?? 0) + 1 })
    }
    if (d.event !== 'asked' || !answer) continue
    if (answer.how === 'tap') taps.push({ thread: d.thread, at: Date.parse(answer.evidence.at) })
    // A typed answer's letter is the session's reading of it, so the words are shown.
    const words = answer.how === 'typed' ? answer.evidence.text : d.options[LETTERS.indexOf(answer.choice)]
    if (!words) continue
    if ('operatorMessageId' in answer.evidence) carded.add(answer.evidence.operatorMessageId)
    calls.push({
      id: d.id, thread: d.thread, session: d.session, emoji: emojiOfName(d.session), question: d.question, at: answer.evidence.at,
      answer: words,
      hit: guessHeld(cards, d),
    })
  }
  const chats = new Map<string, readonly ChatMessage[]>()
  for (const a of answered(entries)) {
    if (carded.has(a.message) || taps.some(t => t.thread === a.thread && t.at >= a.askedAt && t.at <= a.to)) continue
    let text = found.get(a.message)
    if (text === undefined) {
      if (!chats.has(a.thread)) {
        chats.set(a.thread, chat(a.thread))
        // A read is synchronous and can be large: let the daemon answer others between two.
        await new Promise(resolve => setImmediate(resolve))
      }
      text = chats.get(a.thread)!.find(m => m.from.who === 'operator' && m.id === a.message)?.text
      // Only words found are kept: a log can take minutes to write a message sent mid-turn.
      if (text) found.set(a.message, text)
    }
    // With no words to show (the log is gone, or the answer was only files), it is left out rather than guessed.
    if (!text) continue
    calls.push({ id: a.id, thread: a.thread, session: a.session, emoji: emojiOfName(a.session), question: a.question, answer: text, at: new Date(a.to).toISOString() })
  }
  return { calls: calls.sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).slice(0, SHOWN), rules: [...rules.values()].sort((a, b) => b.uses - a.uses) }
}

// ponytail: kept until restart, one short string per answer; the first read after one still reads each chat.
const found = new Map<string, string>()

export function decisionsOf(chat: (thread: string) => readonly ChatMessage[]): Promise<DecisionsResponse> {
  const entries = readDayFiles(progressLogDir(STATE_DIR), undefined, parseProgressEntry, e => !!e.asks, undefined)
  return decisionsFrom(entries, readLog(STATE_DIR), chat, found)
}
