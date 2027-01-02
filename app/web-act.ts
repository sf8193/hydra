// The acts the page taps. An answer goes through decisionClick, as a button press on every platform does, so one handler closes a
// card; the page draws each card from the decision log, never from the post.

import { STATE_DIR } from '../infra/config.js'
import { closedLine, decisionOf, isAnswer, LETTERS, NONE, openCards, readLog, type Answer, type Asked, type Closed } from '../infra/decision-log.js'
import { decisionsEnabled } from '../infra/hydra-config.js'
import type { Act, Card, ChatResponse } from '../shared/web-api.js'
import { answeredLater } from '../infra/web-quiet.js'
import { decisionClick, optionOf } from './decisions.js'
import { mergeAct, type MergeDeps } from './web-merge.js'

/** Each chat's open cards, oldest first. */
export function openCardsByThread(stateDir = STATE_DIR): Record<string, Card[]> {
  const out: Record<string, Card[]> = {}
  if (!decisionsEnabled()) return out
  for (const a of openCards(stateDir)) (out[a.thread] ??= []).push({ id: a.id, question: a.question, ...(a.context && { context: a.context }), options: a.options.map((label, i) => ({ choice: LETTERS[i]!, label, ...(LETTERS[i] === a.pick && { pick: true as const }) })) })
  return out
}

const UNANSWERED: Record<Exclude<Closed['how'], Answer['how']>, string> = {
  expired: 'expired unanswered',
  voided: 'the session withdrew the question',
  withdrawn: 'withdrawn',
  override: 'overridden',
}
const outcome = (a: Asked, c: Closed): string =>
  !isAnswer(c) ? UNANSWERED[c.how] : c.choice === NONE ? c.evidence.text : optionOf(a, c.choice)

/** One line for each card of the chat that has closed, among its messages by when it did. */
export function cardLines(thread: string, stateDir = STATE_DIR): ChatResponse['notices'] {
  const log = readLog(stateDir)
  return log.flatMap(a => {
    if (a.event !== 'asked' || a.thread !== thread) return []
    const c = closedLine(log, a.id)
    return c ? [{ id: `card-${a.id}`, at: c.at, text: `${a.question} → ${outcome(a, c)}`, card: true as const }] : []
  })
}

/** Resolves once the answer is recorded, not when the session has been told: undefined, or why it was not. */
function answer(thread: string, { id, choice }: Extract<Act, { kind: 'answer' }>, operator: string, stateDir: string): Promise<string | undefined> {
  const log = readLog(stateDir)
  if (decisionOf(log, id)?.thread !== thread) return Promise.resolve('that question is not in this chat')
  const closed = closedLine(log, id)
  // The same tap again, its first answer lost on the way: what it did stands.
  if (closed?.how === 'tap' && closed.choice === choice && closed.by === operator) return Promise.resolve(undefined)
  return new Promise(resolve => {
    void decisionClick({
      userId: operator, customId: `decision:${id}:${choice}`, messageContent: '',
      // The page draws the card from the log, so there is no posted text for anyone to have edited.
      edited: async () => false,
      // With buttons it is the closed card offering its "why" row, which the page leaves out; without, it is a refusal.
      respond: async (text, buttons) => resolve(buttons ? undefined : text),
      clearButtons: async () => resolve(undefined),
    }, stateDir).then(() => resolve('hydra could not record it'))
  })
}

/** Does what was tapped: undefined when done, else why not. */
export function actOn(thread: string, act: Act, operator: string, merging: MergeDeps, stateDir = STATE_DIR): Promise<string | undefined> {
  switch (act.kind) {
    case 'answer': return answer(thread, act, operator, stateDir).then(why => { if (why === undefined) answeredLater(thread); return why })
    case 'merge': return mergeAct(thread, act, merging)
  }
}

/** A request body as an act and its key, or undefined. */
export function actRequest(body: unknown): { key: string; act: Act } | undefined {
  const { key, act } = (body ?? {}) as { key?: unknown; act?: Partial<Record<string, unknown>> }
  if (typeof key !== 'string' || !key) return undefined
  if (act?.kind === 'merge') {
    const { need, askId, sha, base, url, failed, open } = act
    if (askId !== undefined && !(typeof askId === 'string' && /^a-[0-9a-f]+$/.test(askId))) return undefined
    return typeof need === 'string' && typeof sha === 'string' && /^[0-9a-f]{40,64}$/.test(sha) && typeof base === 'string' && typeof url === 'string' && typeof failed === 'boolean' && typeof open === 'number' ? { key, act: { kind: 'merge', need, ...(askId && { askId }), sha, base, url, failed, open } } : undefined
  }
  if (act?.kind !== 'answer' || typeof act.id !== 'string' || typeof act.choice !== 'string') return undefined
  const choice = LETTERS.find(l => l === act.choice)
  return choice && /^[\w-]+$/.test(act.id) ? { key, act: { kind: 'answer', id: act.id, choice } } : undefined
}
