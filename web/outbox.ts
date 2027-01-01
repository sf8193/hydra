// What this page sends one hydra: each message and each tap, from the press until hydra has it. It keeps their order, holds them with no
// signal, waits out Undo, and shares the list with the browser's other tabs. What each state means is store.ts's Outgoing.

import { useEffect, useRef } from 'preact/hooks'
import { nowMs } from '../shared/clock.js'
import type { Act, ChatResponse, PageEvent, PostResponse, SpawnResponse } from '../shared/web-api.js'
import type { Board } from './board.js'
import { Refused, Unreachable } from './call.js'
import { chatPath, type Hydra } from './hydra.js'
import { merged, mustWait } from './offline.js'
import { kept, settle, waits, type Outgoing } from './store.js'
import { useStored } from './stored.js'

/** How often a waiting message is tried, and how long one try is waited on: bringing a session back takes tens of seconds. */
export const WAITING_MS = 5000
const SEND_MS = 60_000
/** How long a tap can be taken back. */
export const UNDO_MS = 3000

/** Not randomUUID: that exists only on https or localhost, and a phone reaches this page by name. */
export const newKey = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('')

/** Written under exactly these questions. */
const sameAsks = (o: Outgoing, asks: string[]) => !o.act && o.asks?.join('\n') === asks.join('\n')

/** What hydra said that settles something here: it answers again, an event, a chat's messages as read, or the board as read. */
export type Heard = { up: true } | { event: PageEvent } | { messages: ChatResponse['messages']; /** See sentIn. */ sent: ReadonlySet<string>; /** True when older history was omitted from `messages`. */ windowed?: boolean } | { board: Board }

/** `reread`: reads the board again, and this chat if it is on screen. */
export function useOutbox({ call, key: keyOf }: Hydra, reread: (thread?: string) => void) {
  const [all, setAll] = useStored<Outgoing[]>(keyOf('outbox'), [], kept, () => localStorage)
  const now = useRef(all)
  now.current = all

  /** What followed one that will not go now follows what that one followed: hydra forgives a closed question only for one that went. */
  const unchain = (list: Outgoing[], gone: Outgoing) => gone.after ? list.map(o => o.after === gone.key ? { ...o, after: gone.after } : o) : list
  /** Kept at once too, for the send loop's next message. */
  const change = (make: (list: Outgoing[]) => Outgoing[]) => setAll(list => now.current = make(list))

  /** False: hydra could not be reached, and it waits. */
  const post = (out: Outgoing): Promise<boolean> => {
    const set = (next: Partial<Outgoing>) => setAll(all => all.map(o => o.key === out.key ? { ...o, ...next } : o))
    set({ state: 'sending', error: undefined, at: nowMs() })
    const { act } = out
    // Surely not sent, so it can be said: past this, a lost answer leaves a merge unknown.
    if (act && !waits(act) && !navigator.onLine) { set({ state: 'failed', error: 'Not merged: no signal' }); return Promise.resolve(false) }
    if (act) return call<object>(chatPath(out.thread, '/act'), { key: out.key, act }, AbortSignal.timeout(SEND_MS)).then(
      () => { set({ state: 'sent' }); reread(out.thread); setTimeout(pump); return true },
      (err: Error) => {
        // Sent again with its key, an act is done once, so a lost answer is as good as no signal.
        const later = !(err instanceof Refused) && waits(act)
        set({ state: later ? 'waiting' : err instanceof Refused ? 'failed' : 'unsure', error: err.message })
        // What was tapped may have closed meanwhile.
        if (err instanceof Refused) reread(out.thread)
        return !later
      })
    const { key, text, session, asks, about, after } = out
    const files = out.files?.map(f => f.id)
    return call<PostResponse>(chatPath(out.thread, '/messages'), { key, text, files, session, asks, about, after }, AbortSignal.timeout(SEND_MS)).then(
      // What waited behind it goes now.
      // One that was not going out as it was written (it waited, or was tried again) may have had no echo, so its chat is read.
      ({ id }) => { set({ state: 'sent', id }); if (out.state !== 'sending') reread(out.thread); setTimeout(pump); return true },
      (err: Error) => {
        // One from the menu never goes by itself later: by then the chat may hold another session.
        const later = err instanceof Unreachable && !out.command
        const refused = err instanceof Refused || (out.command && err instanceof Unreachable && err.unsent)
        // Not over an echo that already said it arrived.
        change(all => (refused ? unchain(all, out) : all).map(o => o.key === key && o.state !== 'sent' ? { ...o, state: refused ? 'failed' : later ? 'waiting' : 'unsure', error: err.message } : o))
        return !later
      })
  }

  /** Sends what waits, one loop a chat, in the order written: one still out, or that cannot go, holds back only its own chat. */
  const pumping = useRef(new Set<string>())
  const pump = () => {
    const waiting = () => now.current.filter(o => o.state === 'waiting')
    for (const thread of new Set(waiting().map(o => o.thread))) {
      if (pumping.current.has(thread) || now.current.some(o => o.thread === thread && o.state === 'sending')) continue
      pumping.current.add(thread)
      void (async () => {
        // One cancelled meanwhile is not sent.
        for (const { key } of waiting().filter(o => o.thread === thread)) {
          const out = waiting().find(o => o.key === key)
          if (out && !await post(out)) break
        }
        pumping.current.delete(thread)
      })()
    }
  }
  const waiting = all.some(o => o.state === 'waiting')
  useEffect(() => {
    if (!waiting) return
    const again = setInterval(pump, WAITING_MS)
    return () => clearInterval(again)
  }, [waiting])

  /** Sends the taps still in their Undo that `due` picks. */
  const release = (due: (o: Outgoing) => boolean) => now.current.filter(o => o.state === 'held' && due(o)).forEach(o => void post(o))
  const next = Math.min(...all.filter(o => o.state === 'held').map(o => o.goAt!))
  useEffect(() => {
    if (next === Infinity) return
    const wait = setTimeout(() => release(o => o.goAt! <= next), Math.max(0, next - nowMs()))
    return () => clearTimeout(wait)
  }, [next])
  // Undo is for a slip while looking: a page put away, or left, sends at once.
  useEffect(() => {
    const away = () => { if (document.hidden) release(() => true) }
    document.addEventListener('visibilitychange', away)
    return () => { document.removeEventListener('visibilitychange', away); release(() => true) }
  }, [])

  useEffect(() => {
    const other = (e: StorageEvent) => { if (e.key === keyOf('outbox')) setAll(all => merged(all, JSON.parse(e.oldValue ?? '[]'), JSON.parse(e.newValue ?? '[]'))) }
    addEventListener('storage', other)
    return () => removeEventListener('storage', other)
  }, [])

  return {
    all,
    /** Sends a message, behind whatever of its chat has not arrived yet, so they arrive in the order written. */
    send(thread: string, text: string, { session, asks, about, card, command, files }: Pick<Outgoing, 'session' | 'asks' | 'about' | 'card' | 'command' | 'files'>) {
      const behind = !command && mustWait(all, thread)
      const before = asks?.length ? all.findLast(o => o.thread === thread && o.state !== 'failed' && sameAsks(o, asks)) : undefined
      const out: Outgoing = { key: newKey(), thread, text, state: behind ? 'waiting' : 'sending', asks, about, card, command, files, after: before?.key, session }
      setAll(all => [...all, out])
      if (!behind) void post(out)
    },
    /** Holds a tapped act for its Undo, then sends it. `asks`: the questions it answers. */
    tap: (thread: string, label: string, act: Act, asks: string[]) => setAll(all => [
      // An earlier row of the same PR would stay saying "not merged" beside what this one does.
      ...all.filter(o => !(act.kind === 'merge' && o.act?.kind === 'merge' && o.act.url === act.url)), { key: newKey(), at: nowMs(), thread, text: label, act, asks, state: 'held', goAt: nowMs() + UNDO_MS }]),
    /** The newest send under exactly these questions and this card, one that failed too. */
    lastFor: (thread: string, asks: string[], card?: string) => all.findLast(o => o.thread === thread && o.card === card && sameAsks(o, asks)),
    retry: (o: Outgoing) => void post(o),
    /** The sends of a chat marked sent by now: asked as a read of it begins. */
    sentIn: (thread: string) => new Set(now.current.filter(o => o.thread === thread && o.state === 'sent').map(o => o.key)),
    /** Takes it off the list: an Undo, a Cancel or a Dismiss. */
    dismiss(o: Outgoing) {
      change(all => unchain(all, o).filter(x => x.key !== o.key))
      // Hydra may hold a tap whose answer was lost, so the page reads what stands.
      if (o.act && o.state !== 'held') reread()
    },
    heard(what: Heard) {
      if ('up' in what) return pump()
      // Hydra's history names the sends it holds, which settles those whose answer never came.
      if ('messages' in what) return setAll(all => settle(all, what.messages, what.sent, what.windowed))
      if ('event' in what) {
        const { event } = what
        // Hydra has it, whether or not the answer to the send ever arrives.
        if (event.type === 'message' && event.key) setAll(all => all.map(o => o.key === event.key ? { ...o, state: 'sent', id: event.message.id } : o))
        return
      }
      // A sent message whose questions the board no longer lists stops standing for them: the same words asked again are a new question.
      const closed = (o: Outgoing) => o.state === 'sent' && !!o.asks?.length && !what.board.stillOpen(o.thread, o.asks)
      setAll(all => all.some(closed) ? all.map(o => closed(o) ? { ...o, asks: undefined, card: undefined } : o) : all)
    },
  }
}

/** Starts a session on a topic: its chat, or why it did not. A topic whose start got no answer keeps its key, so trying it again starts no second one. */
export function useStart({ call }: Hydra) {
  const keys = useRef(new Map<string, string>())
  return async (topic: string, files: readonly string[] = []): Promise<{ thread: string } | { error: string }> => {
    // The same words with other files are another start.
    const asked = [topic, ...files].join('\n')
    const key = keys.current.get(asked) ?? newKey()
    keys.current.set(asked, key)
    try {
      const { threadId } = await call<SpawnResponse>('/api/sessions', { topic, key, ...(files.length > 0 && { files }) })
      keys.current.delete(asked)
      return { thread: threadId }
    } catch (err) {
      if (!(err instanceof Refused)) return { error: "Couldn't confirm it started. Press Enter to try again." }
      // A refusal is the key's answer for good, so the next try takes a new one.
      keys.current.delete(asked)
      return { error: err.message }
    }
  }
}
