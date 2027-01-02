// What makes a message or a tap from the page count once, and a message go only to what it was written for. The page may hold a message for
// hours, and send it again.

import { answeredLater } from '../infra/web-quiet.js'
import { existsSync, readFileSync } from 'fs'
import type { PageLink } from '../gateways/gateway.js'
import { atomicWriteFileSync } from '../infra/atomic-write.js'
import { areWaiting } from '../infra/web-files.js'
import { registry } from '../sessions/registry.js'
import { withTargetLock } from '../sessions/specialists.js'
import type { ChatMessage } from '../shared/chat-entry.js'
import { nowDate } from '../shared/clock.js'
import { CHAT_KEPT_DAYS } from '../shared/constants.js'
import { answerTo, type Act, type BoardResponse, type PostRequest, type SentFrom } from '../shared/web-api.js'
import { hydraAnswers, isTypedCommand } from './typed-commands.js'
import type { MergeDeps } from './web-merge.js'
import { boardOf } from '../web/board.js'

/** How many sends are remembered: far more than a page can hold unsent. */
const REMEMBERED = 500

/** The id of each message sent, by chat and key, kept on disk so a restart does not send one again. */
export function sentOnce(file: string) {
  let done: Map<string, string> = new Map()
  try { if (existsSync(file)) done = new Map(JSON.parse(readFileSync(file, 'utf8'))) } catch (err) {
    process.stderr.write(`daemon: web: the record of sent messages can't be read, so one could repeat: ${err}\n`)
  }
  return {
    get: (key: string) => done.get(key),
    put(key: string, id: string) {
      done.set(key, id)
      if (done.size > REMEMBERED) done.delete(done.keys().next().value!)
      try { atomicWriteFileSync(file, JSON.stringify([...done]), 0o600) } catch (err) {
        process.stderr.write(`daemon: web: the record of sent messages can't be saved: ${err}\n`)
      }
    },
  }
}

/** What hydra knows beside the board. */
type Lineage = {
  /** The agent's own conversation of a session: a resumed one keeps it, under a new session id. */
  conversationOf: (thread: string, session: string) => string | undefined
  /** Past the time a restart takes to bring sessions back. */
  settled: () => boolean
  /** The last session the chat had, running or not. */
  lastIn: (thread: string) => string | undefined
}

/** Why a message must no longer go, `later` when it can't be told yet, or nothing. `afterWent`: see PostRequest.after. */
export function overtaken(res: BoardResponse, thread: string, { session, asks }: Pick<PostRequest, 'session' | 'asks'>, { conversationOf, settled, lastIn }: Lineage, afterWent = false): { why: string } | 'later' | undefined {
  const board = boardOf(res), running = board.runningIn(thread)
  const to = typeof session === 'object' ? session.crashed : session
  if (to) {
    const was = conversationOf(thread, to)
    const same = (id: string | undefined) => id !== undefined && (id === to || (was !== undefined && conversationOf(thread, id) === was))
    // Still down with nobody after it: this message is what brings it back. Not told from the board, which drops a crash once it is seen.
    const revives = typeof session === 'object' && !running.length && same(lastIn(thread))
    if (!revives && !running.some(same)) {
      // A resumed session names its conversation only once it connects.
      const coming = running.some(id => res.starting.includes(id) && conversationOf(thread, id) === undefined)
      return coming || (!running.length && !settled()) ? 'later' : { why: 'the session it was written to has ended' }
    }
  }
  if (!asks?.length || afterWent) return undefined
  return board.stillOpen(thread, asks) ? undefined : { why: 'the question it answers is no longer open' }
}

export const UNHEARD = 'hydra is not taking messages: no web operator, or [gateways.web] is off'

/** Runs a request once a key: a repeat gets the first one's answer. `forget`: the answers after which the key may run again. */
export function oncePerKey<T>(forget: (answer: T) => boolean) {
  const runs = new Map<string, Promise<T>>()
  return async (key: string, run: () => Promise<T>): Promise<T> => {
    // Nothing is awaited between the read and the write, so two of one key cannot both run.
    let answer = runs.get(key)
    if (!answer) runs.set(key, answer = run())
    const got = await answer.catch(err => { runs.delete(key); throw err })
    if (forget(got)) runs.delete(key)
    return got
  }
}

type SendDeps = Lineage & {
  /** Where the sent ones are remembered. */
  sentFile: string
  board: () => Promise<BoardResponse>
  takes: (user: string) => boolean
  revive: (thread: string, user: string, text: string) => Promise<string | undefined>
  act: (thread: string, act: Act, user: string, merging: MergeDeps) => Promise<string | undefined>
}
/** `later`: sessions are still coming back, so it can't be told yet. */
type Outcome = { id: string } | { refused: string } | 'later'

/** What the page sends: each message and tap once a key, the messages of a chat in order, and what hydra remembers of them. */
export function webSends(page: PageLink, deps: SendDeps) {
  const done = sentOnce(deps.sentFile)
  // Always forgotten: a message that went is in `done`, and any other may be tried again.
  const sending = oncePerKey<Outcome>(() => true)
  // A tap that did its work is kept until hydra restarts.
  const acting = oncePerKey<string | undefined>(why => why !== undefined)
  // What the page sent, until a log holds it: a message waiting for a session, or taken by hydra as a command, is in none.
  // ponytail: in memory, so a restart shows a queued one only once it is delivered.
  const posted = new Map<string, Map<string, ChatMessage>>()
  const pending = (thread: string) => posted.get(thread) ?? posted.set(thread, new Map()).get(thread)!
  /** The page's key for each message it sent, by the message's id. */
  const keys = new Map<string, string>()
  /** Crashed session id → the session its first message brought back. Later messages for the crashed one go only there. */
  const broughtBack = new Map<string, string>()
  /** One at a time in a chat, so they go in order. Its own lock: the revive takes the thread's. */
  const inOrder = <T>(thread: string, run: () => Promise<T>) => withTargetLock(`web-send ${thread}`, run)

  async function deliver(thread: string, { key, text: typed, files = [], session: to, asks, about, after }: PostRequest, sentFrom: SentFrom, tapped?: (took: boolean) => void): Promise<Outcome> {
    try {
      const crashed = typeof to === 'object' ? to.crashed : undefined
      const session = crashed === undefined ? to : broughtBack.get(crashed) ?? to
      const stale = session || asks?.length ? overtaken(await deps.board(), thread, { session, asks }, deps, done.get(`${thread} ${after}`) !== undefined) : undefined
      if (stale) return stale === 'later' ? stale : { refused: stale.why }
      if (!areWaiting(files)) return { refused: `a file is no longer here: it was sent already, or attached over ${CHAT_KEPT_DAYS} days ago` }
      // Asked again here and before the post: the gateway may go off while this waits.
      if (!deps.takes(page.operator())) return { refused: UNHEARD }
      const refused = await deps.revive(thread, page.operator(), typed)
      if (refused !== undefined) return { refused }
      const revived = registry.getByThread(thread)
      if (crashed !== undefined && revived && revived !== crashed && !broughtBack.has(crashed)) broughtBack.set(crashed, revived)
      if (!deps.takes(page.operator())) return { refused: UNHEARD }
      const text = about && !isTypedCommand(typed, { liveThread: !!revived }) ? answerTo(about, typed) : typed
      const command = hydraAnswers(text, { liveThread: !!revived }) || undefined
      const id = page.post(thread, text, key, sentFrom, files, { command, tapped })
      answeredLater(thread)
      // Before the next of this chat is checked, which may name it.
      done.put(`${thread} ${key}`, id)
      keys.set(id, key)
      pending(thread).set(id, { id, at: nowDate().toISOString(), from: { who: 'operator' }, text, files: [], ...(command && { command }) })
      return { id }
    } catch (err) {
      process.stderr.write(`web server: a message to ${thread} was not sent: ${err instanceof Error ? err.stack : err}\n`)
      return { refused: err instanceof Error ? err.message : String(err) }
    }
  }

  /** Says something in a chat as the operator, once a key: what a tapped act tells the session. Whether the session took it. */
  async function say(thread: string, key: string, text: string, sentFrom: SentFrom): Promise<boolean> {
    const { promise: took, resolve } = Promise.withResolvers<boolean>()
    // Looked for inside the lock: two devices tapping at once tell it once.
    const said = await inOrder(thread, async (): Promise<Outcome> => done.get(`${thread} ${key}`) ? { id: '' } : deliver(thread, { key, text }, sentFrom, resolve))
    if (said === 'later' || 'refused' in said) throw new Error(said === 'later' ? 'sessions are still coming back' : said.refused)
    return !!said.id && took   // sent before and asked again: it was not taken then
  }

  return {
    /** Sends the page's message, or answers as its first try did. */
    async send(thread: string, message: PostRequest, sentFrom: SentFrom): Promise<Outcome> {
      const key = `${thread} ${message.key}`, before = done.get(key)
      return before ? { id: before } : sending(key, () => inOrder(thread, () => deliver(thread, message, sentFrom)))
    },
    /** Does what was tapped: undefined when done, else why not. */
    act: (thread: string, key: string, act: Act, sentFrom: SentFrom) => acting(`${thread} ${key}`, () => deps.act(thread, act, page.operator(), { board: deps.board, say: (to, sayKey, text) => say(to, sayKey, text, sentFrom) })),
    /** What the page sent to a chat that no log holds yet, by id. The chat reader takes out each one it finds in a log. */
    pending,
    /** Whether a message of this key went to the chat already. */
    went: (thread: string, key: string): boolean => done.get(`${thread} ${key}`) !== undefined,
    keyOf: (id: string) => keys.get(id),
  }
}
