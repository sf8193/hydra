// What is read and typed and not sent, the same on all of the operator's devices: hydra holds it (shared/web-reader.ts). The browser's copy
// is for the first paint and no signal, and holds what hydra has not yet taken.
// A box with the cursor in it is not changed from here, with one exception: it has no words hydra hasn't taken, and hydra says its very
// words were sent or cleared elsewhere. Then it empties. Words typed and not yet taken stay, and stay the draft.

import { useEffect, useLayoutEffect, useState } from 'preact/hooks'
import { DAY_MS, KEEP_DAYS_DEFAULT } from '../shared/day-files.js'
import { nowMs } from '../shared/clock.js'
import type { Away } from '../shared/web-fleet.js'
import { readPast, withOpening, type Opened, type Reader, type ReaderResponse, type ReaderWrite, type Seen } from '../shared/web-reader.js'
import type { Hydra } from './hydra.js'
import { keep, recall } from './stored.js'

/** A pause this long after a key, or a new read mark, and hydra is told. */
const PAUSE_MS = 1500
/** Local storage is updated after a short typing pause, or at once on leave/send. */
const SAVE_EDITS_MS = 250
/** A request left unanswered this long is given up, so that what waits behind it is sent. */
const LATE_MS = 10_000
const store = () => localStorage
const random = () => Math.random().toString(36).slice(2)

/** A box's words where they are not hydra's: typed and not yet taken (`dirty`), or what a box being written in started from. */
type Edit = { text: string; base: number; dirty: boolean; id?: string; was?: string }
type Held = Reader & { now: number }

/** What this browser kept before hydra did, taken over once. */
function before(hydra: Hydra) {
  const edits: Record<string, Edit> = {}, seen: Record<string, Seen> = {}
  for (const [thread, d] of Object.entries(recall<Record<string, { text: string; at: number }>>(hydra.key('drafts'), store) ?? {}))
    if (d.text && nowMs() - d.at < KEEP_DAYS_DEFAULT * DAY_MS) edits[thread] = { text: d.text, base: 0, dirty: true, id: random() }
  const marks = hydra.key('seen.')
  for (const k of Object.keys(store())) if (k.startsWith(marks)) {
    const mark = recall<Seen>(k as typeof marks, store)
    if (mark) seen[k.slice(marks.length)] = mark
  }
  return { edits, seen, away: recall<Away>(hydra.key('away'), store) ?? undefined }
}

export function useReader(hydra: Hydra) {
  const [s] = useState(() => {
    const held = recall<Held>(hydra.key('reader'), store)
    const was = held ? undefined : before(hydra)
    if (was) {
      keep(hydra.key('reader.edits'), was.edits, store)
      keep(hydra.key('reader.seen'), was.seen, store)
      keep(hydra.key('reader'), { seen: {}, drafts: {}, now: 0 } satisfies Held, store)
    }
    const edits = recall<Record<string, Edit>>(hydra.key('reader.edits'), store) ?? {}
    return {
      held: held ?? { seen: {}, drafts: {}, now: 0 },
      edits,
      /** Last edit id this tab wrote to storage per thread, so settling never deletes another tab's draft. */
      storedIds: new Map(Object.entries(edits).flatMap(([t, e]) => e.dirty && e.id ? [[t, e.id] as const] : [])),
      /** Threads whose latest dirty edit has not yet been written to storage. */
      pendingEdits: new Set<string>(),
      saveTimer: undefined as ReturnType<typeof setTimeout> | undefined,
      /** Subscribers for one thread's draft text (inputs only, so typing never redraws App). */
      draftListeners: new Map<string, Set<() => void>>(),
      watchDraft: undefined as unknown as (thread: string, fn: () => void) => () => void,
      /** Read marks hydra has not taken. */
      unsent: recall<Record<string, Seen>>(hydra.key('reader.seen'), store) ?? {},
      had: was?.away,
      // Each load writes under its own name. Kept longer, a duplicated tab would share it and write over the first with no copy kept.
      by: random(),
      /** The write under way for a chat. */
      sending: new Map<string, Promise<void>>(),
      timers: {} as Record<string, ReturnType<typeof setTimeout>>,
    }
  })
  const [, set] = useState(0)
  const draw = () => set(n => n + 1)
  /** Read since the page was last shown, or tried to: until then a read mark here may be behind. */
  const [ready, setReady] = useState(false)

  // Over what is stored now, so another tab's chats stay.
  const keepOf = <T,>(name: 'reader.edits' | 'reader.seen', thread: string, value: T | undefined) => {
    const all = recall<Record<string, T>>(hydra.key(name), store) ?? {}
    if (value === undefined) delete all[thread]
    else all[thread] = value
    keep(hydra.key(name), all, store)
  }
  s.watchDraft ??= (thread, fn) => {
    let set = s.draftListeners.get(thread)
    if (!set) s.draftListeners.set(thread, set = new Set())
    set.add(fn)
    return () => { set!.delete(fn); if (!set!.size) s.draftListeners.delete(thread) }
  }
  const notifyDraft = (thread: string) => { for (const fn of s.draftListeners.get(thread) ?? []) fn() }
  const dropPending = (thread: string) => {
    if (s.pendingEdits.delete(thread) && !s.pendingEdits.size) { clearTimeout(s.saveTimer); s.saveTimer = undefined }
  }
  const flushEdits = (thread?: string) => {
    const list = (thread !== undefined ? (s.pendingEdits.has(thread) ? [thread] : []) : [...s.pendingEdits]).filter(t => s.edits[t]?.dirty)
    if (thread !== undefined) dropPending(thread)
    else { s.pendingEdits.clear(); clearTimeout(s.saveTimer); s.saveTimer = undefined }
    if (!list.length) return
    const all = recall<Record<string, Edit>>(hydra.key('reader.edits'), store) ?? {}
    for (const t of list) { all[t] = s.edits[t]!; s.storedIds.set(t, all[t].id!) }
    keep(hydra.key('reader.edits'), all, store)
  }
  const edit = (thread: string, next: Edit | undefined) => {
    const was = s.edits[thread], wasText = textOf(thread)
    if (next) s.edits[thread] = next
    else delete s.edits[thread]
    if (next?.dirty) {
      s.pendingEdits.add(thread)
      clearTimeout(s.saveTimer)
      s.saveTimer = setTimeout(() => flushEdits(), SAVE_EDITS_MS)
    } else {
      dropPending(thread)
      // Only what this tab itself stored is taken out: another may hold words for the same chat.
      const id = was?.dirty ? s.storedIds.get(thread) : undefined
      if (was?.dirty) s.storedIds.delete(thread)
      if (id && recall<Record<string, Edit>>(hydra.key('reader.edits'), store)?.[thread]?.id === id) keepOf('reader.edits', thread, undefined)
    }
    if (textOf(thread) !== wasText) notifyDraft(thread)
  }
  const take = (res: ReaderResponse) => {
    if (res.now < s.held.now) return
    const watched = [...s.draftListeners.keys()].map(t => [t, textOf(t)] as const)
    s.held = res
    keep(hydra.key('reader'), res, store)
    settle()
    for (const [t, was] of watched) if (textOf(t) !== was) notifyDraft(t)
    draw()
  }
  /**
   * After a read, each box against hydra's draft. Words hydra already holds are not written again. A box whose words were sent or cleared
   * since it started empties (above), and writes on the empty draft, or on its old base where a newer draft is there.
   */
  const settle = () => {
    for (const thread of Object.keys(s.edits)) {
      const held = s.held.drafts[thread]
      if (!held) continue
      let e = s.edits[thread]!
      // Hydra has these words as a draft of its own, though its answer never came.
      if (e.dirty && held.ids.includes(e.id!) && !held.others.includes(e.text)) {
        // Where they are still its draft, the box is up to it: an earlier sending of the same words is not this box's.
        edit(thread, writing() === thread ? { ...e, dirty: false, base: held.text === e.text ? held.rev : e.base } : undefined)
        if (!s.edits[thread]) continue
        e = s.edits[thread]!
      }
      // An emptied box is itself on its way, and would be settled again at every answer.
      if (!e.text) continue
      if (!e.dirty) {
        // Sent or cleared since the box started. Where hydra has a newer draft, what is typed here next still does not replace it unseen.
        if (e.text === held.was && held.wasAt! > e.base) edit(thread, { text: '', base: held.text ? e.base : held.rev, dirty: false })
      } else if (!held.text && e.base !== held.rev && writing() === thread && !document.hidden) {
        // Under a new id: hydra may have set these words aside already, and would ignore the same write again.
        edit(thread, { ...e, base: held.rev, id: random() })
        later(thread)
      }
    }
  }
  const write = (w: ReaderWrite) => hydra.call<ReaderResponse>('/api/reader', w, AbortSignal.timeout(LATE_MS)).then(res => { take(res); return res })
  /** The box, its buttons too, that an element is part of. */
  const boxOf = (el: EventTarget | null) => (el as Element | null)?.closest?.<HTMLElement>('[data-draft]') ?? null
  const writing = () => boxOf(document.activeElement)?.dataset.draft
  const revOf = (thread: string) => s.held.drafts[thread]?.rev ?? 0
  const textOf = (thread: string) => s.edits[thread]?.text ?? s.held.drafts[thread]?.text ?? ''

  /** One at a time for a chat; what is typed meanwhile goes after it. Nothing is lost to a failure: it stays and goes later. */
  const send = (thread: string) => {
    clearTimeout(s.timers[thread])
    flushEdits(thread)
    const sent = s.edits[thread]
    if (!sent?.dirty || s.sending.has(thread)) return
    s.sending.set(thread, write({ kind: 'draft', thread, text: sent.text, base: sent.base, by: s.by, id: sent.id!, was: sent.was }).then(res => {
      s.sending.delete(thread)
      const now = s.edits[thread]
      // Hydra may have kept another device's text: then what is typed next is still not written on top of it, which was never seen.
      const took = (res.drafts[thread]?.text ?? '') === sent.text, rev = res.drafts[thread]?.rev ?? 0
      if (now === sent) edit(thread, writing() === thread ? { text: sent.text, base: took ? rev : sent.base, dirty: false } : undefined)
      else if (now) {
        edit(thread, { ...now, base: took ? rev : now.base })
        // Typed meanwhile: after a pause, as any typing. Emptied meanwhile, or the page hidden: at once.
        if (now.text && !document.hidden) later(thread)
        else send(thread)
      }
    }, () => { s.sending.delete(thread) }))
  }
  const later = (thread: string) => {
    clearTimeout(s.timers[thread])
    s.timers[thread] = setTimeout(() => send(thread), PAUSE_MS)
  }
  const sendSeen = (thread: string) => {
    const seen = s.unsent[thread]
    if (seen) void write({ kind: 'seen', thread, seen }).then(() => { if (s.unsent[thread] === seen) { delete s.unsent[thread]; keepOf('reader.seen', thread, undefined) } }, () => {})
  }
  const flush = () => { flushEdits(); Object.keys(s.edits).forEach(send); Object.keys(s.unsent).forEach(sendSeen) }
  const read = () => void hydra.call<ReaderResponse>('/api/reader', undefined, AbortSignal.timeout(LATE_MS)).then(take, () => {}).then(() => setReady(true))
  /** Gives hydra what it has not taken, and reads what it holds. */
  const sync = () => { flush(); read() }
  // Set once: everything these read is in `s`.
  useEffect(() => {
    sync()
    const turned = () => { if (document.hidden) { setReady(false); flush() } else sync() }
    const leave = () => flushEdits()
    const focus = (e: FocusEvent) => {
      const thread = boxOf(e.target)?.dataset.draft
      for (const [other, was] of Object.entries(s.edits)) if (!was.dirty && other !== thread) edit(other, undefined)
      if (thread && !s.edits[thread]) edit(thread, { text: textOf(thread), base: revOf(thread), dirty: false })
    }
    const blur = (e: FocusEvent) => {
      const box = boxOf(e.target), thread = box?.dataset.draft
      if (!thread) return
      if (s.edits[thread]?.dirty) return send(thread)
      // Not left: the focus went to the box's own button, or to another app with the caret still there.
      if (box!.contains(e.relatedTarget as Node | null) || (!e.relatedTarget && document.activeElement === e.target)) return
      edit(thread, undefined)
    }
    document.addEventListener('visibilitychange', turned)
    addEventListener('pagehide', leave)
    addEventListener('beforeunload', leave)
    addEventListener('online', sync)
    document.addEventListener('focusin', focus)
    document.addEventListener('focusout', blur)
    return () => { flushEdits(); document.removeEventListener('visibilitychange', turned); removeEventListener('pagehide', leave); removeEventListener('beforeunload', leave); removeEventListener('online', sync); document.removeEventListener('focusin', focus); document.removeEventListener('focusout', blur) }
  }, [])

  const handle = {
    ready, sync, read, away: s.held.away,
    /** What the page says of itself for "Since you left". */
    said: (kind: 'here' | 'left' | 'got') => {
      // "Got it" clears the list with no signal too.
      if (kind === 'got' && s.held.away) { s.held = { ...s.held, away: { seen: s.held.away.seen } }; draw() }
      void write(kind === 'here' ? { kind, had: s.had } : { kind }).catch(() => {})
    },
    draft: textOf,
    openings: (): Opened => s.held.opened ?? {},
    /** Counted here at once. Told to hydra once: with no signal this opening is lost at the next read, and nothing waits on it. */
    opened: (thread: string) => {
      const was = s.held.opened ?? {}, next = withOpening(was, thread, nowMs())
      if (next !== was) {
        s.held = { ...s.held, opened: next }
        draw()
      }
      // Told even where this page's copy has it as the latest: that copy may be behind another device's.
      void write({ kind: 'opened', thread }).catch(() => {})
    },
    setDraft: (thread: string, text: string) => {
      const was = textOf(thread)
      const from = s.edits[thread], held = s.held.drafts[thread]?.text ?? ''
      // Typing into a box not yet typed in is written on what this page knows hydra holds, if that is nothing or the box's own words:
      // only another device's unseen words hold it to where it started.
      const base = !from || (!from.dirty && (!held || held === from.text)) ? revOf(thread) : from.base
      edit(thread, { text, base, dirty: true, id: random(), ...(!text && { was }) })
      // Emptied is sent, or meant to be gone: it goes at once (send flushes storage first).
      if (!text) send(thread)
      else later(thread)
    },
    /** The newest text another device's write replaced. */
    other: (thread: string) => s.held.drafts[thread]?.others.at(-1),
    use: async (thread: string, other: string) => {
      await s.sending.get(thread)
      clearTimeout(s.timers[thread])
      const was = s.edits[thread]
      await write({ kind: 'swap', thread, other, text: textOf(thread) }).then(res => {
        // Discarded on another device meanwhile, or typed on since: the box keeps its words.
        if (res.drafts[thread]?.text === other && s.edits[thread] === was) edit(thread, writing() === thread ? { text: other, base: revOf(thread), dirty: false } : undefined)
        else send(thread)
      }, () => send(thread))
    },
    discard: (thread: string, other: string) => void write({ kind: 'discard', thread, other }).catch(() => {}),
    seen: (thread: string): Seen | null => {
      const mine = s.unsent[thread], held = s.held.seen[thread]
      return mine && readPast(mine, held) ? mine : held ?? null
    },
    see: (thread: string, seen: Seen) => {
      const was = s.unsent[thread] ?? s.held.seen[thread]
      if (was && (was.at > seen.at || (was.at === seen.at && was.id === seen.id))) return
      s.unsent[thread] = seen
      keepOf('reader.seen', thread, seen)
      clearTimeout(s.timers[`seen ${thread}`])
      s.timers[`seen ${thread}`] = setTimeout(() => sendSeen(thread), PAUSE_MS)
    },
  }
  draftWatchers.set(handle, s.watchDraft)
  return handle
}

export type ReaderHandle = ReturnType<typeof useReader>
const draftWatchers = new WeakMap<ReaderHandle, (thread: string, fn: () => void) => () => void>()

/** Subscribes to one thread's draft so local keystrokes never re-render App; the third value reads the live draft before commit. */
export function useDraft(reader: ReaderHandle, thread: string): readonly [string, (text: string) => void, () => string] {
  const draft = reader.draft(thread)
  const [, bump] = useState(0)
  const watch = draftWatchers.get(reader)!
  // Subscribe before paint so typing right after mount never drops an update.
  useLayoutEffect(() => {
    const off = watch(thread, () => bump(n => n + 1))
    if (reader.draft(thread) !== draft) bump(n => n + 1)
    return off
  }, [watch, thread])
  return [draft, (text: string) => reader.setDraft(thread, text), () => reader.draft(thread)]
}

/** True while a thread has non-empty draft text; notifies only on empty ↔ non-empty flips. */
export function useHasDraft(reader: ReaderHandle, thread: string | undefined): boolean {
  const has = !!thread && !!reader.draft(thread)
  const [, bump] = useState(0)
  const watch = draftWatchers.get(reader)!
  useLayoutEffect(() => {
    if (!thread) return
    const check = () => { if (!!reader.draft(thread) !== has) bump(n => n + 1) }
    const off = watch(thread, check)
    check()
    return off
  }, [watch, thread, has])
  return has
}

/** Under a box: what another device had typed there, which this one's words or a send replaced. */
export function OtherDraft({ reader, thread }: { reader: ReaderHandle; thread: string }) {
  const other = reader.other(thread)
  if (other === undefined) return null
  // Not to take the focus, or a phone's keyboard would close.
  const keepFocus = (e: MouseEvent) => e.preventDefault()
  return <p class="other sm mute">
    <span>Another draft: {other}</span>
    <button class="btn" onMouseDown={keepFocus} onClick={() => reader.use(thread, other)}>Use it</button>
    <button class="btn" onMouseDown={keepFocus} onClick={() => reader.discard(thread, other)}>Discard</button>
  </p>
}
